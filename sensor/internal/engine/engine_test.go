package engine

import (
	"context"
	"encoding/json"
	"net"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

var uuidV4Re = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func TestEngineEndToEndLoopbackDiscoveryUUIDAndWindowGuard(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	_, portStr, _ := net.SplitHostPort(ln.Addr().String())
	openPort, _ := strconv.Atoi(portStr)

	cfg := config.DefaultConfig()
	cfg.AllowedCIDRs = []string{"127.0.0.1/32"}
	cfg.ScanWindows = []string{"Mon-Fri 20:00-06:00"}
	cfg.MaxConcurrency = 4
	cfg.RateLimitPerSec = 50
	cfg.ConnectTimeoutMs = 1000
	cfg.ReadTimeoutMs = 1000

	// Outside scan window -> must refuse unless IgnoreWindow=true
	tueAfternoon := func() time.Time { return time.Date(2026, 12, 8, 14, 0, 0, 0, time.UTC) }
	if _, err := Run(context.Background(), RunOptions{
		TriggerMode:    "cli_oneshot",
		RequestedCIDRs: []string{"127.0.0.1/32"},
		Ports:          []int{openPort},
		Config:         cfg,
		AllowLoopback:  true,
		NowFunc:        tueAfternoon,
	}); err == nil {
		t.Fatalf("expected Run to refuse outside scan_windows")
	}

	// Inside scan window -> succeeds with valid RFC 4122 UUIDv4 ClientRunID, verbose live progress, and monotonic snapshots
	tueNight := func() time.Time { return time.Date(2026, 12, 8, 22, 0, 0, 0, time.UTC) }
	var progressLines []string
	var snapshots []model.ProgressSnapshot
	report, err := Run(context.Background(), RunOptions{
		TriggerMode:      "cli_oneshot",
		RequestedCIDRs:   []string{"127.0.0.1/32"},
		Ports:            []int{openPort},
		Config:           cfg,
		AllowLoopback:    true,
		NowFunc:          tueNight,
		VerboseProgress:  true,
		ProgressInterval: 20 * time.Millisecond,
		ProgressFn: func(msg string) {
			progressLines = append(progressLines, msg)
		},
		SnapshotFn: func(snap model.ProgressSnapshot) {
			snapshots = append(snapshots, snap)
		},
	})
	if err != nil {
		t.Fatalf("engine.Run failed: %v", err)
	}
	if report.HostsDiscovered != 1 || report.OpenPortsCount != 1 {
		t.Fatalf("expected 1 host / 1 open port, got hosts=%d ports=%d", report.HostsDiscovered, report.OpenPortsCount)
	}
	if !uuidV4Re.MatchString(report.ClientRunID) {
		t.Fatalf("ClientRunID %q is not a valid RFC 4122 UUIDv4", report.ClientRunID)
	}
	joinedProgress := strings.Join(progressLines, "\n")
	if !strings.Contains(joinedProgress, "[+] 127.0.0.1:") {
		t.Fatalf("expected live open-port discovery line in progress output, got:\n%s", joinedProgress)
	}
	if len(snapshots) < 2 {
		t.Fatalf("expected >=2 progress snapshots, got %d", len(snapshots))
	}
	prevPct := -1
	for _, s := range snapshots {
		if s.Percent < prevPct || s.Percent > 99 {
			t.Fatalf("non-monotonic or out-of-range snapshot percent: %d after %d", s.Percent, prevPct)
		}
		prevPct = s.Percent
	}
	if snapshots[len(snapshots)-1].Phase != "uploading" {
		t.Fatalf("expected final snapshot phase uploading, got %q", snapshots[len(snapshots)-1].Phase)
	}

	// Cancelled context must return ctx.Err(), never (partialReport, nil)
	cctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Run(cctx, RunOptions{
		TriggerMode:    "cli_oneshot",
		RequestedCIDRs: []string{"127.0.0.1/32"},
		Ports:          []int{openPort},
		Config:         cfg,
		AllowLoopback:  true,
		NowFunc:        tueNight,
	}); err == nil {
		t.Fatalf("expected error on cancelled context")
	}
}

func TestEnforcePayloadSizeBoundPreservesConsistencyAndStaysUnderLimit(t *testing.T) {
	bigVal := strings.Repeat("x", 30000)
	report := model.ScanReport{
		ClientRunID: newRunID(),
		Hosts:       make([]model.HostResult, 0, 200),
		Findings:    make([]model.Finding, 0, 120),
	}
	for i := 0; i < 200; i++ {
		report.Hosts = append(report.Hosts, model.HostResult{
			IP: "10.0.0." + strconv.Itoa(i+1),
			OpenPorts: []model.PortResult{{
				Port:   80,
				Banner: strings.Repeat("b", 5000),
			}},
		})
	}
	for i := 0; i < 120; i++ {
		sev := model.SeverityLow
		if i < 5 {
			sev = model.SeverityCritical
		}
		report.Findings = append(report.Findings, model.Finding{
			CheckID:     "INT-SVC-001",
			Severity:    sev,
			HostIP:      "10.0.0.1",
			Port:        6379,
			Fingerprint: "fp-" + strconv.Itoa(i),
			Evidence:    map[string]any{"blob": bigVal},
		})
	}
	report.FindingsSummary = summarizeFindings(report.Findings)

	enforcePayloadSizeBound(&report)
	if !report.Truncated {
		t.Fatalf("expected Truncated=true for oversized payload")
	}
	b, err := json.Marshal(&report)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if len(b) > MaxReportPayloadBytes {
		t.Fatalf("payload still exceeds MaxReportPayloadBytes: %d > %d", len(b), MaxReportPayloadBytes)
	}
	if report.FindingsSummary.Total != len(report.Findings) {
		t.Fatalf("FindingsSummary.Total (%d) != len(Findings) (%d)", report.FindingsSummary.Total, len(report.Findings))
	}
	if report.TotalFindingsBeforeTruncation != 120 {
		t.Fatalf("expected TotalFindingsBeforeTruncation=120, got %d", report.TotalFindingsBeforeTruncation)
	}
}
