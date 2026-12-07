package scope

import (
	"net"
	"net/netip"
	"testing"
)

func TestSelectAutoDetectedCIDRsPrefersPrimaryLANAndSkipsDockerVPN(t *testing.T) {
	ifaces := []InterfaceSnapshot{
		{
			Name:  "lo",
			Flags: net.FlagUp | net.FlagLoopback,
			Addrs: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/8")},
		},
		{
			Name:  "docker0",
			Flags: net.FlagUp | net.FlagBroadcast,
			Addrs: []netip.Prefix{netip.MustParsePrefix("172.17.0.1/16")},
		},
		{
			Name:  "tailscale0",
			Flags: net.FlagUp | net.FlagPointToPoint,
			Addrs: []netip.Prefix{netip.MustParsePrefix("100.100.1.5/32")},
		},
		{
			Name:  "wlan0",
			Flags: net.FlagUp | net.FlagBroadcast,
			Addrs: []netip.Prefix{netip.MustParsePrefix("192.168.1.42/24")},
		},
		{
			Name:  "eth1",
			Flags: net.FlagUp | net.FlagBroadcast,
			Addrs: []netip.Prefix{netip.MustParsePrefix("10.20.30.40/16")},
		},
	}

	got, err := SelectAutoDetectedCIDRs(ifaces, netip.MustParseAddr("192.168.1.42"))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0] != "192.168.1.0/24" {
		t.Fatalf("expected [192.168.1.0/24], got %v", got)
	}

	// Corporate /16 primary LAN must clamp safely to /24.
	gotCorp, err := SelectAutoDetectedCIDRs(ifaces, netip.MustParseAddr("10.20.30.40"))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(gotCorp) != 1 || gotCorp[0] != "10.20.30.0/24" {
		t.Fatalf("expected clamped [10.20.30.0/24], got %v", gotCorp)
	}

	// When default route is over VPN (CGNAT), fallback selects physical LANs only (skipping docker0 & tailscale0).
	gotFallback, err := SelectAutoDetectedCIDRs(ifaces, netip.MustParseAddr("100.100.1.5"))
	if err != nil {
		t.Fatalf("unexpected fallback error: %v", err)
	}
	if len(gotFallback) != 2 || gotFallback[0] != "10.20.30.0/24" || gotFallback[1] != "192.168.1.0/24" {
		t.Fatalf("unexpected fallback CIDRs: %v", gotFallback)
	}
}

func TestSelectAutoDetectedCIDRsRejectsPublicOnlyHost(t *testing.T) {
	ifaces := []InterfaceSnapshot{
		{
			Name:  "eth0",
			Flags: net.FlagUp | net.FlagBroadcast,
			Addrs: []netip.Prefix{
				netip.MustParsePrefix("203.0.113.10/24"),
				netip.MustParsePrefix("169.254.169.254/32"),
			},
		},
	}
	if _, err := SelectAutoDetectedCIDRs(ifaces, netip.MustParseAddr("203.0.113.10")); err == nil {
		t.Fatalf("expected error on host with no private RFC1918 interfaces")
	}
}
