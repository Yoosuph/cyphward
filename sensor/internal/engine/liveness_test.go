package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"strings"
	"testing"

	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func TestSelectLivenessPortsStrictlyIntersectsEffectivePorts(t *testing.T) {
	got := selectLivenessPorts([]int{21, 22, 80, 443, 445, 3389, 6379, 8080})
	want := []int{445, 80, 443, 22}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got[%d]=%d, want %d (full=%v)", i, got[i], want[i], got)
		}
	}

	// Custom non-standard ports must only use ports from effectivePorts.
	custom := selectLivenessPorts([]int{5432, 6379, 9200, 11211, 27017})
	if len(custom) != 4 || custom[0] != 5432 || custom[3] != 11211 {
		t.Fatalf("unexpected custom liveness ports: %v", custom)
	}
}

func TestParseProcNetARPAndARPCommandOutput(t *testing.T) {
	procARP := []byte(`IP address       HW type     Flags       HW address            Mask     Device
192.168.1.1      0x1         0x2         aa:bb:cc:dd:ee:01     *        wlan0
192.168.1.2      0x1         0x0         00:00:00:00:00:00     *        wlan0
192.168.1.50     0x1         0x6         11:22:33:44:55:66     *        eth0
192.168.1.255    0x1         0x2         ff:ff:ff:ff:ff:ff     *        wlan0
`)
	got := parseProcNetARP(procARP)
	if len(got) != 2 {
		t.Fatalf("expected 2 live ARP hosts, got %d (%v)", len(got), got)
	}
	if _, ok := got[netip.MustParseAddr("192.168.1.1")]; !ok {
		t.Fatalf("missing 192.168.1.1")
	}
	if _, ok := got[netip.MustParseAddr("192.168.1.50")]; !ok {
		t.Fatalf("missing 192.168.1.50")
	}

	winAndMacARP := []byte(`Interface: 192.168.1.42 --- 0x6
  Internet Address      Physical Address      Type
  192.168.1.1           aa-bb-cc-dd-ee-01     dynamic
  192.168.1.255         ff-ff-ff-ff-ff-ff     static
? (192.168.1.10) at 1:2:3:4:5:6 on en0 ifscope [ethernet]
? (192.168.1.99) at (incomplete) on en0 ifscope [ethernet]
`)
	gotCmd := parseARPCommandOutput(winAndMacARP)
	if len(gotCmd) != 2 {
		t.Fatalf("expected 2 parsed hosts from arp -a, got %d (%v)", len(gotCmd), gotCmd)
	}
	if _, ok := gotCmd[netip.MustParseAddr("192.168.1.1")]; !ok {
		t.Fatalf("missing 192.168.1.1")
	}
	if _, ok := gotCmd[netip.MustParseAddr("192.168.1.10")]; !ok {
		t.Fatalf("missing 192.168.1.10")
	}
}

func TestAllCIDRsOnLink(t *testing.T) {
	ifaces := []netip.Prefix{netip.MustParsePrefix("192.168.1.42/24"), netip.MustParsePrefix("10.0.0.5/16")}
	cases := []struct {
		name  string
		cidrs []string
		want  bool
	}{
		{"subnet equals interface prefix", []string{"192.168.1.0/24"}, true},
		{"smaller subnet inside interface prefix", []string{"10.0.4.0/24"}, true},
		{"routed subnet", []string{"192.168.2.0/24"}, false},
		{"wider than interface prefix", []string{"192.168.0.0/16"}, false},
		{"mixed on-link and routed", []string{"192.168.1.0/24", "172.16.0.0/24"}, false},
		{"loopback always on-link", []string{"127.0.0.0/27"}, true},
		{"unparseable", []string{"not-a-cidr"}, false},
		{"empty", nil, false},
	}
	for _, tc := range cases {
		if got := allCIDRsOnLink(tc.cidrs, ifaces); got != tc.want {
			t.Errorf("%s: allCIDRsOnLink(%v) = %v, want %v", tc.name, tc.cidrs, got, tc.want)
		}
	}
	if allCIDRsOnLink([]string{"192.168.1.0/24"}, nil) {
		t.Errorf("no interface prefixes must never count as on-link")
	}
}

func TestBoundSnapshotSizeWorstCase(t *testing.T) {
	long := func(n int) string { return strings.Repeat("x", n) }
	snap := model.ProgressSnapshot{
		Phase:         "probing_ports",
		Percent:       50,
		CurrentTarget: long(128),
	}
	for i := 0; i < 20; i++ {
		snap.RecentEvents = append(snap.RecentEvents, long(240))
	}
	for h := 0; h < maxSnapshotHosts; h++ {
		host := model.HostResult{IP: fmt.Sprintf("10.0.%d.%d", h/250, h%250+1), Hostname: long(255)}
		for p := 0; p < maxSnapshotPorts; p++ {
			host.OpenPorts = append(host.OpenPorts, model.PortResult{Port: 1000 + p, Protocol: "tcp", Service: long(64), Banner: long(256)})
		}
		snap.Hosts = append(snap.Hosts, host)
	}
	if raw, _ := json.Marshal(snap); len(raw) <= maxSnapshotBytes {
		t.Fatalf("test snapshot is not oversized (%d bytes); worst case not exercised", len(raw))
	}
	boundSnapshotSize(&snap)
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if len(raw) > maxSnapshotBytes {
		t.Fatalf("bounded snapshot is %d bytes, over the %d byte cap", len(raw), maxSnapshotBytes)
	}
	if len(snap.Hosts) == 0 {
		t.Fatalf("trimming should keep some hosts when events alone cannot fit")
	}
}

func TestTwoStageRunReportsProbedHosts(t *testing.T) {
	origARP := readARPCacheFn
	defer func() { readARPCacheFn = origARP }()
	// A readable neighbour table that knows none of the targets: liveness probes decide.
	readARPCacheFn = func(context.Context) (map[netip.Addr]struct{}, bool) {
		return map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}}, true
	}

	cfg := config.DefaultConfig()
	cfg.AllowedCIDRs = []string{"127.0.0.0/27"}
	cfg.MaxConcurrency = 32
	cfg.RateLimitPerSec = config.MaxAllowedRateLimit
	cfg.ConnectTimeoutMs = 500
	cfg.ReadTimeoutMs = 500
	report, err := Run(context.Background(), RunOptions{
		TriggerMode:    "cli_oneshot",
		RequestedCIDRs: []string{"127.0.0.0/27"},
		Ports:          []int{1, 2, 3, 4, 5, 6, 7, 9},
		Config:         cfg,
		AllowLoopback:  true,
		IgnoreWindow:   true,
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if report.DiscoveryMode != "two_stage" {
		t.Fatalf("expected two-stage discovery for %d on-link hosts, got %q", report.HostsTargeted, report.DiscoveryMode)
	}
	// Every loopback address refuses closed ports, so each one is live and fully probed.
	if len(report.ProbedHosts) != report.HostsTargeted || report.HostsTargeted < twoStageMinHosts {
		t.Fatalf("probed_hosts=%d hosts_targeted=%d", len(report.ProbedHosts), report.HostsTargeted)
	}
	for _, ip := range report.ProbedHosts {
		if !netip.MustParsePrefix("127.0.0.0/27").Contains(netip.MustParseAddr(ip)) {
			t.Fatalf("probed host %s is outside the effective CIDR", ip)
		}
	}
}
