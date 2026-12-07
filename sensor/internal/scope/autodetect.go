package scope

import (
	"errors"
	"net"
	"net/netip"
	"sort"
	"strings"
	"time"
)

// virtualInterfacePrefixes are container, VM, and VPN bridge prefixes skipped during
// automatic local LAN discovery so the sensor targets the real office/home subnet.
var virtualInterfacePrefixes = []string{
	"lo",
	"docker",
	"br-",
	"veth",
	"virbr",
	"lxcbr",
	"lxdbr",
	"podman",
	"cni",
	"flannel",
	"cali",
	"kube",
	"tailscale",
	"wg",
	"tun",
	"tap",
	"utun",
	"vmnet",
	"vboxnet",
	"ham",
	"zt",
	"vethernet (wsl",
	"vethernet (default switch",
}

// InterfaceSnapshot represents a single host network interface for deterministic auto-detection and testing.
type InterfaceSnapshot struct {
	Name  string
	Flags net.Flags
	Addrs []netip.Prefix
}

// AutoDetectLocalCIDRs discovers the host's primary private RFC1918 LAN subnet(s)
// safely clamped to at most /24 (254 hosts) so auto-setup stays fast and bounded.
func AutoDetectLocalCIDRs() ([]string, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	snaps := make([]InterfaceSnapshot, 0, len(ifaces))
	for _, iface := range ifaces {
		rawAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		var prefixes []netip.Prefix
		for _, a := range rawAddrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet == nil {
				continue
			}
			addr, ok := netip.AddrFromSlice(ipNet.IP)
			if !ok {
				continue
			}
			addr = addr.Unmap()
			ones, bits := ipNet.Mask.Size()
			if bits == 0 || (addr.Is4() && bits != 32) || (addr.Is6() && bits != 128) {
				continue
			}
			prefixes = append(prefixes, netip.PrefixFrom(addr, ones))
		}
		snaps = append(snaps, InterfaceSnapshot{
			Name:  iface.Name,
			Flags: iface.Flags,
			Addrs: prefixes,
		})
	}
	primaryIP := detectPrimaryOutboundIPv4()
	return SelectAutoDetectedCIDRs(snaps, primaryIP)
}

// detectPrimaryOutboundIPv4 asks the OS routing table which local IPv4 address would be used
// for outbound traffic. UDP Dial performs a local route lookup without sending network packets.
func detectPrimaryOutboundIPv4() netip.Addr {
	conn, err := net.DialTimeout("udp4", "1.1.1.1:53", 500*time.Millisecond)
	if err != nil {
		return netip.Addr{}
	}
	defer conn.Close()
	udpAddr, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok || udpAddr == nil {
		return netip.Addr{}
	}
	addr, ok := netip.AddrFromSlice(udpAddr.IP)
	if !ok {
		return netip.Addr{}
	}
	return addr.Unmap()
}

func isVirtualOrTunnelInterface(name string, flags net.Flags) bool {
	if flags&net.FlagLoopback != 0 || flags&net.FlagPointToPoint != 0 {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, pfx := range virtualInterfacePrefixes {
		if strings.HasPrefix(lower, pfx) {
			return true
		}
	}
	return false
}

// ClampAutoDetectedPrefix keeps exact subnets of /24../32 and clamps broader private
// corporate allocations (such as /16 or /8) to the host's local /24 subnet.
func ClampAutoDetectedPrefix(p netip.Prefix) netip.Prefix {
	addr := p.Addr().Unmap()
	bits := p.Bits()
	if addr.Is4() && bits < 24 {
		bits = 24
	}
	return netip.PrefixFrom(addr, bits).Masked()
}

// SelectAutoDetectedCIDRs picks the safest private RFC1918 IPv4 LAN subnet(s) from host interfaces.
func SelectAutoDetectedCIDRs(ifaces []InterfaceSnapshot, primaryIP netip.Addr) ([]string, error) {
	primaryIP = primaryIP.Unmap()

	// Pass 1: exact match on the host's primary outbound non-virtual LAN interface.
	if primaryIP.IsValid() && primaryIP.Is4() && primaryIP.IsPrivate() {
		if blocked, _ := IsForbiddenAddress(primaryIP, false, false); !blocked {
			for _, iface := range ifaces {
				if iface.Flags&net.FlagUp == 0 || isVirtualOrTunnelInterface(iface.Name, iface.Flags) {
					continue
				}
				for _, p := range iface.Addrs {
					a := p.Addr().Unmap()
					if a == primaryIP {
						clamped := ClampAutoDetectedPrefix(p)
						if _, _, err := ResolveTargets(nil, Policy{AllowedCIDRs: []string{clamped.String()}}); err == nil {
							return []string{clamped.String()}, nil
						}
					}
				}
			}
		}
	}

	// Pass 2: fallback for air-gapped or VPN-routed hosts — scan non-virtual UP interfaces.
	seen := make(map[string]struct{})
	var candidates []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || isVirtualOrTunnelInterface(iface.Name, iface.Flags) {
			continue
		}
		for _, p := range iface.Addrs {
			a := p.Addr().Unmap()
			if !a.Is4() || !a.IsPrivate() {
				continue
			}
			if blocked, _ := IsForbiddenAddress(a, false, false); blocked {
				continue
			}
			clamped := ClampAutoDetectedPrefix(p)
			cidr := clamped.String()
			if _, dup := seen[cidr]; dup {
				continue
			}
			if _, _, err := ResolveTargets(nil, Policy{AllowedCIDRs: []string{cidr}}); err != nil {
				continue
			}
			seen[cidr] = struct{}{}
			candidates = append(candidates, cidr)
		}
	}

	if len(candidates) == 0 {
		return nil, errors.New("could not auto-detect a local private (RFC1918) LAN subnet on this host; specify --allow-cidr explicitly")
	}
	sort.Strings(candidates)
	if len(candidates) > 2 {
		candidates = candidates[:2]
	}
	return candidates, nil
}
