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
)

// preferredLivenessPorts lists universal enterprise/LAN ports checked first during Stage 1 host discovery.
// Stage 1 strictly intersects this with the scan's effective_ports so no unpermitted port is ever touched.
var preferredLivenessPorts = []int{445, 80, 443, 22, 3389, 135, 8080, 53}

const (
	twoStageMinHosts = 16
	twoStageMinPorts = 8
	// twoStageMaxHosts keeps ARP-assisted discovery within the size of a default Linux neighbour table
	// (gc_thresh3 = 1024); beyond that, entries for silent hosts may be evicted before we read them.
	twoStageMaxHosts        = 1024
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

// readARPCacheFn is overridable in tests.
var readARPCacheFn = readARPCache

// readARPCache returns confirmed reachable IPv4 addresses from the local OS neighbor/ARP table and
// whether the table could be read and contained at least one resolved entry. On Linux this reads /proc/net/arp directly; on
// macOS/Windows it invokes the absolute-path `arp -a` once with a strict timeout.
func readARPCache(ctx context.Context) (map[netip.Addr]struct{}, bool) {
	if runtime.GOOS == "linux" {
		if raw, err := os.ReadFile("/proc/net/arp"); err == nil {
			res := parseProcNetARP(raw)
			return res, len(res) > 0
		}
		return map[netip.Addr]struct{}{}, false
	}
	bin := arpCommandPath()
	if bin == "" {
		return map[netip.Addr]struct{}{}, false
	}
	arpCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(arpCtx, bin, "-a").Output()
	if err != nil {
		return map[netip.Addr]struct{}{}, false
	}
	// An empty parse (e.g. localized output we cannot read) is treated as unreadable so callers fall
	// back to a full sweep rather than trusting an empty neighbour table.
	res := parseARPCommandOutput(out)
	return res, len(res) > 0
}

// interfacePrefixesFn is overridable in tests.
var interfacePrefixesFn = localInterfacePrefixes

func localInterfacePrefixes() []netip.Prefix {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	out := make([]netip.Prefix, 0, len(addrs))
	for _, a := range addrs {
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
	return out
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
