package engine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/checks"
	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
	"github.com/Yoosuph/cyphward/sensor/internal/scope"
	"github.com/Yoosuph/cyphward/sensor/internal/version"
)

// MaxReportPayloadBytes ensures uploads stay safely under Core API's 2 MiB limit.
const MaxReportPayloadBytes = 1800 * 1024

// RunOptions configures a single scan execution.
type RunOptions struct {
	TriggerMode    string
	RequestedCIDRs []string
	Ports          []int
	Config         config.Config
	// IgnoreWindow allows explicit one-shot CLI overrides of configured scan_windows.
	IgnoreWindow bool
	// AllowLoopback is strictly for automated unit/integration tests.
	AllowLoopback bool
	// NowFunc overrides current time for deterministic tests.
	NowFunc func() time.Time
	// ProgressFn optionally receives human-readable progress messages.
	ProgressFn func(msg string)
	// VerboseProgress enables live per-port discoveries, periodic probe ticks, and per-check/finding output.
	VerboseProgress bool
	// ProgressInterval overrides the periodic discovery status interval (defaults to 3s when <= 0).
	ProgressInterval time.Duration
	// OnStart is invoked strictly after config, scan_windows, target CIDRs, and ports are validated,
	// right before any network probes are sent. Returning an error aborts the scan cleanly.
	OnStart func(ctx context.Context) error
	// SnapshotFn optionally receives structured live progress snapshots for dashboard streaming.
	SnapshotFn func(snap model.ProgressSnapshot)
}

type hostPortKey struct {
	ip   netip.Addr
	port int
}

const (
	maxSnapshotEvents = 20
	maxSnapshotHosts  = 50
	maxSnapshotPorts  = 32
)

type progressTracker struct {
	mu              sync.Mutex
	emitMu          sync.Mutex
	snapshotFn      func(model.ProgressSnapshot)
	phase           string
	percent         int
	probesCompleted int
	probesTotal     int
	hostsTargeted   int
	findingsSoFar   int
	currentTarget   string
	events          []string
	discovered      map[netip.Addr][]model.PortResult
	hostnames       map[netip.Addr]string
	seenFindings    map[string]struct{}
	lastEmit        time.Time
}

func newProgressTracker(hostsTargeted int, snapshotFn func(model.ProgressSnapshot)) *progressTracker {
	return &progressTracker{
		snapshotFn:    snapshotFn,
		hostsTargeted: hostsTargeted,
		discovered:    make(map[netip.Addr][]model.PortResult),
		hostnames:     make(map[netip.Addr]string),
		seenFindings:  make(map[string]struct{}),
	}
}

func (t *progressTracker) appendEventLocked(line string) {
	cleaned := checks.SanitizeText(line, 220)
	if cleaned == "" {
		return
	}
	t.events = append(t.events, cleaned)
	if len(t.events) > maxSnapshotEvents {
		t.events = append([]string(nil), t.events[len(t.events)-maxSnapshotEvents:]...)
	}
}

func (t *progressTracker) buildSnapshotLocked() model.ProgressSnapshot {
	ips := make([]netip.Addr, 0, len(t.discovered))
	totalPorts := 0
	for ip, ports := range t.discovered {
		if len(ports) > 0 {
			ips = append(ips, ip)
			totalPorts += len(ports)
		}
	}
	sort.Slice(ips, func(i, j int) bool { return ips[i].Compare(ips[j]) < 0 })

	hostLimit := len(ips)
	if hostLimit > maxSnapshotHosts {
		hostLimit = maxSnapshotHosts
	}
	hosts := make([]model.HostResult, 0, hostLimit)
	for _, ip := range ips[:hostLimit] {
		rawPorts := t.discovered[ip]
		sortedPorts := make([]model.PortResult, len(rawPorts))
		copy(sortedPorts, rawPorts)
		sort.Slice(sortedPorts, func(i, j int) bool { return sortedPorts[i].Port < sortedPorts[j].Port })
		if len(sortedPorts) > maxSnapshotPorts {
			sortedPorts = sortedPorts[:maxSnapshotPorts]
		}
		// Keep live progress payload compact by omitting port banners until final report.
		for i := range sortedPorts {
			sortedPorts[i].Banner = ""
		}
		hosts = append(hosts, model.HostResult{
			IP:        ip.String(),
			Hostname:  t.hostnames[ip],
			OpenPorts: sortedPorts,
		})
	}

	eventsCopy := make([]string, len(t.events))
	copy(eventsCopy, t.events)

	snap := model.ProgressSnapshot{
		Phase:           t.phase,
		Percent:         t.percent,
		ProbesCompleted: t.probesCompleted,
		ProbesTotal:     t.probesTotal,
		HostsTargeted:   t.hostsTargeted,
		LiveHosts:       len(ips),
		OpenPorts:       totalPorts,
		FindingsSoFar:   t.findingsSoFar,
		CurrentTarget:   t.currentTarget,
		RecentEvents:    eventsCopy,
		Hosts:           hosts,
	}
	boundSnapshotSize(&snap)
	return snap
}

// maxSnapshotBytes keeps every live progress POST well under the API's progress body cap.
const maxSnapshotBytes = 48 * 1024

// boundSnapshotSize trims the host list (then events) until the JSON encoding fits maxSnapshotBytes.
func boundSnapshotSize(snap *model.ProgressSnapshot) {
	for {
		raw, err := json.Marshal(snap)
		if err != nil || len(raw) <= maxSnapshotBytes {
			return
		}
		switch {
		case len(snap.Hosts) > 0:
			snap.Hosts = snap.Hosts[:len(snap.Hosts)*3/4]
		case len(snap.RecentEvents) > 0:
			snap.RecentEvents = snap.RecentEvents[len(snap.RecentEvents)/2:]
			if len(snap.RecentEvents) == 1 {
				snap.RecentEvents = nil
			}
		default:
			return
		}
	}
}

func (t *progressTracker) flush() {
	if t.snapshotFn == nil {
		return
	}
	t.emitMu.Lock()
	defer t.emitMu.Unlock()
	t.mu.Lock()
	if t.phase == "" {
		t.mu.Unlock()
		return
	}
	snap := t.buildSnapshotLocked()
	t.lastEmit = time.Now()
	t.mu.Unlock()
	t.snapshotFn(snap)
}

func (t *progressTracker) maybeFlush(minInterval time.Duration) {
	if t.snapshotFn == nil {
		return
	}
	t.mu.Lock()
	tooSoon := time.Since(t.lastEmit) < minInterval
	t.mu.Unlock()
	if tooSoon {
		return
	}
	t.flush()
}

func (t *progressTracker) setPhase(phase string, pct, probesDone, probesTotal int, target, eventLine string) {
	t.mu.Lock()
	t.phase = phase
	if pct > t.percent {
		if pct > 99 {
			pct = 99
		}
		t.percent = pct
	}
	t.probesCompleted = probesDone
	t.probesTotal = probesTotal
	t.currentTarget = checks.SanitizeText(target, 128)
	if eventLine != "" {
		t.appendEventLocked(eventLine)
	}
	t.mu.Unlock()
	t.flush()
}

func (t *progressTracker) updateProgress(pct, probesDone, probesTotal int, target string) {
	t.mu.Lock()
	if pct > t.percent {
		if pct > 99 {
			pct = 99
		}
		t.percent = pct
	}
	t.probesCompleted = probesDone
	t.probesTotal = probesTotal
	if target != "" {
		t.currentTarget = checks.SanitizeText(target, 128)
	}
	t.mu.Unlock()
	t.flush()
}

func (t *progressTracker) recordOpenPort(ip netip.Addr, res model.PortResult, eventLine string) {
	t.mu.Lock()
	existing := t.discovered[ip]
	dup := false
	for _, p := range existing {
		if p.Port == res.Port {
			dup = true
			break
		}
	}
	if !dup {
		t.discovered[ip] = append(existing, res)
	}
	if eventLine != "" {
		t.appendEventLocked(eventLine)
	}
	t.mu.Unlock()
	t.maybeFlush(1500 * time.Millisecond)
}

func (t *progressTracker) setHostnames(hostnames map[netip.Addr]string) {
	t.mu.Lock()
	for ip, hn := range hostnames {
		if hn != "" {
			t.hostnames[ip] = hn
		}
	}
	t.mu.Unlock()
}

func (t *progressTracker) recordEvent(eventLine string) {
	t.mu.Lock()
	t.appendEventLocked(eventLine)
	t.mu.Unlock()
}

func (t *progressTracker) recordFindings(items []model.Finding) {
	if len(items) == 0 {
		return
	}
	t.mu.Lock()
	added := false
	for _, f := range items {
		if _, dup := t.seenFindings[f.Fingerprint]; dup {
			continue
		}
		t.seenFindings[f.Fingerprint] = struct{}{}
		t.findingsSoFar++
		added = true
		t.appendEventLocked(fmt.Sprintf("[!] %s %s %s:%d — %s",
			strings.ToUpper(f.Severity), f.CheckID, f.HostIP, f.Port, f.Title))
	}
	t.mu.Unlock()
	if added {
		t.maybeFlush(1200 * time.Millisecond)
	}
}

// Run executes a bounded, rate-limited internal network scan honoring all local safety guardrails.
func Run(ctx context.Context, opts RunOptions) (model.ScanReport, error) {
	cfg := opts.Config
	if err := cfg.Normalize(); err != nil {
		return model.ScanReport{}, err
	}

	nowFn := opts.NowFunc
	if nowFn == nil {
		nowFn = time.Now
	}
	if !opts.IgnoreWindow && len(cfg.ScanWindows) > 0 {
		ok, err := scope.InAnyWindow(cfg.ScanWindows, nowFn())
		if err != nil {
			return model.ScanReport{}, err
		}
		if !ok {
			return model.ScanReport{}, errors.New("current time is outside locally configured scan_windows")
		}
	}

	policy := scope.Policy{
		AllowedCIDRs:       cfg.AllowedCIDRs,
		ExcludedCIDRs:      cfg.ExcludedCIDRs,
		ScanWindows:        cfg.ScanWindows,
		AllowPublicTargets: cfg.AllowPublicTargets,
		AllowLoopback:      opts.AllowLoopback,
	}

	targets, effectiveCIDRs, err := scope.ResolveTargets(opts.RequestedCIDRs, policy)
	if err != nil {
		return model.ScanReport{}, err
	}

	ports, err := scope.IntersectPorts(opts.Ports, cfg.Ports, checks.DefaultPorts)
	if err != nil {
		return model.ScanReport{}, err
	}

	limiter := scope.NewRateLimiter(cfg.RateLimitPerSec)
	probeCfg := checks.ProbeConfig{
		ConnectTimeout: time.Duration(cfg.ConnectTimeoutMs) * time.Millisecond,
		ReadTimeout:    time.Duration(cfg.ReadTimeoutMs) * time.Millisecond,
		Limiter:        limiter,
	}

	started := time.Now().UTC()
	report := model.ScanReport{
		ClientRunID:    newRunID(),
		SensorVersion:  version.Version,
		TriggerMode:    opts.TriggerMode,
		RequestedCIDRs: opts.RequestedCIDRs,
		EffectiveCIDRs: effectiveCIDRs,
		ExcludedCIDRs:  cfg.ExcludedCIDRs,
		EffectivePorts: append([]int{}, ports...),
		StartedAt:      started,
		HostsTargeted:  len(targets),
		Hosts:          []model.HostResult{},
		Findings:       []model.Finding{},
	}
	if len(report.RequestedCIDRs) == 0 {
		report.RequestedCIDRs = append([]string{}, effectiveCIDRs...)
	}

	var emitMu sync.Mutex
	var emit func(string)
	if opts.ProgressFn != nil {
		emit = func(msg string) {
			emitMu.Lock()
			defer emitMu.Unlock()
			opts.ProgressFn(msg)
		}
	}

	progressInterval := opts.ProgressInterval
	if progressInterval <= 0 {
		progressInterval = 3 * time.Second
	}

	if opts.OnStart != nil {
		if err := opts.OnStart(ctx); err != nil {
			return model.ScanReport{}, err
		}
	}

	tracker := newProgressTracker(len(targets), opts.SnapshotFn)
	useTwoStage := !cfg.SkipHostDiscovery && len(targets) >= twoStageMinHosts && len(targets) <= twoStageMaxHosts &&
		len(ports) >= twoStageMinPorts && allCIDRsOnLink(effectiveCIDRs, interfacePrefixesFn())

	var discovered map[netip.Addr][]model.PortResult
	if useTwoStage {
		livenessPorts := selectLivenessPorts(ports)
		if emit != nil {
			emit(fmt.Sprintf("Scanning %s — %d host(s), %d port(s) (fast 2-stage LAN discovery; concurrency=%d, rate=%d/s)...",
				strings.Join(effectiveCIDRs, ", "), len(targets), len(ports),
				cfg.MaxConcurrency, cfg.RateLimitPerSec))
		}
		liveTargets, preDiscovered, probed := discoverLiveHosts(
			ctx, targets, livenessPorts, cfg.MaxConcurrency, probeCfg,
			emit, opts.VerboseProgress, progressInterval, tracker,
		)
		if err := ctx.Err(); err != nil {
			return model.ScanReport{}, err
		}
		if emit != nil {
			emit(fmt.Sprintf("Host discovery found %d responsive host(s) out of %d in %s; probing full %d-port set...",
				len(liveTargets), len(targets), formatDurationShort(time.Since(started)), len(ports)))
		}
		report.DiscoveryMode = "two_stage"
		report.ProbedHosts = make([]string, 0, len(liveTargets))
		for _, ip := range liveTargets {
			report.ProbedHosts = append(report.ProbedHosts, ip.String())
		}
		discovered = discoverOpenPorts(
			ctx, liveTargets, ports, cfg.MaxConcurrency, probeCfg,
			emit, opts.VerboseProgress, progressInterval, tracker,
			preDiscovered, probed, 45, 85,
		)
	} else {
		if emit != nil {
			totalProbes := len(targets) * len(ports)
			minDur := time.Duration((float64(totalProbes) / float64(cfg.RateLimitPerSec)) * float64(time.Second))
			timeoutDur := time.Duration((float64(totalProbes) * float64(cfg.ConnectTimeoutMs) / float64(cfg.MaxConcurrency)) * float64(time.Millisecond))
			estLabel := ">=" + formatDurationShort(minDur)
			if timeoutDur > minDur+5*time.Second {
				estLabel = fmt.Sprintf("~%s-%s", formatDurationShort(minDur), formatDurationShort(timeoutDur))
			}
			emit(fmt.Sprintf("Scanning %s — %d host(s) x %d port(s) (%d probes; concurrency=%d, rate=%d/s, est %s)...",
				strings.Join(effectiveCIDRs, ", "), len(targets), len(ports), totalProbes,
				cfg.MaxConcurrency, cfg.RateLimitPerSec, estLabel))
		}
		discovered = discoverOpenPorts(
			ctx, targets, ports, cfg.MaxConcurrency, probeCfg,
			emit, opts.VerboseProgress, progressInterval, tracker,
			nil, nil, 0, 85,
		)
	}
	if err := ctx.Err(); err != nil {
		return model.ScanReport{}, err
	}

	// Build sorted host list + concurrent bounded reverse DNS lookups
	hostIPs := make([]netip.Addr, 0, len(discovered))
	for ip := range discovered {
		if len(discovered[ip]) > 0 {
			hostIPs = append(hostIPs, ip)
		}
	}
	sort.Slice(hostIPs, func(i, j int) bool { return hostIPs[i].Compare(hostIPs[j]) < 0 })

	hostnames := lookupHostnamesConcurrent(ctx, hostIPs, cfg.MaxConcurrency)
	if err := ctx.Err(); err != nil {
		return model.ScanReport{}, err
	}
	tracker.setHostnames(hostnames)

	hosts := make([]model.HostResult, 0, len(hostIPs))
	totalOpenPorts := 0
	for _, ip := range hostIPs {
		openPorts := discovered[ip]
		sort.Slice(openPorts, func(i, j int) bool { return openPorts[i].Port < openPorts[j].Port })
		totalOpenPorts += len(openPorts)
		hosts = append(hosts, model.HostResult{
			IP:        ip.String(),
			Hostname:  hostnames[ip],
			OpenPorts: openPorts,
		})
	}
	report.Hosts = hosts
	report.HostsDiscovered = len(hosts)
	report.OpenPortsCount = totalOpenPorts

	if emit != nil {
		if report.OpenPortsCount > 0 {
			emit(fmt.Sprintf("Discovery complete in %s: %d live host(s), %d open port(s). Running security checks...",
				formatDurationShort(time.Since(started)), report.HostsDiscovered, report.OpenPortsCount))
		} else {
			emit(fmt.Sprintf("Discovery complete in %s: 0 open ports found across %d host(s).",
				formatDurationShort(time.Since(started)), report.HostsTargeted))
		}
	}

	// Phase 3: Targeted non-destructive protocol checks on discovered open ports
	findings := runProtocolChecks(ctx, hosts, cfg.MaxConcurrency, probeCfg, emit, opts.VerboseProgress, progressInterval, tracker)
	if err := ctx.Err(); err != nil {
		return model.ScanReport{}, err
	}

	findings = dedupAndSortFindings(findings)
	report.Findings = findings
	report.FindingsSummary = summarizeFindings(findings)
	report.CompletedAt = time.Now().UTC()

	enforcePayloadSizeBound(&report)
	tracker.setPhase("uploading", 99, 0, 0, "", fmt.Sprintf("Scan finished (%d host(s), %d open port(s), %d finding(s)); uploading results...",
		report.HostsDiscovered, report.OpenPortsCount, report.FindingsSummary.Total))
	return report, nil
}

type probeTask struct {
	hostIdx int
	ip      netip.Addr
	port    int
}

// discoverLiveHosts runs Stage 1 fast LAN host discovery:
//  1. Reads the OS ARP/neighbor cache (instant, zero packets).
//  2. Probes up to 4 high-signal ports strictly from effective_ports on remaining hosts with short-circuit
//     on open port OR TCP RST (ECONNREFUSED).
//  3. Re-reads the OS ARP cache after the sweep to catch firewalled local-LAN hosts that answered ARP.
func discoverLiveHosts(
	ctx context.Context,
	targets []netip.Addr,
	livenessPorts []int,
	concurrency int,
	probeCfg checks.ProbeConfig,
	emit func(string),
	verbose bool,
	progressInterval time.Duration,
	tracker *progressTracker,
) ([]netip.Addr, map[netip.Addr][]model.PortResult, map[hostPortKey]struct{}) {
	targetSet := make(map[netip.Addr]struct{}, len(targets))
	for _, ip := range targets {
		targetSet[ip] = struct{}{}
	}

	liveSet := make(map[netip.Addr]struct{})
	discovered := make(map[netip.Addr][]model.PortResult)
	probed := make(map[hostPortKey]struct{})

	arpBefore, arpOK := readARPCacheFn(ctx)
	arpSeedCount := 0
	for ip := range arpBefore {
		if _, ok := targetSet[ip]; ok {
			liveSet[ip] = struct{}{}
			arpSeedCount++
		}
	}

	remaining := make([]netip.Addr, 0, len(targets))
	for _, ip := range targets {
		if _, already := liveSet[ip]; !already {
			remaining = append(remaining, ip)
		}
	}

	totalProbes := int64(len(remaining)) * int64(len(livenessPorts))
	startMsg := fmt.Sprintf("Discovering live hosts across %d targets (%d already in local ARP cache)...",
		len(targets), arpSeedCount)
	tracker.setPhase("discovering_hosts", 2, 0, int(totalProbes), "", startMsg)
	if verbose && emit != nil && arpSeedCount > 0 {
		emit(fmt.Sprintf("  [arp] %d target host(s) already present in local neighbor cache", arpSeedCount))
	}

	livenessCfg := probeCfg
	if livenessCfg.ConnectTimeout > maxLivenessTimeout {
		livenessCfg.ConnectTimeout = maxLivenessTimeout
	}

	var mu sync.Mutex
	var completed atomic.Int64
	var responsive atomic.Int64
	responsive.Store(int64(arpSeedCount))
	var lastIdx atomic.Int64

	if len(remaining) > 0 && len(livenessPorts) > 0 {
		var tickerWg sync.WaitGroup
		stopTicker := make(chan struct{})
		tickerWg.Add(1)
		go func() {
			defer tickerWg.Done()
			ticker := time.NewTicker(progressInterval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-stopTicker:
					return
				case <-ticker.C:
					done := completed.Load()
					idx := int(lastIdx.Load())
					curHost := ""
					if idx >= 0 && idx < len(remaining) {
						curHost = remaining[idx].String()
					}
					pct := 2
					if totalProbes > 0 {
						pct = 2 + int(done*42/totalProbes)
					}
					tracker.updateProgress(pct, int(done), int(totalProbes), curHost)
					if verbose && emit != nil && totalProbes > 0 {
						emit(fmt.Sprintf("  [discover] host sweep %d/%d (%.1f%%) · probing %s · %d responsive host(s)",
							done, totalProbes, float64(done)*100.0/float64(totalProbes), curHost, responsive.Load()))
					}
				}
			}
		}()

		type hostTask struct {
			idx int
			ip  netip.Addr
		}
		hostCh := make(chan hostTask, concurrency*2)
		var wg sync.WaitGroup
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for task := range hostCh {
					if ctx.Err() != nil {
						return
					}
					lastIdx.Store(int64(task.idx))
					for pIdx, port := range livenessPorts {
						if ctx.Err() != nil {
							return
						}
						res, open, alive := checks.ProbeTCPHostLiveness(ctx, task.ip.String(), port, livenessCfg)
						mu.Lock()
						// Only definitive answers (open / refused) count as probed. A liveness probe that timed
						// out under the shortened timeout is retried in stage 2 with the full connect timeout.
						if open || alive {
							probed[hostPortKey{ip: task.ip, port: port}] = struct{}{}
						}
						if open {
							discovered[task.ip] = append(discovered[task.ip], res)
							if _, existed := liveSet[task.ip]; !existed {
								liveSet[task.ip] = struct{}{}
								responsive.Add(1)
							}
						} else if alive {
							if _, existed := liveSet[task.ip]; !existed {
								liveSet[task.ip] = struct{}{}
								responsive.Add(1)
							}
						}
						mu.Unlock()

						if open {
							ev := fmt.Sprintf("[+] %s:%d/%s (%s) open", task.ip, res.Port, res.Protocol, res.Service)
							if res.Banner != "" {
								ev = fmt.Sprintf("%s — %s", ev, res.Banner)
							}
							tracker.recordOpenPort(task.ip, res, ev)
							if verbose && emit != nil {
								emit("  " + ev)
							}
							completed.Add(int64(len(livenessPorts) - pIdx))
							break
						}
						if alive {
							completed.Add(int64(len(livenessPorts) - pIdx))
							break
						}
						completed.Add(1)
					}
				}
			}()
		}

		go func() {
			defer close(hostCh)
			for idx, ip := range remaining {
				select {
				case <-ctx.Done():
					return
				case hostCh <- hostTask{idx: idx, ip: ip}:
				}
			}
		}()

		wg.Wait()
		close(stopTicker)
		tickerWg.Wait()
	}

	if ctx.Err() == nil {
		// Re-read ARP cache after probes to pick up firewalled LAN hosts that answered ARP despite dropping TCP SYN.
		arpAfter, arpAfterOK := readARPCacheFn(ctx)
		if !arpOK || !arpAfterOK {
			// Without a readable neighbor table we cannot tell silent-but-present hosts from absent
			// ones, so fall back to probing every target in stage 2 (never silently skip hosts).
			for _, ip := range targets {
				liveSet[ip] = struct{}{}
			}
			if verbose && emit != nil {
				emit("  [arp] neighbor cache unavailable; probing all targets on the full port set")
			}
		}
		postARPNew := 0
		for ip := range arpAfter {
			if _, inScope := targetSet[ip]; !inScope {
				continue
			}
			if _, existed := liveSet[ip]; !existed {
				liveSet[ip] = struct{}{}
				postARPNew++
			}
		}
		if postARPNew > 0 && verbose && emit != nil {
			emit(fmt.Sprintf("  [arp] +%d additional firewalled LAN host(s) detected via neighbor cache", postARPNew))
		}
	}

	liveTargets := make([]netip.Addr, 0, len(liveSet))
	for ip := range liveSet {
		liveTargets = append(liveTargets, ip)
	}
	sort.Slice(liveTargets, func(i, j int) bool { return liveTargets[i].Compare(liveTargets[j]) < 0 })
	tracker.recordEvent(fmt.Sprintf("Host discovery found %d responsive host(s) out of %d.", len(liveTargets), len(targets)))
	return liveTargets, discovered, probed
}

func discoverOpenPorts(
	ctx context.Context,
	targets []netip.Addr,
	ports []int,
	concurrency int,
	probeCfg checks.ProbeConfig,
	emit func(string),
	verbose bool,
	progressInterval time.Duration,
	tracker *progressTracker,
	existing map[netip.Addr][]model.PortResult,
	skipProbed map[hostPortKey]struct{},
	pctStart int,
	pctEnd int,
) map[netip.Addr][]model.PortResult {
	var mu sync.Mutex
	discovered := make(map[netip.Addr][]model.PortResult, len(existing))
	var liveHosts atomic.Int64
	var openPorts atomic.Int64
	for ip, list := range existing {
		copied := make([]model.PortResult, len(list))
		copy(copied, list)
		discovered[ip] = copied
		if len(copied) > 0 {
			liveHosts.Add(1)
			openPorts.Add(int64(len(copied)))
		}
	}

	// Build exact remaining probe list so percentages and progress counters are exact.
	todo := make([]probeTask, 0, len(targets)*len(ports))
	for idx, ip := range targets {
		for _, port := range ports {
			if skipProbed != nil {
				if _, done := skipProbed[hostPortKey{ip: ip, port: port}]; done {
					continue
				}
			}
			todo = append(todo, probeTask{hostIdx: idx, ip: ip, port: port})
		}
	}

	totalProbes := int64(len(todo))
	tracker.setPhase("probing_ports", pctStart, 0, int(totalProbes), "",
		fmt.Sprintf("Probing %d host(s) across %d port(s) (%d probes)...", len(targets), len(ports), totalProbes))
	if totalProbes == 0 {
		tracker.updateProgress(pctEnd, 0, 0, "")
		return discovered
	}

	tasks := make(chan probeTask, concurrency*2)
	var completed atomic.Int64
	var lastHostIdx atomic.Int64

	var tickerWg sync.WaitGroup
	stopTicker := make(chan struct{})
	tickerWg.Add(1)
	go func() {
		defer tickerWg.Done()
		ticker := time.NewTicker(progressInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stopTicker:
				return
			case <-ticker.C:
				done := completed.Load()
				idx := int(lastHostIdx.Load())
				curHost := ""
				if idx >= 0 && idx < len(targets) {
					curHost = targets[idx].String()
				}
				pct := pctStart
				if totalProbes > 0 && pctEnd > pctStart {
					pct = pctStart + int(done*int64(pctEnd-pctStart)/totalProbes)
				}
				tracker.updateProgress(pct, int(done), int(totalProbes), curHost)
				if verbose && emit != nil {
					pctFloat := float64(done) * 100.0 / float64(totalProbes)
					emit(fmt.Sprintf("  [discover] %d/%d probes (%.1f%%) · probing %s · %d live host(s), %d open port(s)",
						done, totalProbes, pctFloat, curHost, liveHosts.Load(), openPorts.Load()))
				}
			}
		}
	}()

	var wg sync.WaitGroup
	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for task := range tasks {
				if ctx.Err() != nil {
					return
				}
				lastHostIdx.Store(int64(task.hostIdx))
				if res, open := checks.ProbeTCPPort(ctx, task.ip.String(), task.port, probeCfg); open {
					mu.Lock()
					if len(discovered[task.ip]) == 0 {
						liveHosts.Add(1)
					}
					discovered[task.ip] = append(discovered[task.ip], res)
					openPorts.Add(1)
					mu.Unlock()
					ev := fmt.Sprintf("[+] %s:%d/%s (%s) open", task.ip, res.Port, res.Protocol, res.Service)
					if res.Banner != "" {
						ev = fmt.Sprintf("%s — %s", ev, res.Banner)
					}
					tracker.recordOpenPort(task.ip, res, ev)
					if verbose && emit != nil {
						emit("  " + ev)
					}
				}
				completed.Add(1)
			}
		}()
	}

	go func() {
		defer close(tasks)
		for _, task := range todo {
			select {
			case <-ctx.Done():
				return
			case tasks <- task:
			}
		}
	}()

	wg.Wait()
	close(stopTicker)
	tickerWg.Wait()
	tracker.updateProgress(pctEnd, int(completed.Load()), int(totalProbes), "")
	return discovered
}

type checkTask struct {
	host     string
	hostname string
	port     model.PortResult
}

func checkLabelForPort(port int) string {
	switch port {
	case 445:
		return "SMBv1 / SMB signing"
	case 389, 3268:
		return "anonymous / cleartext LDAP"
	case 636, 3269:
		return "LDAPS / internal TLS"
	case 23:
		return "cleartext Telnet"
	case 5985:
		return "unencrypted WinRM HTTP"
	case 5900:
		return "VNC authentication"
	case 3389:
		return "RDP NLA enforcement"
	case 6379:
		return "unauthenticated Redis"
	case 2375:
		return "unauthenticated Docker API"
	case 27017:
		return "unauthenticated MongoDB"
	case 9200:
		return "unauthenticated Elasticsearch"
	case 11211:
		return "unauthenticated Memcached"
	case 21:
		return "cleartext / anonymous FTP"
	case 80, 8080, 9000:
		return "internal admin panels"
	case 443, 8443:
		return "internal admin panels / TLS"
	case 5986, 2376:
		return "internal TLS"
	default:
		return ""
	}
}

func runProtocolChecks(
	ctx context.Context,
	hosts []model.HostResult,
	concurrency int,
	probeCfg checks.ProbeConfig,
	emit func(string),
	verbose bool,
	progressInterval time.Duration,
	tracker *progressTracker,
) []model.Finding {
	totalChecks := 0
	for _, h := range hosts {
		for _, p := range h.OpenPorts {
			if checkLabelForPort(p.Port) != "" {
				totalChecks++
			}
		}
	}
	tracker.setPhase("running_checks", 86, 0, totalChecks, "",
		fmt.Sprintf("Running active security checks across %d discovered service(s)...", totalChecks))
	if totalChecks == 0 {
		tracker.updateProgress(98, 0, 0, "")
		return nil
	}

	tasks := make(chan checkTask, concurrency*2)
	var mu sync.Mutex
	var all []model.Finding
	var checksDone atomic.Int64
	var curTarget atomic.Value
	curTarget.Store("")

	add := func(items ...model.Finding) {
		if len(items) == 0 {
			return
		}
		mu.Lock()
		all = append(all, items...)
		mu.Unlock()
		tracker.recordFindings(items)
		if verbose && emit != nil {
			for _, f := range items {
				emit(fmt.Sprintf("  [!] [%-8s] %-11s %s:%d — %s",
					strings.ToUpper(f.Severity), f.CheckID, f.HostIP, f.Port, f.Title))
			}
		}
	}

	var tickerWg sync.WaitGroup
	stopTicker := make(chan struct{})
	tickerWg.Add(1)
	go func() {
		defer tickerWg.Done()
		ticker := time.NewTicker(progressInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stopTicker:
				return
			case <-ticker.C:
				done := checksDone.Load()
				pct := 86 + int(done*12/int64(totalChecks))
				tgt, _ := curTarget.Load().(string)
				tracker.updateProgress(pct, int(done), totalChecks, tgt)
			}
		}
	}()

	var wg sync.WaitGroup
	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for task := range tasks {
				if ctx.Err() != nil {
					return
				}
				p := task.port.Port
				label := checkLabelForPort(p)
				if label != "" {
					curTarget.Store(fmt.Sprintf("%s:%d", task.host, p))
					tracker.recordEvent(fmt.Sprintf("[check] %s:%d (%s) — %s", task.host, p, task.port.Service, label))
					if verbose && emit != nil {
						emit(fmt.Sprintf("  [check] %s:%d (%s) — %s", task.host, p, task.port.Service, label))
					}
				}
				switch p {
				case 445:
					add(checks.CheckSMB(ctx, task.host, task.hostname, p, probeCfg)...)
				case 389, 3268:
					add(checks.CheckLDAP(ctx, task.host, task.hostname, p, false, probeCfg)...)
				case 636, 3269:
					add(checks.CheckLDAP(ctx, task.host, task.hostname, p, true, probeCfg)...)
					add(checks.CheckInternalTLS(ctx, task.host, task.hostname, p, probeCfg)...)
				case 23:
					add(checks.CheckTelnet(task.host, task.hostname, p, task.port.Banner))
				case 5985:
					if f := checks.CheckWinRMHTTP(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 5900:
					if f := checks.CheckVNC(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 3389:
					if f := checks.CheckRDPNLA(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 6379:
					if f := checks.CheckRedis(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 2375:
					if f := checks.CheckDockerAPI(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 27017:
					if f := checks.CheckMongoDB(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 9200:
					if f := checks.CheckElasticsearch(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 11211:
					if f := checks.CheckMemcached(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 21:
					if f := checks.CheckFTP(ctx, task.host, task.hostname, p, probeCfg); f != nil {
						add(*f)
					}
				case 80, 8080, 9000:
					add(checks.CheckAdminPanels(ctx, task.host, task.hostname, p, false, probeCfg)...)
				case 443, 8443:
					add(checks.CheckAdminPanels(ctx, task.host, task.hostname, p, true, probeCfg)...)
					add(checks.CheckInternalTLS(ctx, task.host, task.hostname, p, probeCfg)...)
				case 5986, 2376:
					add(checks.CheckInternalTLS(ctx, task.host, task.hostname, p, probeCfg)...)
				}
				if label != "" {
					checksDone.Add(1)
				}
			}
		}()
	}

	go func() {
		defer close(tasks)
		for _, h := range hosts {
			for _, p := range h.OpenPorts {
				select {
				case <-ctx.Done():
					return
				case tasks <- checkTask{host: h.IP, hostname: h.Hostname, port: p}:
				}
			}
		}
	}()

	wg.Wait()
	close(stopTicker)
	tickerWg.Wait()
	tracker.updateProgress(98, int(checksDone.Load()), totalChecks, "")
	return all
}

func formatDurationShort(d time.Duration) string {
	if d < time.Second {
		return fmt.Sprintf("%dms", d.Milliseconds())
	}
	if d < time.Minute {
		return fmt.Sprintf("%.1fs", d.Seconds())
	}
	mins := int(d / time.Minute)
	secs := int((d % time.Minute) / time.Second)
	return fmt.Sprintf("%dm%02ds", mins, secs)
}

func lookupHostnamesConcurrent(ctx context.Context, ips []netip.Addr, concurrency int) map[netip.Addr]string {
	result := make(map[netip.Addr]string, len(ips))
	if len(ips) == 0 {
		return result
	}
	if concurrency > len(ips) {
		concurrency = len(ips)
	}
	ch := make(chan netip.Addr, len(ips))
	for _, ip := range ips {
		ch <- ip
	}
	close(ch)

	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ip := range ch {
				if ctx.Err() != nil {
					return
				}
				hn := lookupHostnameBounded(ctx, ip.String())
				if hn != "" {
					mu.Lock()
					result[ip] = hn
					mu.Unlock()
				}
			}
		}()
	}
	wg.Wait()
	return result
}

func lookupHostnameBounded(ctx context.Context, ip string) string {
	rctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	names, err := net.DefaultResolver.LookupAddr(rctx, ip)
	if err != nil || len(names) == 0 {
		return ""
	}
	name := names[0]
	if len(name) > 0 && name[len(name)-1] == '.' {
		name = name[:len(name)-1]
	}
	return checks.SanitizeText(name, 253)
}

func severityRank(sev string) int {
	switch sev {
	case model.SeverityCritical:
		return 0
	case model.SeverityHigh:
		return 1
	case model.SeverityMedium:
		return 2
	case model.SeverityLow:
		return 3
	default:
		return 4
	}
}

func dedupAndSortFindings(in []model.Finding) []model.Finding {
	seen := make(map[string]struct{}, len(in))
	out := make([]model.Finding, 0, len(in))
	for _, f := range in {
		if _, dup := seen[f.Fingerprint]; dup {
			continue
		}
		seen[f.Fingerprint] = struct{}{}
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool {
		ri, rj := severityRank(out[i].Severity), severityRank(out[j].Severity)
		if ri != rj {
			return ri < rj
		}
		if out[i].HostIP != out[j].HostIP {
			return out[i].HostIP < out[j].HostIP
		}
		if out[i].Port != out[j].Port {
			return out[i].Port < out[j].Port
		}
		return out[i].CheckID < out[j].CheckID
	})
	return out
}

func summarizeFindings(findings []model.Finding) model.FindingsSummary {
	var s model.FindingsSummary
	for _, f := range findings {
		switch f.Severity {
		case model.SeverityCritical:
			s.Critical++
		case model.SeverityHigh:
			s.High++
		case model.SeverityMedium:
			s.Medium++
		case model.SeverityLow:
			s.Low++
		default:
			s.Info++
		}
		s.Total++
	}
	return s
}

const maxFindingsPerReport = 1000

func enforcePayloadSizeBound(report *model.ScanReport) {
	origFindings := len(report.Findings)
	if len(report.Findings) > maxFindingsPerReport {
		report.Truncated = true
		report.TotalFindingsBeforeTruncation = origFindings
		report.Findings = report.Findings[:maxFindingsPerReport]
		report.FindingsSummary = summarizeFindings(report.Findings)
	}
	b, err := json.Marshal(report)
	if err != nil || len(b) <= MaxReportPayloadBytes {
		return
	}
	report.Truncated = true

	// Step 1: Strip port banners while preserving every host and finding.
	for i := range report.Hosts {
		for j := range report.Hosts[i].OpenPorts {
			report.Hosts[i].OpenPorts[j].Banner = ""
		}
	}
	if b, err = json.Marshal(report); err == nil && len(b) <= MaxReportPayloadBytes {
		return
	}

	// Step 2: Drop hosts with zero findings first so hosts with findings stay intact.
	hostsWithFindings := make(map[string]bool, len(report.Findings))
	for _, f := range report.Findings {
		hostsWithFindings[f.HostIP] = true
	}
	filteredHosts := make([]model.HostResult, 0, len(report.Hosts))
	for _, h := range report.Hosts {
		if hostsWithFindings[h.IP] {
			filteredHosts = append(filteredHosts, h)
		}
	}
	report.Hosts = filteredHosts
	if b, err = json.Marshal(report); err == nil && len(b) <= MaxReportPayloadBytes {
		return
	}

	// Step 3: Trim remaining host inventory down to empty if needed to preserve findings.
	for len(report.Hosts) > 0 {
		report.Hosts = report.Hosts[:len(report.Hosts)/2]
		if b, err = json.Marshal(report); err == nil && len(b) <= MaxReportPayloadBytes {
			return
		}
	}

	// Step 4: Trim lowest-severity findings (already sorted critical -> info) and keep summary consistent.
	for len(report.Findings) > 1 {
		report.Findings = report.Findings[:len(report.Findings)/2]
		report.TotalFindingsBeforeTruncation = origFindings
		report.FindingsSummary = summarizeFindings(report.Findings)
		if b, err = json.Marshal(report); err == nil && len(b) <= MaxReportPayloadBytes {
			return
		}
	}
	// Step 5: Compact oversized evidence on the final finding if still above bound.
	if len(report.Findings) == 1 {
		report.Findings[0].Evidence = map[string]any{"truncated": true}
		report.TotalFindingsBeforeTruncation = origFindings
		report.FindingsSummary = summarizeFindings(report.Findings)
	}
}

// newRunID generates a spec-compliant RFC 4122 UUIDv4 string.
func newRunID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40 // Version 4
	b[8] = (b[8] & 0x3f) | 0x80 // RFC 4122 variant
	return fmt.Sprintf("%s-%s-%s-%s-%s",
		hex.EncodeToString(b[0:4]),
		hex.EncodeToString(b[4:6]),
		hex.EncodeToString(b[6:8]),
		hex.EncodeToString(b[8:10]),
		hex.EncodeToString(b[10:16]),
	)
}
