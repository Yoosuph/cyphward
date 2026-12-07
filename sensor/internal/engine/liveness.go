package engine

import (
	"bufio"
	"bytes"
	"context"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/checks"
)

// preferredLivenessPorts lists universal enterprise/LAN ports checked first during Stage 1 host discovery.
// Stage 1 strictly intersects this with the scan's effective_ports so no unpermitted port is ever touched.
var preferredLivenessPorts = []int{445, 80, 443, 22, 3389, 135, 8080, 53}

const (
	twoStageMinHosts = 16
	twoStageMinPorts = 8
	// twoStageMaxHosts keeps ARP-assisted discovery to roughly one /24. Larger sweeps take long enough
	// that Linux neighbour GC (gc_thresh1 = 128, gc_stale_time = 60s) can evict a silent host's entry
	// before the post-sweep ARP read, so they use the full sweep instead.
	twoStageMaxHosts        = 256
	maxLivenessPortsPerHost = 4
	maxLivenessTimeout      = 600 * time.Millisecond
)

var (
	macAddrRe = regexp.MustCompile(`(?i)\b([0-9a-f]{1,2}[:-]){5}[0-9a-f]{1,2}\b`)
	ipv4Re    = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)
)

// selectLivenessPorts picks up to 4 high-signal ports strictly from the scan's effective port list.
func selectLivenessPorts(effectivePorts []int) []int {
	if len(effectivePorts) == 0 {
		return nil
	}
	allowed := make(map[int]struct{}, len(effectivePorts))
	for _, p := range effectivePorts {
		allowed[p] = struct{}{}
	}
	out := make([]int, 0, maxLivenessPortsPerHost)
	picked := make(map[int]struct{}, maxLivenessPortsPerHost)
	for _, p := range preferredLivenessPorts {
		if _, ok := allowed[p]; ok {
			out = append(out, p)
			picked[p] = struct{}{}
			if len(out) >= maxLivenessPortsPerHost {
				return out
			}
		}
	}
	for _, p := range effectivePorts {
		if _, dup := picked[p]; !dup {
			out = append(out, p)
			picked[p] = struct{}{}
			if len(out) >= maxLivenessPortsPerHost {
				break
			}
		}
	}
	return out
}

// arpCommandPath returns an absolute path to the OS arp binary (never resolved via PATH, since the
// sensor may run as root/SYSTEM), or "" when unavailable.
func arpCommandPath() string {
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		root := os.Getenv("SystemRoot")
		if root == "" || !filepath.IsAbs(root) {
			root = `C:\Windows`
		}
		candidates = []string{filepath.Join(root, "System32", "arp.exe")}
	default:
		candidates = []string{"/usr/sbin/arp", "/sbin/arp"}
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && st.Mode().IsRegular() {
			return c
		}
	}
	return ""
}

// probeLivenessFn is overridable in tests.
var probeLivenessFn = checks.ProbeTCPHostLiveness

// maxLivenessSweep bounds the estimated stage-1 duration. Neighbour entries for silent hosts can be
// garbage-collected after ~60s (Linux gc_stale_time), so a slower sweep could lose them before the
// post-sweep ARP read.
const maxLivenessSweep = 45 * time.Second

// useTwoStageDiscovery decides whether ARP-assisted two-stage discovery is safe for this scan; every
// other case uses the full sweep, which probes every target on every port.
func useTwoStageDiscovery(skipHostDiscovery bool, targetCount, portCount, ratePerSec, concurrency int, effectiveCIDRs []string, ifPrefixes []netip.Prefix) bool {
	if skipHostDiscovery || targetCount < twoStageMinHosts || targetCount > twoStageMaxHosts ||
		portCount < twoStageMinPorts || ratePerSec <= 0 || concurrency <= 0 {
		return false
	}
	livenessProbes := time.Duration(targetCount * min(portCount, maxLivenessPortsPerHost))
	// The sweep is bounded both by the rate limiter and, when hosts are silent, by every probe
	// waiting out the liveness timeout across the available concurrency.
	if livenessProbes*time.Second/time.Duration(ratePerSec) > maxLivenessSweep ||
		livenessProbes*maxLivenessTimeout/time.Duration(concurrency) > maxLivenessSweep {
		return false
	}
	return allCIDRsIPv4(effectiveCIDRs) && allCIDRsOnLink(effectiveCIDRs, ifPrefixes)
}

// allCIDRsIPv4 reports whether every CIDR is IPv4: the neighbour tables we read (/proc/net/arp,
// arp -an) only list IPv4 entries, so IPv6 ranges always use the full sweep.
func allCIDRsIPv4(cidrs []string) bool {
	for _, raw := range cidrs {
		p, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil || !p.Addr().Unmap().Is4() {
			return false
		}
	}
	return true
}

// arpCommandArgs returns the arp arguments for goos: -n avoids reverse DNS (which could exceed the
// read timeout on macOS/BSD); Windows arp never resolves names and has no -n flag.
func arpCommandArgs(goos string) []string {
	if goos == "windows" {
		return []string{"-a"}
	}
	return []string{"-an"}
}

// readARPCacheFn is overridable in tests.
var readARPCacheFn = readARPCache

// readARPCache returns confirmed reachable IPv4 addresses from the local OS neighbor/ARP table and
// whether the table could be read and contained at least one resolved entry. On Linux this reads /proc/net/arp directly; on
// macOS/Windows it invokes the absolute-path `arp -a` once with a strict timeout.
func readARPCache(ctx context.Context) (map[netip.Addr]struct{}, bool) {
	if runtime.GOOS == "linux" {
		if raw, err := os.ReadFile("/proc/net/arp"); err == nil {
			return usableARPTable(parseProcNetARP(raw))
		}
		return map[netip.Addr]struct{}{}, false
	}
	bin := arpCommandPath()
	if bin == "" {
		return map[netip.Addr]struct{}{}, false
	}
	arpCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(arpCtx, bin, arpCommandArgs(runtime.GOOS)...).Output()
	if err != nil {
		return map[netip.Addr]struct{}{}, false
	}
	return usableARPTable(parseARPCommandOutput(out))
}

// usableARPTable treats an empty parse (e.g. localized output we cannot read) as unreadable, so
// callers fall back to a full sweep rather than trusting an empty neighbour table.
func usableARPTable(entries map[netip.Addr]struct{}) (map[netip.Addr]struct{}, bool) {
	return entries, len(entries) > 0
}

// interfacePrefixesFn is overridable in tests.
var interfacePrefixesFn = localInterfacePrefixes

// localInterfacePrefixes returns the prefixes of up, broadcast-capable Ethernet-like interfaces.
// Tunnels and point-to-point links (WireGuard, OpenVPN tun, PPP) have no neighbour table, so a
// subnet reached through them must never count as on-link.
func localInterfacePrefixes() []netip.Prefix {
	ifaces, err := listInterfacesFn()
	if err != nil {
		return nil
	}
	return arpCapablePrefixes(ifaces)
}

// netInterface is the slice of net.Interface that prefix selection needs; overridable in tests.
type netInterface struct {
	Flags        net.Flags
	HardwareAddr net.HardwareAddr
	Addrs        []net.Addr
}

var listInterfacesFn = func() ([]netInterface, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	out := make([]netInterface, 0, len(ifaces))
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		out = append(out, netInterface{Flags: iface.Flags, HardwareAddr: iface.HardwareAddr, Addrs: addrs})
	}
	return out, nil
}

func arpCapablePrefixes(ifaces []netInterface) []netip.Prefix {
	var out []netip.Prefix
	for _, iface := range ifaces {
		if !arpCapableInterface(iface.Flags, iface.HardwareAddr) {
			continue
		}
		for _, a := range iface.Addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			addr, ok := netip.AddrFromSlice(ipn.IP)
			if !ok {
				continue
			}
			ones, _ := ipn.Mask.Size()
			p, err := addr.Unmap().Prefix(ones)
			if err != nil {
				continue
			}
			out = append(out, p)
		}
	}
	return out
}

func arpCapableInterface(flags net.Flags, hw net.HardwareAddr) bool {
	return flags&net.FlagUp != 0 &&
		flags&net.FlagBroadcast != 0 &&
		flags&net.FlagPointToPoint == 0 &&
		flags&net.FlagLoopback == 0 &&
		len(hw) == 6
}

// allCIDRsOnLink reports whether every effective CIDR lies entirely inside a directly attached
// interface prefix (or loopback). Only then is ARP-assisted two-stage discovery trustworthy: hosts
// on a routed subnet that drop SYN would otherwise be silently skipped.
func allCIDRsOnLink(cidrs []string, ifPrefixes []netip.Prefix) bool {
	if len(cidrs) == 0 {
		return false
	}
	for _, raw := range cidrs {
		p, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil {
			return false
		}
		p = p.Masked()
		if p.Addr().IsLoopback() {
			continue
		}
		covered := false
		for _, ifp := range ifPrefixes {
			if ifp.Addr().Is4() == p.Addr().Is4() && ifp.Bits() <= p.Bits() && ifp.Masked().Contains(p.Addr()) {
				covered = true
				break
			}
		}
		if !covered {
			return false
		}
	}
	return true
}

func isZeroOrBroadcastMAC(mac string) bool {
	norm := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(mac), "-", ":"))
	parts := strings.Split(norm, ":")
	if len(parts) != 6 {
		return true
	}
	allZero := true
	allFF := true
	for _, p := range parts {
		if p != "0" && p != "00" {
			allZero = false
		}
		if p != "ff" {
			allFF = false
		}
	}
	return allZero || allFF
}

// parseProcNetARP parses Linux /proc/net/arp and returns IPv4 addresses with resolved non-zero MACs.
func parseProcNetARP(raw []byte) map[netip.Addr]struct{} {
	res := make(map[netip.Addr]struct{})
	sc := bufio.NewScanner(bytes.NewReader(raw))
	first := true
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if first {
			first = false
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		// Field 2 is ARP flags ("0x0" = incomplete/unresolved, "0x2" = complete, "0x6" = permanent).
		if fields[2] == "0x0" || isZeroOrBroadcastMAC(fields[3]) {
			continue
		}
		addr, err := netip.ParseAddr(fields[0])
		if err != nil || !addr.Is4() {
			continue
		}
		res[addr] = struct{}{}
	}
	return res
}

// parseARPCommandOutput parses macOS/BSD/Windows `arp -a` output for resolved non-broadcast entries.
func parseARPCommandOutput(raw []byte) map[netip.Addr]struct{} {
	res := make(map[netip.Addr]struct{})
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		line := sc.Text()
		lower := strings.ToLower(line)
		if strings.Contains(lower, "incomplete") || strings.Contains(lower, "interface:") {
			continue
		}
		mac := macAddrRe.FindString(line)
		if mac == "" || isZeroOrBroadcastMAC(mac) {
			continue
		}
		ipMatch := ipv4Re.FindString(line)
		if ipMatch == "" {
			continue
		}
		addr, err := netip.ParseAddr(ipMatch)
		if err != nil || !addr.Is4() {
			continue
		}
		res[addr] = struct{}{}
	}
	return res
}
