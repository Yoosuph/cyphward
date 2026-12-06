package scope

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// MaxHostsPerScan prevents accidental /8 or /12 misconfigurations from overwhelming a network.
	MaxHostsPerScan = 4096
	// MaxPortsPerScan caps port counts so a cloud job or config cannot trigger millions of probes.
	MaxPortsPerScan = 256
)

// alwaysForbiddenPrefixes are blocked unconditionally regardless of AllowPublicTargets.
var alwaysForbiddenPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),         // RFC 1122 "this host/network"
	netip.MustParsePrefix("169.254.0.0/16"),    // IPv4 link-local & AWS/GCP/Azure IMDS
	netip.MustParsePrefix("100.100.100.200/32"), // Alibaba Cloud IMDS (inside CGNAT)
	netip.MustParsePrefix("168.63.129.16/32"),  // Azure WireServer
	netip.MustParsePrefix("240.0.0.0/4"),       // Reserved & limited broadcast 255.255.255.255
	netip.MustParsePrefix("fd00:ec2::254/128"), // AWS EC2 IPv6 IMDS (inside ULA fc00::/7)
	netip.MustParsePrefix("64:ff9b::/96"),      // RFC 6052 NAT64 well-known prefix
	netip.MustParsePrefix("64:ff9b:1::/48"),    // RFC 8215 NAT64 local-use prefix
	netip.MustParsePrefix("2002::/16"),         // 6to4 IPv4-embedding
	netip.MustParsePrefix("2001::/32"),         // Teredo IPv4-embedding
}

var (
	v4MappedPrefix = netip.MustParsePrefix("::ffff:0:0/96")
	cgnatPrefix    = netip.MustParsePrefix("100.64.0.0/10")
)

// Policy defines the locally enforced target boundaries and safety caps.
type Policy struct {
	AllowedCIDRs       []string
	ExcludedCIDRs      []string
	ScanWindows        []string
	AllowPublicTargets bool
	// AllowLoopback is strictly for unit/integration tests against loopback mock servers.
	AllowLoopback bool
}

// ParseTarget accepts either a single IP ("192.168.1.10") or CIDR ("192.168.1.0/24")
// and returns a normalized canonical netip.Prefix. IPv4-mapped IPv6 prefixes (::ffff:a.b.c.d/n)
// are strictly unmapped to IPv4 so they can never bypass IPv4 exclusions or net/broadcast filtering.
func ParseTarget(raw string) (netip.Prefix, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return netip.Prefix{}, errors.New("empty IP/CIDR target")
	}
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return netip.Prefix{}, fmt.Errorf("invalid CIDR %q: %w", raw, err)
		}
		p = p.Masked()
		if p.Addr().Is4In6() {
			if p.Bits() < 96 {
				return netip.Prefix{}, fmt.Errorf("ambiguous IPv4-mapped IPv6 CIDR %q (prefix length must be >= 96)", raw)
			}
			return netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96).Masked(), nil
		}
		// Reject broad IPv6 prefixes that cover ::ffff:0:0/96 (which would expand into IPv4-mapped space).
		if p.Addr().Is6() && p.Bits() < 96 && p.Overlaps(v4MappedPrefix) {
			return netip.Prefix{}, fmt.Errorf("IPv6 CIDR %q overlaps IPv4-mapped space ::ffff:0:0/96", raw)
		}
		return p, nil
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Prefix{}, fmt.Errorf("invalid IP %q: %w", raw, err)
	}
	addr = addr.Unmap()
	return netip.PrefixFrom(addr, addr.BitLen()), nil
}

// IsForbiddenAddress blocks addresses that must never be probed (IMDS/link-local, multicast,
// unspecified, reserved/broadcast, IPv4-embedding prefixes, and loopback unless in test mode).
func IsForbiddenAddress(addr netip.Addr, allowPublic bool, allowLoopback bool) (bool, string) {
	a := addr.Unmap()
	if !a.IsValid() {
		return true, "invalid address"
	}
	if a.IsUnspecified() {
		return true, "unspecified address"
	}
	if a.IsMulticast() {
		return true, "multicast address"
	}
	if a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() || a.IsInterfaceLocalMulticast() {
		return true, "link-local / cloud metadata address"
	}
	for _, p := range alwaysForbiddenPrefixes {
		if p.Contains(a) {
			return true, fmt.Sprintf("reserved or cloud metadata address (%s)", p.String())
		}
	}
	if a.IsLoopback() {
		if allowLoopback {
			return false, ""
		}
		return true, "loopback address"
	}
	if !allowPublic && !isPrivateOrCGNAT(a) {
		return true, "public routable address (blocked by local policy)"
	}
	return false, ""
}

func isPrivateOrCGNAT(a netip.Addr) bool {
	if a.IsPrivate() {
		return true
	}
	return a.Is4() && cgnatPrefix.Contains(a)
}

// IntersectPorts resolves the effective port list. If localAllowed is non-empty, requested ports
// MUST be a subset of localAllowed (strict intersection). Always enforces MaxPortsPerScan.
func IntersectPorts(requested, localAllowed, defaultPorts []int) ([]int, error) {
	var base []int
	switch {
	case len(localAllowed) > 0 && len(requested) > 0:
		allowedSet := make(map[int]struct{}, len(localAllowed))
		for _, p := range localAllowed {
			if p >= 1 && p <= 65535 {
				allowedSet[p] = struct{}{}
			}
		}
		for _, p := range requested {
			if _, ok := allowedSet[p]; ok {
				base = append(base, p)
			}
		}
		if len(base) == 0 {
			return nil, errors.New("no requested ports are permitted by local sensor config")
		}
	case len(localAllowed) > 0:
		base = localAllowed
	case len(requested) > 0:
		base = requested
	default:
		base = defaultPorts
	}

	seen := make(map[int]struct{}, len(base))
	out := make([]int, 0, len(base))
	for _, p := range base {
		if p < 1 || p > 65535 {
			return nil, fmt.Errorf("invalid port %d (must be 1..65535)", p)
		}
		if _, dup := seen[p]; !dup {
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("effective port list is empty")
	}
	if len(out) > MaxPortsPerScan {
		return nil, fmt.Errorf("port count %d exceeds maximum %d ports per scan", len(out), MaxPortsPerScan)
	}
	sort.Ints(out)
	return out, nil
}

// ResolveTargets computes the exact list of individual IPv4/IPv6 host addresses allowed to be probed.
// If requested is non-empty, targets MUST lie inside BOTH requested AND policy.AllowedCIDRs
// (strict intersection), minus policy.ExcludedCIDRs and forbidden addresses.
// If requested is empty, targets expand policy.AllowedCIDRs minus exclusions.
func ResolveTargets(requested []string, policy Policy) ([]netip.Addr, []string, error) {
	if len(policy.AllowedCIDRs) == 0 {
		return nil, nil, errors.New("local policy has no allowed_cidrs configured")
	}

	allowed := make([]netip.Prefix, 0, len(policy.AllowedCIDRs))
	for _, raw := range policy.AllowedCIDRs {
		p, err := ParseTarget(raw)
		if err != nil {
			return nil, nil, fmt.Errorf("allowed_cidrs: %w", err)
		}
		allowed = append(allowed, p)
	}

	excluded := make([]netip.Prefix, 0, len(policy.ExcludedCIDRs))
	for _, raw := range policy.ExcludedCIDRs {
		p, err := ParseTarget(raw)
		if err != nil {
			return nil, nil, fmt.Errorf("excluded_cidrs: %w", err)
		}
		excluded = append(excluded, p)
	}

	var sources []netip.Prefix
	if len(requested) > 0 {
		for _, raw := range requested {
			p, err := ParseTarget(raw)
			if err != nil {
				return nil, nil, fmt.Errorf("requested target: %w", err)
			}
			sources = append(sources, p)
		}
	} else {
		sources = allowed
	}

	seen := make(map[netip.Addr]struct{})
	var targets []netip.Addr
	effectivePrefixSet := make(map[string]struct{})
	var effectiveCIDRs []string

	for _, src := range sources {
		if prefixHostEstimate(src) > uint64(MaxHostsPerScan)*16 && len(requested) == 0 {
			return nil, nil, fmt.Errorf("CIDR %s exceeds maximum allowed scan size (%d hosts)", src.String(), MaxHostsPerScan)
		}
		for _, al := range allowed {
			inter, ok := intersectPrefixes(src, al)
			if !ok {
				continue
			}
			if prefixHostEstimate(inter) > uint64(MaxHostsPerScan) {
				return nil, nil, fmt.Errorf("effective CIDR %s exceeds maximum %d hosts per scan; narrow your subnet", inter.String(), MaxHostsPerScan)
			}
			addedFromPrefix := 0
			hosts := expandPrefix(inter)
			for _, rawIP := range hosts {
				ip := rawIP.Unmap()
				if _, dup := seen[ip]; dup {
					continue
				}
				if containsAny(excluded, ip) {
					continue
				}
				if blocked, _ := IsForbiddenAddress(ip, policy.AllowPublicTargets, policy.AllowLoopback); blocked {
					continue
				}
				seen[ip] = struct{}{}
				targets = append(targets, ip)
				addedFromPrefix++
				if len(targets) > MaxHostsPerScan {
					return nil, nil, fmt.Errorf("resolved targets exceed maximum %d hosts per scan", MaxHostsPerScan)
				}
			}
			// Only record effectiveCIDRs when at least one host actually survived exclusions/filters.
			if addedFromPrefix > 0 {
				key := inter.String()
				if _, dup := effectivePrefixSet[key]; !dup {
					effectivePrefixSet[key] = struct{}{}
					effectiveCIDRs = append(effectiveCIDRs, key)
				}
			}
		}
	}

	if len(targets) == 0 {
		return nil, effectiveCIDRs, errors.New("no scannable targets remain after intersecting local allowed_cidrs, exclusions, and safety filters")
	}
	return targets, effectiveCIDRs, nil
}

func intersectPrefixes(a, b netip.Prefix) (netip.Prefix, bool) {
	if a.Addr().Is4() != b.Addr().Is4() {
		return netip.Prefix{}, false
	}
	if a.Contains(b.Addr()) && b.Bits() >= a.Bits() {
		return b.Masked(), true
	}
	if b.Contains(a.Addr()) && a.Bits() >= b.Bits() {
		return a.Masked(), true
	}
	return netip.Prefix{}, false
}

func prefixHostEstimate(p netip.Prefix) uint64 {
	hostBits := p.Addr().BitLen() - p.Bits()
	if hostBits <= 0 {
		return 1
	}
	if hostBits >= 63 {
		return ^uint64(0)
	}
	return uint64(1) << uint(hostBits)
}

func expandPrefix(p netip.Prefix) []netip.Addr {
	p = p.Masked()
	if p.IsSingleIP() {
		return []netip.Addr{p.Addr()}
	}
	var addrs []netip.Addr
	for addr := p.Addr(); p.Contains(addr); addr = addr.Next() {
		addrs = append(addrs, addr)
		if !addr.Next().IsValid() {
			break
		}
	}
	if p.Addr().Is4() && p.Bits() <= 30 && len(addrs) > 2 {
		return addrs[1 : len(addrs)-1]
	}
	return addrs
}

func containsAny(prefixes []netip.Prefix, ip netip.Addr) bool {
	for _, p := range prefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// ScanWindow represents a locally allowed schedule like "Mon-Fri 20:00-06:00" or "Sat-Sun 00:00-24:00".
type ScanWindow struct {
	Days     [7]bool // indexed by time.Weekday (Sunday=0 .. Saturday=6)
	StartMin int     // minutes since 00:00 [0..1439]
	EndMin   int     // minutes since 00:00 [0..1440]; if EndMin < StartMin, wraps overnight
}

var weekdayNames = map[string]time.Weekday{
	"sun": time.Sunday,
	"mon": time.Monday,
	"tue": time.Tuesday,
	"wed": time.Wednesday,
	"thu": time.Thursday,
	"fri": time.Friday,
	"sat": time.Saturday,
}

// ParseScanWindow parses a window spec such as "Mon-Fri 20:00-06:00" or "Daily 01:00-05:00".
func ParseScanWindow(raw string) (ScanWindow, error) {
	parts := strings.Fields(strings.TrimSpace(raw))
	if len(parts) != 2 {
		return ScanWindow{}, fmt.Errorf("invalid scan window %q (expected '<Days> <HH:MM-HH:MM>')", raw)
	}
	var w ScanWindow
	daySpec := strings.ToLower(parts[0])
	if daySpec == "daily" || daySpec == "*" || daySpec == "all" {
		for i := range w.Days {
			w.Days[i] = true
		}
	} else {
		for _, tok := range strings.Split(daySpec, ",") {
			if strings.Contains(tok, "-") {
				bounds := strings.SplitN(tok, "-", 2)
				startDay, ok1 := weekdayNames[bounds[0]]
				endDay, ok2 := weekdayNames[bounds[1]]
				if !ok1 || !ok2 {
					return ScanWindow{}, fmt.Errorf("invalid weekday range %q in scan window %q", tok, raw)
				}
				for d := startDay; ; d = (d + 1) % 7 {
					w.Days[d] = true
					if d == endDay {
						break
					}
				}
			} else {
				d, ok := weekdayNames[tok]
				if !ok {
					return ScanWindow{}, fmt.Errorf("invalid weekday %q in scan window %q", tok, raw)
				}
				w.Days[d] = true
			}
		}
	}

	times := strings.SplitN(parts[1], "-", 2)
	if len(times) != 2 {
		return ScanWindow{}, fmt.Errorf("invalid time range %q in scan window %q", parts[1], raw)
	}
	startMin, err := parseHHMM(times[0], false)
	if err != nil {
		return ScanWindow{}, fmt.Errorf("invalid start time in %q: %w", raw, err)
	}
	endMin, err := parseHHMM(times[1], true)
	if err != nil {
		return ScanWindow{}, fmt.Errorf("invalid end time in %q: %w", raw, err)
	}
	w.StartMin = startMin
	w.EndMin = endMin
	return w, nil
}

func parseHHMM(s string, allow24 bool) (int, error) {
	parts := strings.SplitN(s, ":", 2)
	if len(parts) != 2 {
		return 0, fmt.Errorf("expected HH:MM, got %q", s)
	}
	h, err := strconv.Atoi(parts[0])
	maxHour := 23
	if allow24 {
		maxHour = 24
	}
	if err != nil || h < 0 || h > maxHour {
		return 0, fmt.Errorf("invalid hour %q", parts[0])
	}
	m, err := strconv.Atoi(parts[1])
	if err != nil || m < 0 || m > 59 || (h == 24 && m != 0) {
		return 0, fmt.Errorf("invalid minute %q", parts[1])
	}
	return h*60 + m, nil
}

// Allows reports whether t falls inside this scan window.
func (w ScanWindow) Allows(t time.Time) bool {
	mins := t.Hour()*60 + t.Minute()
	if w.StartMin == w.EndMin {
		return w.Days[t.Weekday()]
	}
	if w.StartMin < w.EndMin {
		return w.Days[t.Weekday()] && mins >= w.StartMin && mins < w.EndMin
	}
	if w.Days[t.Weekday()] && mins >= w.StartMin {
		return true
	}
	prevDay := (t.Weekday() + 6) % 7
	return w.Days[prevDay] && mins < w.EndMin
}

// InAnyWindow returns true if windows is empty (unrestricted) or at least one window allows now.
func InAnyWindow(windows []string, now time.Time) (bool, error) {
	if len(windows) == 0 {
		return true, nil
	}
	for _, raw := range windows {
		w, err := ParseScanWindow(raw)
		if err != nil {
			return false, err
		}
		if w.Allows(now) {
			return true, nil
		}
	}
	return false, nil
}

// RateLimiter is a lightweight, dependency-free token-bucket limiter for network probes.
type RateLimiter struct {
	mu       sync.Mutex
	interval time.Duration
	next     time.Time
}

// NewRateLimiter creates a limiter pacing probes to at most perSecond per second.
func NewRateLimiter(perSecond int) *RateLimiter {
	if perSecond <= 0 {
		perSecond = 25
	}
	return &RateLimiter{
		interval: time.Second / time.Duration(perSecond),
	}
}

// Wait blocks until one probe token is available or ctx is cancelled.
func (r *RateLimiter) Wait(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	r.mu.Lock()
	now := time.Now()
	if r.next.Before(now) {
		r.next = now
	}
	waitUntil := r.next
	r.next = r.next.Add(r.interval)
	r.mu.Unlock()

	delay := time.Until(waitUntil)
	if delay <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
