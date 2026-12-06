package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"github.com/Yoosuph/cyphward/sensor/internal/checks"
	"github.com/Yoosuph/cyphward/sensor/internal/client"
	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/daemon"
	"github.com/Yoosuph/cyphward/sensor/internal/engine"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
	"github.com/Yoosuph/cyphward/sensor/internal/service"
	"github.com/Yoosuph/cyphward/sensor/internal/version"
)

type multiFlag []string

func (m *multiFlag) String() string { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error {
	for _, part := range strings.Split(v, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			*m = append(*m, part)
		}
	}
	return nil
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	var err error
	switch os.Args[1] {
	case "enroll":
		err = cmdEnroll(os.Args[2:])
	case "scan":
		err = cmdScan(os.Args[2:])
	case "daemon":
		err = cmdDaemon(os.Args[2:])
	case "service":
		err = cmdService(os.Args[2:])
	case "version", "-v", "--version":
		err = cmdVersion(os.Args[2:])
	case "help", "-h", "--help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "Unknown command: %s\n\n", os.Args[1])
		printUsage()
		os.Exit(2)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Printf(`cyphward-sensor %s — Cyphward Internal Network & Active Directory Sensor

Usage:
  cyphward-sensor enroll  [flags]   Enroll this machine with a one-time token from Cyphward
  cyphward-sensor scan    [flags]   Run an on-demand internal network scan (CLI mode)
  cyphward-sensor daemon  [flags]   Run outbound background sensor polling Cyphward
  cyphward-sensor service [install|uninstall]  Manage Linux systemd / Windows Service
  cyphward-sensor version [--json]  Show sensor version and built-in check catalog

Safety:
  All checks in v1 are unauthenticated and non-destructive (zero account-lockout risk).
  Scope, exclusions, rate limits, and scan windows are enforced locally in sensor-config.yaml.
`, version.Version)
}

func defaultConfigPath() (string, error) {
	dir, err := config.DefaultDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, config.DefaultConfigFileName), nil
}

func readEnrollToken(flagToken, tokenFile string, tokenStdin bool) (string, error) {
	if tokenStdin {
		line, err := bufio.NewReader(io.LimitReader(os.Stdin, 4096)).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", fmt.Errorf("read token from stdin: %w", err)
		}
		tok := strings.TrimSpace(line)
		if tok == "" {
			return "", errors.New("empty token on stdin")
		}
		return tok, nil
	}
	if strings.TrimSpace(tokenFile) != "" {
		raw, err := os.ReadFile(strings.TrimSpace(tokenFile))
		if err != nil {
			return "", fmt.Errorf("read --token-file: %w", err)
		}
		tok := strings.TrimSpace(string(raw))
		if tok == "" {
			return "", errors.New("token file is empty")
		}
		return tok, nil
	}
	if envTok := strings.TrimSpace(os.Getenv("CYPHWARD_ENROLL_TOKEN")); envTok != "" {
		return envTok, nil
	}
	if tok := strings.TrimSpace(flagToken); tok != "" {
		fmt.Fprintln(os.Stderr, "Note: passing --token on the command line may be visible in shell history/process lists; prefer CYPHWARD_ENROLL_TOKEN, --token-file, or --token-stdin.")
		return tok, nil
	}
	return "", errors.New("enrollment token required via CYPHWARD_ENROLL_TOKEN, --token-stdin, --token-file, or --token")
}

func cmdEnroll(args []string) error {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	apiURL := fs.String("api", config.DefaultAPIURL, "Cyphward Core API URL (https://...)")
	tokenFlag := fs.String("token", "", "One-time enrollment token (prefer CYPHWARD_ENROLL_TOKEN / --token-stdin)")
	tokenFile := fs.String("token-file", "", "Path to a file containing the one-time enrollment token")
	tokenStdin := fs.Bool("token-stdin", false, "Read one-time enrollment token from stdin")
	name := fs.String("name", "", "Human-readable sensor name (e.g. 'Lagos HQ LAN')")
	cfgPathFlag := fs.String("config", "", "Path to write sensor-config.yaml")
	force := fs.Bool("force", false, "Overwrite existing sensor-config.yaml / sensor-credentials.json")
	var allowCIDRs, excludeCIDRs multiFlag
	fs.Var(&allowCIDRs, "allow-cidr", "Allowed private CIDR or IP (repeatable or comma-separated)")
	fs.Var(&excludeCIDRs, "exclude", "Excluded IP or CIDR never to scan (repeatable or comma-separated)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	token, err := readEnrollToken(*tokenFlag, *tokenFile, *tokenStdin)
	if err != nil {
		return err
	}

	cfgPath := strings.TrimSpace(*cfgPathFlag)
	if cfgPath == "" {
		cfgPath, err = defaultConfigPath()
		if err != nil {
			return err
		}
	}
	cfgPath, err = filepath.Abs(cfgPath)
	if err != nil {
		return fmt.Errorf("resolve config path: %w", err)
	}
	credsPath := filepath.Join(filepath.Dir(cfgPath), config.DefaultCredsFileName)

	// Guard against silently overwriting existing enrollment files without --force.
	if !*force {
		if _, err := os.Stat(cfgPath); err == nil {
			return fmt.Errorf("%s already exists (pass --force to overwrite)", cfgPath)
		}
		if _, err := os.Stat(credsPath); err == nil {
			return fmt.Errorf("%s already exists (pass --force to overwrite)", credsPath)
		}
	}

	// Validate config inputs locally BEFORE consuming the single-use enrollment token on the server.
	cfg := config.DefaultConfig()
	cfg.APIURL = strings.TrimRight(strings.TrimSpace(*apiURL), "/")
	cfg.SensorName = strings.TrimSpace(*name)
	cfg.CredentialsFile = credsPath
	cfg.AllowedCIDRs = allowCIDRs
	cfg.ExcludedCIDRs = excludeCIDRs
	if err := cfg.Normalize(); err != nil {
		return fmt.Errorf("invalid enrollment options (token not consumed): %w", err)
	}

	hostname, _ := os.Hostname()
	apiClient, err := client.New(client.Options{BaseURL: cfg.APIURL})
	if err != nil {
		return err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	resp, err := apiClient.Enroll(ctx, model.EnrollRequest{
		Token:        token,
		Name:         cfg.SensorName,
		Hostname:     hostname,
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		Version:      version.Version,
		AllowedCIDRs: allowCIDRs,
	})
	if err != nil {
		return fmt.Errorf("enrollment failed: %w", err)
	}

	if err := config.SaveCredentials(credsPath, config.Credentials{
		SensorID: resp.SensorID,
		OrgID:    resp.OrgID,
		APIURL:   cfg.APIURL,
		APIKey:   resp.APIKey,
	}); err != nil {
		return err
	}

	cfg.SensorName = resp.Name
	if err := config.Save(cfgPath, cfg); err != nil {
		return err
	}

	fmt.Printf("Enrolled sensor %q (id=%s)\n", resp.Name, resp.SensorID)
	fmt.Printf("  Config:      %s\n", cfgPath)
	fmt.Printf("  Credentials: %s (owner-only)\n", credsPath)
	if len(cfg.AllowedCIDRs) == 0 {
		fmt.Println("  Next step:   Add allowed_cidrs in sensor-config.yaml before running scans")
	} else {
		fmt.Printf("  Allowed:     %s\n", strings.Join(cfg.AllowedCIDRs, ", "))
	}
	return nil
}

func cmdScan(args []string) error {
	fs := flag.NewFlagSet("scan", flag.ContinueOnError)
	cfgPathFlag := fs.String("config", "", "Path to sensor-config.yaml")
	outPath := fs.String("out", "", "Optional path to write full JSON scan report locally")
	localOnly := fs.Bool("local-only", false, "Run locally without uploading results to Cyphward")
	ignoreWindow := fs.Bool("ignore-window", false, "Override configured scan_windows for this one-shot run")
	rateLimit := fs.Int("rate", 0, "Override max probes per second (1..100)")
	concurrency := fs.Int("concurrency", 0, "Override max concurrent workers (1..64)")
	var cidrs, excludes multiFlag
	fs.Var(&cidrs, "cidr", "Target private IP or CIDR (repeatable or comma-separated)")
	fs.Var(&excludes, "exclude", "Excluded IP or CIDR (repeatable or comma-separated)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfgPath := strings.TrimSpace(*cfgPathFlag)
	explicitConfig := cfgPath != ""
	if !explicitConfig {
		if def, err := defaultConfigPath(); err == nil {
			cfgPath = def
		}
	}

	var cfg config.Config
	var loadedFromDisk bool
	if cfgPath != "" {
		loaded, err := config.Load(cfgPath)
		if err == nil {
			cfg = loaded
			loadedFromDisk = true
		} else if explicitConfig || !errors.Is(err, os.ErrNotExist) {
			// Fail closed on YAML syntax errors, permission issues, or invalid local policy!
			return fmt.Errorf("failed to load local sensor policy (%s): %w", cfgPath, err)
		} else {
			cfg = config.DefaultConfig()
		}
	} else {
		cfg = config.DefaultConfig()
	}

	if *rateLimit > 0 {
		cfg.RateLimitPerSec = *rateLimit
	}
	if *concurrency > 0 {
		cfg.MaxConcurrency = *concurrency
	}
	if len(excludes) > 0 {
		cfg.ExcludedCIDRs = append(cfg.ExcludedCIDRs, excludes...)
	}
	// Only promote --cidr into AllowedCIDRs when running standalone --local-only without a config file.
	if *localOnly && !loadedFromDisk && len(cfg.AllowedCIDRs) == 0 && len(cidrs) > 0 {
		cfg.AllowedCIDRs = append([]string{}, cidrs...)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	report, err := engine.Run(ctx, engine.RunOptions{
		TriggerMode:    "cli_oneshot",
		RequestedCIDRs: cidrs,
		Config:         cfg,
		IgnoreWindow:   *ignoreWindow,
		ProgressFn: func(msg string) {
			fmt.Println(msg)
		},
	})
	if err != nil {
		return err
	}

	printScanSummary(report)

	if strings.TrimSpace(*outPath) != "" {
		data, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			return err
		}
		if err := config.WriteFileRestricted(strings.TrimSpace(*outPath), append(data, '\n')); err != nil {
			return fmt.Errorf("write report %s: %w", *outPath, err)
		}
		fmt.Printf("\nSaved local JSON report: %s\n", *outPath)
	}

	if !*localOnly {
		credsPath := cfg.CredentialsFile
		if credsPath == "" && cfgPath != "" {
			credsPath = filepath.Join(filepath.Dir(cfgPath), config.DefaultCredsFileName)
		}
		creds, err := config.LoadCredentials(credsPath)
		if err != nil {
			return fmt.Errorf("scan finished locally, but upload skipped (run 'cyphward-sensor enroll' first or use --local-only): %w", err)
		}
		apiURL := cfg.APIURL
		if !loadedFromDisk && strings.TrimSpace(creds.APIURL) != "" {
			apiURL = creds.APIURL
		}
		apiClient, err := client.New(client.Options{BaseURL: apiURL, APIKey: creds.APIKey})
		if err != nil {
			return err
		}
		runID, err := apiClient.IngestRun(ctx, report)
		if err != nil {
			return fmt.Errorf("failed to upload report to Cyphward: %w", err)
		}
		fmt.Printf("\nUploaded report to Cyphward dashboard (run_id=%s)\n", runID)
	}
	return nil
}

func cmdDaemon(args []string) error {
	fs := flag.NewFlagSet("daemon", flag.ContinueOnError)
	cfgPathFlag := fs.String("config", "", "Path to sensor-config.yaml")
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfgPath := strings.TrimSpace(*cfgPathFlag)
	if cfgPath == "" {
		var err error
		cfgPath, err = defaultConfigPath()
		if err != nil {
			return err
		}
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return err
	}
	creds, err := config.LoadCredentials(cfg.CredentialsFile)
	if err != nil {
		return err
	}
	apiURL := cfg.APIURL
	if strings.TrimSpace(apiURL) == "" {
		apiURL = creds.APIURL
	}
	apiClient, err := client.New(client.Options{BaseURL: apiURL, APIKey: creds.APIKey})
	if err != nil {
		return err
	}

	runner := &daemon.Runner{
		Config: cfg,
		Client: apiClient,
	}

	if handled, err := service.MaybeRunAsService(runner.Run); handled || err != nil {
		return err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	return runner.Run(ctx)
}

func cmdService(args []string) error {
	if len(args) < 1 {
		return errors.New("usage: cyphward-sensor service [install|uninstall] [--config path] [--user username]")
	}
	sub := args[0]
	fs := flag.NewFlagSet("service", flag.ContinueOnError)
	cfgPathFlag := fs.String("config", "", "Path to sensor-config.yaml")
	svcUser := fs.String("user", "", "Unprivileged Linux service user (default: cyphward-sensor)")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	switch sub {
	case "install":
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		cfgPath := strings.TrimSpace(*cfgPathFlag)
		if cfgPath == "" {
			cfgPath, err = defaultConfigPath()
			if err != nil {
				return err
			}
		}
		cfg, err := config.Load(cfgPath)
		if err != nil {
			return fmt.Errorf("valid config required before installing service: %w", err)
		}
		if _, err := config.LoadCredentials(cfg.CredentialsFile); err != nil {
			return fmt.Errorf("valid enrolled credentials required before installing service (run 'cyphward-sensor enroll' first): %w", err)
		}
		return service.Install(exe, cfgPath, cfg.CredentialsFile, strings.TrimSpace(*svcUser))
	case "uninstall":
		return service.Uninstall()
	default:
		return fmt.Errorf("unknown service action %q (expected install or uninstall)", sub)
	}
}

func cmdVersion(args []string) error {
	fs := flag.NewFlagSet("version", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Output version and check catalog as JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *asJSON {
		payload := map[string]any{
			"version":    version.Version,
			"commit":     version.Commit,
			"build_date": version.BuildDate,
			"os":         runtime.GOOS,
			"arch":       runtime.GOARCH,
			"checks":     checks.Catalog,
		}
		data, err := json.MarshalIndent(payload, "", "  ")
		if err != nil {
			return err
		}
		fmt.Println(string(data))
		return nil
	}
	fmt.Printf("cyphward-sensor %s (commit=%s built=%s %s/%s)\n",
		version.Version, version.Commit, version.BuildDate, runtime.GOOS, runtime.GOARCH)
	fmt.Printf("Built-in safe checks (%d):\n", len(checks.Catalog))
	for _, c := range checks.Catalog {
		fmt.Printf("  %-11s  [%-8s]  %s\n", c.ID, c.Severity, c.Name)
	}
	return nil
}

func printScanSummary(report model.ScanReport) {
	fmt.Printf("\n=== Scan Summary (run=%s) ===\n", report.ClientRunID)
	fmt.Printf("Effective CIDRs:  %s\n", strings.Join(report.EffectiveCIDRs, ", "))
	fmt.Printf("Hosts discovered: %d / %d targeted (%d open port(s))\n",
		report.HostsDiscovered, report.HostsTargeted, report.OpenPortsCount)
	s := report.FindingsSummary
	fmt.Printf("Findings:         %d total (critical=%d, high=%d, medium=%d, low=%d)\n",
		s.Total, s.Critical, s.High, s.Medium, s.Low)
	if len(report.Findings) > 0 {
		fmt.Println("\nFindings:")
		for _, f := range report.Findings {
			fmt.Printf("  [%-8s] %-11s %s:%d — %s\n", strings.ToUpper(f.Severity), f.CheckID, f.HostIP, f.Port, f.Title)
		}
	}
}
