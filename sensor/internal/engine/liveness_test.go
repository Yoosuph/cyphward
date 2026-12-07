package engine

import (
	"net/netip"
	"testing"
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
