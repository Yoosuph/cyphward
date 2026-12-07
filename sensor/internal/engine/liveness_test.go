package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/checks"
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

func TestUseTwoStageDiscoveryGate(t *testing.T) {
	lan := []netip.Prefix{netip.MustParsePrefix("192.168.1.42/24")}
	onLink := []string{"192.168.1.0/24"}
	if !useTwoStageDiscovery(false, 254, 30, 50, 32, onLink, lan) {
		t.Fatalf("an on-link /24 with enough ports should use two-stage discovery")
	}
	if !useTwoStageDiscovery(false, 254, 30, 25, 16, onLink, lan) {
		t.Fatalf("a /24 at the old defaults (25/s, concurrency 16: ~41s/~38s liveness sweep) should use two-stage discovery")
	}
	if twoStageMaxHosts > 256 {
		t.Fatalf("twoStageMaxHosts=%d; larger sweeps risk neighbour-table eviction", twoStageMaxHosts)
	}
	v6 := []netip.Prefix{netip.MustParsePrefix("fd00:10::5/64")}
	cases := []struct {
		name   string
		skip   bool
		hosts  int
		ports  int
		rate   int
		conc   int
		cidrs  []string
		ifaces []netip.Prefix
	}{
		{"skip flag", true, 254, 30, 50, 32, onLink, lan},
		{"routed subnet", false, 254, 30, 50, 32, []string{"10.20.0.0/24"}, lan},
		{"no ARP-capable interface (tunnel only)", false, 254, 30, 50, 32, onLink, nil},
		{"on-link IPv6 (no IPv6 neighbour table is read)", false, 255, 30, 50, 32, []string{"fd00:10::/120"}, v6},
		{"too few hosts", false, twoStageMinHosts - 1, 30, 50, 32, onLink, lan},
		{"too many hosts", false, twoStageMaxHosts + 1, 30, 50, 32, onLink, lan},
		{"too few ports", false, 254, twoStageMinPorts - 1, 50, 32, onLink, lan},
		{"slow rate: liveness sweep longer than neighbour GC window", false, 254, 30, 5, 32, onLink, lan},
		{"20/s: ~51s liveness sweep, just over the bound", false, 254, 30, 20, 32, onLink, lan},
		{"low concurrency: silent hosts make the sweep ~61s", false, 254, 30, 100, 10, onLink, lan},
		{"zero concurrency", false, 254, 30, 50, 0, onLink, lan},
	}
	for _, tc := range cases {
		if useTwoStageDiscovery(tc.skip, tc.hosts, tc.ports, tc.rate, tc.conc, tc.cidrs, tc.ifaces) {
			t.Errorf("%s: expected the full sweep", tc.name)
		}
	}
}

func TestArpCapableInterfaceExcludesTunnels(t *testing.T) {
	eth := net.HardwareAddr{0x02, 0x42, 0xac, 0x11, 0x00, 0x02}
	cases := []struct {
		name  string
		flags net.Flags
		hw    net.HardwareAddr
		want  bool
	}{
		{"ethernet", net.FlagUp | net.FlagBroadcast | net.FlagMulticast, eth, true},
		{"wireguard (point-to-point, no MAC)", net.FlagUp | net.FlagPointToPoint, nil, false},
		{"openvpn tun in subnet mode (no MAC)", net.FlagUp | net.FlagBroadcast, nil, false},
		{"point-to-point with a MAC", net.FlagUp | net.FlagBroadcast | net.FlagPointToPoint, eth, false},
		{"non-broadcast link with a MAC", net.FlagUp | net.FlagMulticast, eth, false},
		{"loopback", net.FlagUp | net.FlagLoopback, nil, false},
		{"down", net.FlagBroadcast, eth, false},
	}
	for _, tc := range cases {
		if got := arpCapableInterface(tc.flags, tc.hw); got != tc.want {
			t.Errorf("%s: arpCapableInterface = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestLocalInterfacePrefixesSkipsTunnels(t *testing.T) {
	orig := listInterfacesFn
	defer func() { listInterfacesFn = orig }()
	ipnet := func(cidr string) *net.IPNet {
		ip, n, _ := net.ParseCIDR(cidr)
		n.IP = ip
		return n
	}
	listInterfacesFn = func() ([]netInterface, error) {
		return []netInterface{
			{Flags: net.FlagUp | net.FlagBroadcast, HardwareAddr: net.HardwareAddr{2, 0, 0, 0, 0, 1}, Addrs: []net.Addr{ipnet("192.168.1.42/24")}},
			{Flags: net.FlagUp | net.FlagPointToPoint, Addrs: []net.Addr{ipnet("10.8.0.2/24")}}, // wg0
		}, nil
	}
	got := localInterfacePrefixes()
	if len(got) != 1 || got[0] != netip.MustParsePrefix("192.168.1.0/24") {
		t.Fatalf("expected only the Ethernet prefix, got %v", got)
	}
	if useTwoStageDiscovery(false, 254, 30, 50, 32, []string{"10.8.0.0/24"}, got) {
		t.Fatalf("a subnet behind a WireGuard interface must use the full sweep")
	}
}

func TestArpCommandArgs(t *testing.T) {
	for _, goos := range []string{"darwin", "freebsd", "linux"} {
		if got := strings.Join(arpCommandArgs(goos), " "); got != "-an" {
			t.Errorf("%s: arp args %q, want -an (no reverse DNS)", goos, got)
		}
	}
	if got := strings.Join(arpCommandArgs("windows"), " "); got != "-a" {
		t.Errorf("windows: arp args %q, want -a", got)
	}
}

// loopbackListener opens a TCP listener on a specific 127.0.0.x address (Linux routes all of
// 127.0.0.0/8 to lo). The test is skipped where that is not possible.
func loopbackListener(t *testing.T, ip string, port int) int {
	t.Helper()
	ln, err := net.Listen("tcp", net.JoinHostPort(ip, strconv.Itoa(port)))
	if err != nil {
		t.Skipf("cannot listen on %s: %v", ip, err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

type livenessFake func(host string, port int) (open, alive bool)

// runLoopbackTwoStage scans 127.0.0.0/27 with faked liveness answers and a faked ARP table; stage 2
// still dials the real loopback ports, so whatever it probes is observable in the report.
func runLoopbackTwoStage(t *testing.T, ports []int, live livenessFake, arp map[netip.Addr]struct{}, arpOK bool) model.ScanReport {
	return runLoopbackTwoStageARPSeq(t, ports, live, []arpRead{{arp, arpOK}})
}

type arpRead struct {
	entries map[netip.Addr]struct{}
	ok      bool
}

// runLoopbackTwoStageARPSeq returns reads[i] for the i-th ARP read (repeating the last one).
func runLoopbackTwoStageARPSeq(t *testing.T, ports []int, live livenessFake, reads []arpRead) model.ScanReport {
	t.Helper()
	origLive, origARP := probeLivenessFn, readARPCacheFn
	t.Cleanup(func() { probeLivenessFn, readARPCacheFn = origLive, origARP })
	probeLivenessFn = func(_ context.Context, host string, port int, _ checks.ProbeConfig) (model.PortResult, bool, bool) {
		open, alive := live(host, port)
		return model.PortResult{Port: port, Protocol: "tcp"}, open, alive
	}
	var calls int
	readARPCacheFn = func(context.Context) (map[netip.Addr]struct{}, bool) {
		r := reads[min(calls, len(reads)-1)]
		calls++
		return r.entries, r.ok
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
		Ports:          ports,
		Config:         cfg,
		AllowLoopback:  true,
		IgnoreWindow:   true,
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if report.DiscoveryMode != "two_stage" {
		t.Fatalf("expected two-stage discovery, got %q", report.DiscoveryMode)
	}
	return report
}

func reportHasOpenPort(r model.ScanReport, ip string, port int) bool {
	for _, h := range r.Hosts {
		if h.IP != ip {
			continue
		}
		for _, p := range h.OpenPorts {
			if p.Port == port {
				return true
			}
		}
	}
	return false
}

func probedHostSet(r model.ScanReport) map[string]bool {
	out := make(map[string]bool, len(r.ProbedHosts))
	for _, ip := range r.ProbedHosts {
		out[ip] = true
	}
	return out
}

// twoStagePorts returns 8 ports where extra is never a liveness port: scope sorts ports, and the
// liveness picks are 8080 (preferred) then the lowest others (1, 2, 3).
func twoStagePorts(extra int) []int { return []int{1, 2, 3, 4, 5, 6, 8080, extra} }

func TestTwoStageSkipsSilentHostAndDoesNotReportItProbed(t *testing.T) {
	const silent = "127.0.0.5"
	hidden := loopbackListener(t, silent, 0) // only stage 2 could find this port
	report := runLoopbackTwoStage(t, twoStagePorts(hidden),
		func(host string, _ int) (bool, bool) { return false, host != silent },
		map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}}, true)

	probed := probedHostSet(report)
	if probed[silent] {
		t.Fatalf("silent host %s (no liveness answer, not in ARP) must not be listed in probed_hosts", silent)
	}
	if reportHasOpenPort(report, silent, hidden) {
		t.Fatalf("silent host %s should not have been probed in stage 2", silent)
	}
	if !probed["127.0.0.6"] || len(probed) != report.HostsTargeted-1 {
		t.Fatalf("every responsive host should be listed as probed (probed=%d targeted=%d)", len(probed), report.HostsTargeted)
	}
}

func TestTwoStageRetriesTimedOutLivenessPortWithFullTimeout(t *testing.T) {
	const host = "127.0.0.3"
	const slow = 8080 // a liveness port (see twoStagePorts)
	loopbackListener(t, host, slow)
	if got := selectLivenessPorts(twoStagePorts(9)); got[0] != slow {
		t.Fatalf("test setup: %d is not a liveness port (%v)", slow, got)
	}
	report := runLoopbackTwoStage(t, twoStagePorts(9),
		func(h string, port int) (bool, bool) {
			if h == host && port == slow {
				return false, false // timed out under the shortened liveness timeout
			}
			return false, true // refused: host is alive
		},
		map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}}, true)

	if !reportHasOpenPort(report, host, slow) {
		t.Fatalf("a liveness port that timed out must be probed again in stage 2 (port %d on %s missing)", slow, host)
	}
}

func TestTwoStageUnreadableARPProbesAndListsEveryTarget(t *testing.T) {
	const silent = "127.0.0.5"
	hidden := loopbackListener(t, silent, 0)
	readable := arpRead{map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}}, true}
	unreadable := arpRead{map[netip.Addr]struct{}{}, false}
	for name, reads := range map[string][]arpRead{
		"unreadable throughout":        {unreadable},
		"readable before, fails after": {readable, unreadable},
		"fails before, readable after": {unreadable, readable},
	} {
		t.Run(name, func(t *testing.T) {
			report := runLoopbackTwoStageARPSeq(t, twoStagePorts(hidden),
				func(host string, _ int) (bool, bool) { return false, host != silent }, reads)
			if len(report.ProbedHosts) != report.HostsTargeted {
				t.Fatalf("with an unreadable ARP table every target must be probed (probed=%d targeted=%d)",
					len(report.ProbedHosts), report.HostsTargeted)
			}
			if !reportHasOpenPort(report, silent, hidden) {
				t.Fatalf("silent host %s must still get the full port set when ARP is unreadable", silent)
			}
		})
	}
}

func TestTwoStageProbesHostFoundOnlyInPostSweepARPRead(t *testing.T) {
	// A firewalled host drops every liveness probe but answers ARP during the sweep: it only shows
	// up in the second neighbour-table read and must still get the full port set.
	const silent = "127.0.0.5"
	hidden := loopbackListener(t, silent, 0)
	before := map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}}
	after := map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}, netip.MustParseAddr(silent): {}}
	report := runLoopbackTwoStageARPSeq(t, twoStagePorts(hidden),
		func(host string, _ int) (bool, bool) { return false, host != silent },
		[]arpRead{{before, true}, {after, true}})
	if !probedHostSet(report)[silent] {
		t.Fatalf("host %s seen in the post-sweep ARP read must be listed as probed", silent)
	}
	if !reportHasOpenPort(report, silent, hidden) {
		t.Fatalf("host %s seen in the post-sweep ARP read must get the full port set", silent)
	}
}

func TestRunUsesFullSweepWhenGateRejects(t *testing.T) {
	origLive := probeLivenessFn
	defer func() { probeLivenessFn = origLive }()
	probeLivenessFn = func(context.Context, string, int, checks.ProbeConfig) (model.PortResult, bool, bool) {
		t.Errorf("liveness probes must not run when two-stage discovery is rejected")
		return model.PortResult{}, false, false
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
		Ports:          []int{1, 2, 3}, // fewer than twoStageMinPorts
		Config:         cfg,
		AllowLoopback:  true,
		IgnoreWindow:   true,
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if report.DiscoveryMode != "" || len(report.ProbedHosts) != 0 {
		t.Fatalf("expected a full sweep, got discovery_mode=%q probed_hosts=%d", report.DiscoveryMode, len(report.ProbedHosts))
	}
}

func TestLivenessProbesUseCappedTimeout(t *testing.T) {
	origLive, origARP := probeLivenessFn, readARPCacheFn
	defer func() { probeLivenessFn, readARPCacheFn = origLive, origARP }()
	var mu sync.Mutex
	var maxSeen time.Duration
	probeLivenessFn = func(_ context.Context, _ string, port int, cfg checks.ProbeConfig) (model.PortResult, bool, bool) {
		mu.Lock()
		maxSeen = max(maxSeen, cfg.ConnectTimeout)
		mu.Unlock()
		return model.PortResult{Port: port}, false, true
	}
	readARPCacheFn = func(context.Context) (map[netip.Addr]struct{}, bool) {
		return map[netip.Addr]struct{}{netip.MustParseAddr("192.0.2.1"): {}}, true
	}
	cfg := config.DefaultConfig()
	cfg.AllowedCIDRs = []string{"127.0.0.0/27"}
	cfg.MaxConcurrency = 32
	cfg.RateLimitPerSec = config.MaxAllowedRateLimit
	cfg.ConnectTimeoutMs = 2000
	if _, err := Run(context.Background(), RunOptions{
		TriggerMode:    "cli_oneshot",
		RequestedCIDRs: []string{"127.0.0.0/27"},
		Ports:          twoStagePorts(9),
		Config:         cfg,
		AllowLoopback:  true,
		IgnoreWindow:   true,
	}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if maxSeen == 0 || maxSeen > maxLivenessTimeout {
		t.Fatalf("liveness probes used a %v connect timeout; must be capped at %v", maxSeen, maxLivenessTimeout)
	}
}

func TestUsableARPTableRejectsEmptyParse(t *testing.T) {
	if _, ok := usableARPTable(parseProcNetARP([]byte("IP address       HW type     Flags       HW address            Mask     Device\n"))); ok {
		t.Fatalf("a header-only /proc/net/arp must count as unreadable")
	}
	localized := []byte("Schnittstelle: 192.168.1.42 --- 0x6\n  Internetadresse      Physische Adresse     Typ\n")
	if _, ok := usableARPTable(parseARPCommandOutput(localized)); ok {
		t.Fatalf("arp output with no parseable entries must count as unreadable")
	}
	if _, ok := usableARPTable(parseProcNetARP([]byte("IP address HW type Flags HW address Mask Device\n192.168.1.1 0x1 0x2 aa:bb:cc:dd:ee:01 * eth0\n"))); !ok {
		t.Fatalf("a table with a resolved entry must be usable")
	}
}
