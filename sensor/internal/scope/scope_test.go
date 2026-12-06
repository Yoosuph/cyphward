package scope

import (
	"context"
	"net/netip"
	"testing"
	"time"
)

func TestResolveTargetsEnforcesIntersectionExclusionsAndForbiddenIPs(t *testing.T) {
	policy := Policy{
		AllowedCIDRs:  []string{"192.168.10.0/29"}, // .1 .. .6 (6 usable hosts)
		ExcludedCIDRs: []string{"192.168.10.2", "192.168.10.4/31"},
	}

	// Cloud asks for a wider /24 + public IP + AWS IMDS + loopback:
	// sensor MUST strictly intersect with local AllowedCIDRs and exclude Forbidden + ExcludedCIDRs.
	targets, effective, err := ResolveTargets(
		[]string{"192.168.10.0/24", "8.8.8.8/32", "169.254.169.254/32", "127.0.0.1/32"},
		policy,
	)
	if err != nil {
		t.Fatalf("ResolveTargets failed: %v", err)
	}
	if len(effective) != 1 || effective[0] != "192.168.10.0/29" {
		t.Fatalf("expected effective CIDR [192.168.10.0/29], got %v", effective)
	}
	want := []string{"192.168.10.1", "192.168.10.3", "192.168.10.6"}
	if len(targets) != len(want) {
		t.Fatalf("expected %d targets (%v), got %d (%v)", len(want), want, len(targets), targets)
	}
	for i, ip := range targets {
		if ip.String() != want[i] {
			t.Fatalf("target[%d] = %s, want %s", i, ip.String(), want[i])
		}
	}
}

func TestIPv4MappedIPv6CIDRNormalizedAndCannotBypassExclusions(t *testing.T) {
	p, err := ParseTarget("::ffff:192.168.1.0/125")
	if err != nil {
		t.Fatalf("ParseTarget mapped CIDR failed: %v", err)
	}
	if !p.Addr().Is4() || p.String() != "192.168.1.0/29" {
		t.Fatalf("expected normalized IPv4 192.168.1.0/29, got %s", p.String())
	}
	// Reject ambiguous ::ffff:0:0/80
	if _, err := ParseTarget("::ffff:0:0/80"); err == nil {
		t.Fatalf("expected ambiguous ::ffff:0:0/80 to be rejected")
	}

	// Mapped IPv6 request MUST honor IPv4 ExcludedCIDRs and net/broadcast filtering!
	targets, _, err := ResolveTargets(
		[]string{"::ffff:192.168.1.0/125"},
		Policy{
			AllowedCIDRs:  []string{"192.168.1.0/29"},
			ExcludedCIDRs: []string{"192.168.1.1", "::ffff:192.168.1.2/128"},
		},
	)
	if err != nil {
		t.Fatalf("ResolveTargets failed: %v", err)
	}
	for _, ip := range targets {
		if !ip.Is4() || ip.String() == "192.168.1.0" || ip.String() == "192.168.1.1" || ip.String() == "192.168.1.2" || ip.String() == "192.168.1.7" {
			t.Fatalf("unexpected excluded/network/broadcast IP in targets: %s", ip)
		}
	}
}

func TestResolveTargetsBlocksAllCloudIMDSLoopbackAndSpecialRanges(t *testing.T) {
	alwaysBlocked := []string{
		"169.254.169.254",  // AWS/GCP/Azure IPv4 IMDS
		"fd00:ec2::254",    // AWS EC2 IPv6 IMDS (inside ULA)
		"100.100.100.200",  // Alibaba Cloud IMDS (inside CGNAT)
		"168.63.129.16",    // Azure WireServer
		"0.0.0.0",
		"0.1.2.3",
		"240.0.0.1",
		"255.255.255.255",
		"224.0.0.1",
		"64:ff9b::169.254.169.254",
		"2002:a9fe:a9fe::1",
	}
	for _, raw := range alwaysBlocked {
		addr := netip.MustParseAddr(raw)
		if blocked, _ := IsForbiddenAddress(addr, false, false); !blocked {
			t.Fatalf("expected %s blocked with allowPublic=false", raw)
		}
		if blocked, _ := IsForbiddenAddress(addr, true, false); !blocked {
			t.Fatalf("expected %s ALWAYS blocked even with allowPublic=true", raw)
		}
	}
	// Loopback blocked unless AllowLoopback=true
	if blocked, _ := IsForbiddenAddress(netip.MustParseAddr("127.0.0.1"), true, false); !blocked {
		t.Fatalf("expected 127.0.0.1 blocked when allowLoopback=false")
	}
	// Public blocked when allowPublic=false
	if blocked, _ := IsForbiddenAddress(netip.MustParseAddr("8.8.8.8"), false, false); !blocked {
		t.Fatalf("expected 8.8.8.8 blocked when allowPublic=false")
	}
	// Standard RFC1918 and non-IMDS CGNAT allowed
	for _, raw := range []string{"10.1.2.3", "172.16.5.9", "192.168.50.10", "100.64.10.5"} {
		if blocked, reason := IsForbiddenAddress(netip.MustParseAddr(raw), false, false); blocked {
			t.Fatalf("expected private IP %s allowed, got blocked: %s", raw, reason)
		}
	}
}

func TestIntersectPortsAndBounds(t *testing.T) {
	// Strict intersection: cloud cannot widen local ports
	ports, err := IntersectPorts([]int{22, 80, 445, 3389}, []int{445, 389}, []int{80})
	if err != nil {
		t.Fatalf("IntersectPorts: %v", err)
	}
	if len(ports) != 1 || ports[0] != 445 {
		t.Fatalf("expected [445], got %v", ports)
	}
	// Disjoint cloud vs local -> error
	if _, err := IntersectPorts([]int{80}, []int{445}, []int{80}); err == nil {
		t.Fatalf("expected error on disjoint port intersection")
	}
	// Exceeding MaxPortsPerScan -> error
	huge := make([]int, MaxPortsPerScan+1)
	for i := range huge {
		huge[i] = i + 1
	}
	if _, err := IntersectPorts(huge, nil, nil); err == nil {
		t.Fatalf("expected error when port count exceeds MaxPortsPerScan")
	}
}

func TestResolveTargetsRejectsOversizedSubnetsAndAllExcludedPrefixNotRecorded(t *testing.T) {
	if _, _, err := ResolveTargets(nil, Policy{AllowedCIDRs: []string{"10.0.0.0/16"}}); err == nil {
		t.Fatalf("expected /16 to be rejected by MaxHostsPerScan=%d", MaxHostsPerScan)
	}
	if _, _, err := ResolveTargets([]string{"10.20.0.0/24"}, Policy{AllowedCIDRs: []string{"192.168.1.0/24"}}); err == nil {
		t.Fatalf("expected disjoint cloud request to return error")
	}
	// Prefix 192.168.2.1/32 is fully excluded -> effectiveCIDRs must NOT list it.
	_, eff, err := ResolveTargets(nil, Policy{
		AllowedCIDRs:  []string{"192.168.1.1/32", "192.168.2.1/32"},
		ExcludedCIDRs: []string{"192.168.2.1/32"},
	})
	if err != nil {
		t.Fatalf("ResolveTargets: %v", err)
	}
	if len(eff) != 1 || eff[0] != "192.168.1.1/32" {
		t.Fatalf("expected only surviving prefix [192.168.1.1/32], got %v", eff)
	}
}

func TestScanWindowsOvernightAndDayMatching(t *testing.T) {
	windows := []string{"Mon-Fri 20:00-06:00", "Sat-Sun 00:00-24:00"}

	tueNight := time.Date(2026, 12, 8, 22, 30, 0, 0, time.UTC)
	if ok, err := InAnyWindow(windows, tueNight); err != nil || !ok {
		t.Fatalf("expected Tuesday 22:30 allowed, got ok=%v err=%v", ok, err)
	}
	tueDay := time.Date(2026, 12, 8, 14, 0, 0, 0, time.UTC)
	if ok, err := InAnyWindow(windows, tueDay); err != nil || ok {
		t.Fatalf("expected Tuesday 14:00 blocked, got ok=%v err=%v", ok, err)
	}
	satEarly := time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC)
	if ok, err := InAnyWindow(windows, satEarly); err != nil || !ok {
		t.Fatalf("expected Saturday 03:00 allowed, got ok=%v err=%v", ok, err)
	}
	if _, err := ParseScanWindow("BadDay 20:00-06:00"); err == nil {
		t.Fatalf("expected invalid weekday error")
	}
	if _, err := ParseScanWindow("Daily 24:00-06:00"); err == nil {
		t.Fatalf("expected 24:00 start time to be rejected")
	}
}

func TestRateLimiterRespectsCancellation(t *testing.T) {
	lim := NewRateLimiter(1)
	if err := lim.Wait(context.Background()); err != nil {
		t.Fatalf("first Wait failed: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := lim.Wait(ctx); err == nil {
		t.Fatalf("expected second Wait to cancel under 1/s limiter")
	}
}
