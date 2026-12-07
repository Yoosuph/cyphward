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
		if opts.VerboseProgress && totalProbes >= 500 && cfg.RateLimitPerSec < 50 {
			emit("Tip: pass --rate 80 --concurrency 32 on fast LANs, or --cidr <ip> / --ports 22,80,443,445 for faster targeted scans.")
		}
	}

	// Phase 1: Safe TCP connect discovery
	discovered := discoverOpenPorts(ctx, targets, ports, cfg.MaxConcurrency, probeCfg, emit, opts.VerboseProgress, progressInterval)
	if err := ctx.Err(); err != nil {
		return model.ScanReport{}, err
	}

	// Build sorted host list + concurrent bounded reverse DNS lookups
	hostIPs := make([]netip.Addr, 0, len(discovered))
	for ip := range discovered {
		hostIPs = append(hostIPs, ip)
	}
	sort.Slice(hostIPs, func(i, j int) bool { return hostIPs[i].Compare(hostIPs[j]) < 0 })

	hostnames := lookupHostnamesConcurrent(ctx, hostIPs, cfg.MaxConcurrency)
	if err := ctx.Err(); err != nil {
		return model.ScanReport{}, err
	}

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

	// Phase 2: Targeted non-destructive protocol checks on discovered open ports
	findings := runProtocolChecks(ctx, hosts, cfg.MaxConcurrency, probeCfg, emit, opts.VerboseProgress)
	if err := ctx.Err(); err != nil {
		return model.ScanReport{}, err
	}

	findings = dedupAndSortFindings(findings)
	report.Findings = findings
	report.FindingsSummary = summarizeFindings(findings)
	report.CompletedAt = time.Now().UTC()

	enforcePayloadSizeBound(&report)
	return report, nil
}

type probeTask struct {
	hostIdx int
	ip      netip.Addr
	port    int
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
) map[netip.Addr][]model.PortResult {
	tasks := make(chan probeTask, concurrency*2)
	var mu sync.Mutex
	discovered := make(map[netip.Addr][]model.PortResult)

	totalProbes := int64(len(targets)) * int64(len(ports))
	var completed atomic.Int64
	var liveHosts atomic.Int64
	var openPorts atomic.Int64
	var lastHostIdx atomic.Int64

	var tickerWg sync.WaitGroup
	stopTicker := make(chan struct{})
	if verbose && emit != nil && totalProbes > 0 {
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
					pct := float64(done) * 100.0 / float64(totalProbes)
					emit(fmt.Sprintf("  [discover] %d/%d probes (%.1f%%) · probing %s · %d live host(s), %d open port(s)",
						done, totalProbes, pct, curHost, liveHosts.Load(), openPorts.Load()))
				}
			}
		}()
	}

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
					if verbose && emit != nil {
						if res.Banner != "" {
							emit(fmt.Sprintf("  [+] %s:%d/%s (%s) open — %s", task.ip, res.Port, res.Protocol, res.Service, res.Banner))
						} else {
							emit(fmt.Sprintf("  [+] %s:%d/%s (%s) open", task.ip, res.Port, res.Protocol, res.Service))
						}
					}
				}
				completed.Add(1)
			}
		}()
	}

	go func() {
		defer close(tasks)
		for idx, ip := range targets {
			for _, port := range ports {
				select {
				case <-ctx.Done():
					return
				case tasks <- probeTask{hostIdx: idx, ip: ip, port: port}:
				}
			}
		}
	}()

	wg.Wait()
	close(stopTicker)
	tickerWg.Wait()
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
) []model.Finding {
	tasks := make(chan checkTask, concurrency*2)
	var mu sync.Mutex
	var all []model.Finding

	add := func(items ...model.Finding) {
		if len(items) == 0 {
			return
		}
		mu.Lock()
		all = append(all, items...)
		mu.Unlock()
		if verbose && emit != nil {
			for _, f := range items {
				emit(fmt.Sprintf("  [!] [%-8s] %-11s %s:%d — %s",
					strings.ToUpper(f.Severity), f.CheckID, f.HostIP, f.Port, f.Title))
			}
		}
	}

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
				if verbose && emit != nil {
					if label := checkLabelForPort(p); label != "" {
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
