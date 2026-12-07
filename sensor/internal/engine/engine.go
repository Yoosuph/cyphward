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
	"sync"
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

	if opts.ProgressFn != nil {
		opts.ProgressFn(fmt.Sprintf("Scanning %d host(s) across %d port(s) (concurrency=%d, rate=%d/s)...",
			len(targets), len(ports), cfg.MaxConcurrency, cfg.RateLimitPerSec))
	}

	// Phase 1: Safe TCP connect discovery
	discovered := discoverOpenPorts(ctx, targets, ports, cfg.MaxConcurrency, probeCfg)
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

	if opts.ProgressFn != nil {
		opts.ProgressFn(fmt.Sprintf("Discovered %d live host(s) and %d open port(s); running security checks...",
			report.HostsDiscovered, report.OpenPortsCount))
	}

	// Phase 2: Targeted non-destructive protocol checks on discovered open ports
	findings := runProtocolChecks(ctx, hosts, cfg.MaxConcurrency, probeCfg)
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
	ip   netip.Addr
	port int
}

func discoverOpenPorts(
	ctx context.Context,
	targets []netip.Addr,
	ports []int,
	concurrency int,
	probeCfg checks.ProbeConfig,
) map[netip.Addr][]model.PortResult {
	tasks := make(chan probeTask, concurrency*2)
	var mu sync.Mutex
	discovered := make(map[netip.Addr][]model.PortResult)

	var wg sync.WaitGroup
	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for task := range tasks {
				if ctx.Err() != nil {
					return
				}
				if res, open := checks.ProbeTCPPort(ctx, task.ip.String(), task.port, probeCfg); open {
					mu.Lock()
					discovered[task.ip] = append(discovered[task.ip], res)
					mu.Unlock()
				}
			}
		}()
	}

	go func() {
		defer close(tasks)
		for _, ip := range targets {
			for _, port := range ports {
				select {
				case <-ctx.Done():
					return
				case tasks <- probeTask{ip: ip, port: port}:
				}
			}
		}
	}()

	wg.Wait()
	return discovered
}

type checkTask struct {
	host     string
	hostname string
	port     model.PortResult
}

func runProtocolChecks(
	ctx context.Context,
	hosts []model.HostResult,
	concurrency int,
	probeCfg checks.ProbeConfig,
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
