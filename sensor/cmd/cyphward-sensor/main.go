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
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/checks"
	"github.com/Yoosuph/cyphward/sensor/internal/client"
	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/daemon"
	"github.com/Yoosuph/cyphward/sensor/internal/engine"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
	"github.com/Yoosuph/cyphward/sensor/internal/scope"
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

type portListFlag []int

func (p *portListFlag) String() string {
	parts := make([]string, 0, len(*p))
	for _, port := range *p {
		parts = append(parts, strconv.Itoa(port))
	}
	return strings.Join(parts, ",")
}

func (p *portListFlag) Set(v string) error {
	added := 0
	for _, raw := range strings.Split(v, ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		num, err := strconv.Atoi(raw)
		if err != nil || num < 1 || num > 65535 {
			return fmt.Errorf("invalid --ports value %q (expected TCP port 1..65535)", raw)
		}
		*p = append(*p, num)
		added++
	}
	if added == 0 {
		return errors.New("--ports requires at least one valid TCP port (1..65535)")
	}
	return nil
}

func safeHostname() string {
	h, _ := os.Hostname()
	h = strings.TrimSpace(h)
	if h == "" {
		return "unknown"
	}
	return h
}

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	var err error
	switch os.Args[1] {
	case "setup":
		err = cmdSetup(os.Args[2:])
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
  cyphward-sensor setup   [flags]   Zero-touch auto-detect LAN, enroll, and start OS service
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

type enrollOptions struct {
	APIURL     string
	Token      string
	Name       string
	ConfigPath string
	Force      bool
	// BackupExisting renames existing config/credentials to *.bak-<timestamp> (after a successful
	// enrollment, just before the new files are written) instead of overwriting them.
	BackupExisting bool
	AutoCIDR       bool
	AllowedCIDRs   []string
	ExcludeCIDRs   []string
}

type enrollResult struct {
	Response   model.EnrollResponse
	ConfigPath string
	CredsPath  string
	Config     config.Config
}

// step prints one progress line for setup/enroll so users can follow what the sensor is doing.
func step(format string, args ...any) {
	fmt.Printf("[cyphward] "+format+"\n", args...)
}

// existingEnrollment describes a sensor already set up on this machine, if any.
type existingEnrollment struct {
	ConfigPath  string
	CredsPath   string
	Name        string
	Credentials config.Credentials
}

func findExistingEnrollment(cfgPath string) (*existingEnrollment, error) {
	if strings.TrimSpace(cfgPath) == "" {
		var err error
		if cfgPath, err = defaultConfigPath(); err != nil {
			return nil, err
		}
	}
	cfgPath, err := filepath.Abs(cfgPath)
	if err != nil {
		return nil, err
	}
	credsPath := filepath.Join(filepath.Dir(cfgPath), config.DefaultCredsFileName)
	_, cfgErr := os.Stat(cfgPath)
	_, credsErr := os.Stat(credsPath)
	if cfgErr != nil && credsErr != nil {
		return nil, nil
	}
	found := &existingEnrollment{ConfigPath: cfgPath, CredsPath: credsPath}
	if cfg, err := config.Load(cfgPath); err == nil {
		found.Name = cfg.SensorName
	}
	if creds, err := config.LoadCredentials(credsPath); err == nil {
		found.Credentials = creds
	}
	return found, nil
}

func (e *existingEnrollment) label() string {
	name := e.Name
	if name == "" {
		name = "unnamed sensor"
	}
	if e.Credentials.SensorID != "" {
		return fmt.Sprintf("%q (id %s)", name, e.Credentials.SensorID)
	}
	return fmt.Sprintf("%q", name)
}

// renameFn, saveCredentialsFn and saveConfigFn are overridable in tests.
var (
	renameFn          = os.Rename
	saveCredentialsFn = config.SaveCredentials
	saveConfigFn      = config.Save
)

// newEnrollClient is overridable in tests.
var newEnrollClient = func(api string) (*client.Client, error) {
	return client.New(client.Options{BaseURL: api})
}

// newRetireClient is overridable in tests.
var newRetireClient = func(api, apiKey string) (*client.Client, error) {
	return client.New(client.Options{BaseURL: api, APIKey: apiKey})
}

// retireReplacedSensor revokes the previous enrollment's key on the server so the replaced sensor
// does not linger in the dashboard. Failures are reported, never fatal: the new sensor is set up.
func retireReplacedSensor(prev *existingEnrollment, newSensorID, fallbackAPI string) {
	if prev == nil || prev.Credentials.SensorID == newSensorID {
		return
	}
	if prev.Credentials.APIKey == "" || prev.Credentials.SensorID == "" {
		step("The previous sensor's credentials could not be read, so it was not retired automatically.")
		step("Revoke %s yourself in the dashboard: Internal Security > Sensors & setup.", prev.label())
		return
	}
	api := strings.TrimSpace(prev.Credentials.APIURL)
	if api == "" {
		api = fallbackAPI
	}
	step("Retiring the previous sensor %s...", prev.label())
	c, err := newRetireClient(api, prev.Credentials.APIKey)
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_, err = c.RetireSensor(ctx)
	}
	switch {
	case err == nil:
		step("Previous sensor retired; it no longer appears as active in your dashboard.")
	case errors.Is(err, client.ErrRevoked):
		step("Previous sensor was already revoked; nothing to retire.")
	default:
		step("Could not retire the previous sensor automatically (%v).", err)
		step("Revoke %s yourself in the dashboard: Internal Security > Sensors & setup.", prev.label())
	}
}

func performEnroll(opts enrollOptions) (enrollResult, error) {
	cfgPath := strings.TrimSpace(opts.ConfigPath)
	if cfgPath == "" {
		var err error
		cfgPath, err = defaultConfigPath()
		if err != nil {
			return enrollResult{}, err
		}
	}
	cfgPath, err := filepath.Abs(cfgPath)
	if err != nil {
		return enrollResult{}, fmt.Errorf("resolve config path: %w", err)
	}
	credsPath := filepath.Join(filepath.Dir(cfgPath), config.DefaultCredsFileName)

	// Guard against silently overwriting existing enrollment files without --force.
	if !opts.Force {
		if _, err := os.Stat(cfgPath); err == nil {
			return enrollResult{}, fmt.Errorf("%s already exists (pass --force to overwrite)", cfgPath)
		}
		if _, err := os.Stat(credsPath); err == nil {
			return enrollResult{}, fmt.Errorf("%s already exists (pass --force to overwrite)", credsPath)
		}
	}

	allowCIDRs := append([]string{}, opts.AllowedCIDRs...)
	if opts.AutoCIDR && len(allowCIDRs) == 0 {
		detected, err := scope.AutoDetectLocalCIDRs()
		if err != nil {
			return enrollResult{}, fmt.Errorf("auto-detect local private subnet (token not consumed): %w", err)
		}
		allowCIDRs = detected
		step("Detected local network: %s", strings.Join(allowCIDRs, ", "))
	}

	// Validate config inputs & local private target policy BEFORE consuming the single-use enrollment token.
	cfg := config.DefaultConfig()
	cfg.APIURL = strings.TrimRight(strings.TrimSpace(opts.APIURL), "/")
	cfg.SensorName = strings.TrimSpace(opts.Name)
	cfg.CredentialsFile = credsPath
	cfg.AllowedCIDRs = allowCIDRs
	cfg.ExcludedCIDRs = append([]string{}, opts.ExcludeCIDRs...)
	if err := cfg.Normalize(); err != nil {
		return enrollResult{}, fmt.Errorf("invalid enrollment options (token not consumed): %w", err)
	}
	if len(cfg.AllowedCIDRs) > 0 {
		if _, _, err := scope.ResolveTargets(nil, scope.Policy{
			AllowedCIDRs:       cfg.AllowedCIDRs,
			ExcludedCIDRs:      cfg.ExcludedCIDRs,
			AllowPublicTargets: cfg.AllowPublicTargets,
		}); err != nil {
			return enrollResult{}, fmt.Errorf("invalid target scope (token not consumed): %w", err)
		}
	}

	hostname := safeHostname()
	step("Enrolling %q (%s/%s, sensor %s) with %s...", hostname, runtime.GOOS, runtime.GOARCH, version.Version, cfg.APIURL)
	apiClient, err := newEnrollClient(cfg.APIURL)
	if err != nil {
		return enrollResult{}, err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	resp, err := apiClient.Enroll(ctx, model.EnrollRequest{
		Token:        opts.Token,
		Name:         cfg.SensorName,
		Hostname:     hostname,
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		Version:      version.Version,
		AllowedCIDRs: allowCIDRs,
	})
	if err != nil {
		return enrollResult{}, fmt.Errorf("enrollment failed: %w", err)
	}
	step("Enrolled as sensor %q (id %s)", resp.Name, resp.SensorID)

	// From here on the server has a new sensor, so any local failure restores the previous files
	// and tells the user which new sensor to revoke.
	var backups [][2]string // {original, backup}
	existedBefore := map[string]bool{}
	for _, p := range []string{cfgPath, credsPath} {
		if _, err := os.Lstat(p); err == nil {
			existedBefore[p] = true
		}
	}
	fail := func(err error) (enrollResult, error) {
		// Only remove files this run created or moved aside; never delete a file we cannot restore.
		backedUp := map[string]bool{}
		for _, b := range backups {
			backedUp[b[0]] = true
		}
		for _, p := range []string{cfgPath, credsPath} {
			if !existedBefore[p] || backedUp[p] {
				_ = os.Remove(p)
			}
		}
		var stranded []string // backups that could not be moved back
		for i := len(backups) - 1; i >= 0; i-- {
			if rerr := renameFn(backups[i][1], backups[i][0]); rerr == nil {
				step("Restored previous %s", filepath.Base(backups[i][0]))
			} else {
				step("Could not restore previous %s (%v); it is still backed up at %s", filepath.Base(backups[i][0]), rerr, backups[i][1])
				stranded = append(stranded, backups[i][1]+" -> "+backups[i][0])
			}
		}
		msg := fmt.Sprintf("\nThe new sensor %q (id %s) was enrolled but could not be saved on this machine; "+
			"revoke it in the dashboard (Internal Security > Sensors & setup) and run setup again with a new token", resp.Name, resp.SensorID)
		if len(stranded) > 0 {
			msg += "\nThe previous sensor's files could not be put back. Move them back by hand:\n  " + strings.Join(stranded, "\n  ") +
				"\nor revoke the previous sensor by hand in the dashboard (Internal Security > Sensors & setup): setup will not find it to retire it"
		}
		return enrollResult{}, fmt.Errorf("%w%s", err, msg)
	}

	if opts.BackupExisting {
		suffix := ".bak-" + time.Now().UTC().Format("20060102-150405")
		for _, p := range []string{cfgPath, credsPath} {
			if _, err := os.Lstat(p); err == nil {
				if err := renameFn(p, p+suffix); err != nil {
					return fail(fmt.Errorf("back up %s: %w", p, err))
				}
				backups = append(backups, [2]string{p, p + suffix})
				step("Backed up previous %s to %s", filepath.Base(p), p+suffix)
			}
		}
	}

	step("Saving configuration to %s", filepath.Dir(cfgPath))
	if err := saveCredentialsFn(credsPath, config.Credentials{
		SensorID: resp.SensorID,
		OrgID:    resp.OrgID,
		APIURL:   cfg.APIURL,
		APIKey:   resp.APIKey,
	}); err != nil {
		return fail(err)
	}

	cfg.SensorName = resp.Name
	if err := saveConfigFn(cfgPath, cfg); err != nil {
		return fail(err)
	}

	return enrollResult{
		Response:   resp,
		ConfigPath: cfgPath,
		CredsPath:  credsPath,
		Config:     cfg,
	}, nil
}

func cmdSetup(args []string) error {
	fs := flag.NewFlagSet("setup", flag.ContinueOnError)
	apiURL := fs.String("api", config.DefaultAPIURL, "Cyphward Core API URL (https://...)")
	tokenFlag := fs.String("token", "", "One-time enrollment token (prefer CYPHWARD_ENROLL_TOKEN / --token-stdin)")
	tokenFile := fs.String("token-file", "", "Path to a file containing the one-time enrollment token")
	tokenStdin := fs.Bool("token-stdin", false, "Read one-time enrollment token from stdin")
	name := fs.String("name", "", "Optional sensor name override")
	cfgPathFlag := fs.String("config", "", "Optional path to write sensor-config.yaml")
	svcUser := fs.String("user", "", "Unprivileged Linux service user (default: cyphward-sensor)")
	force := fs.Bool("force", false, "Same as --replace (kept for compatibility)")
	replace := fs.Bool("replace", false, "Replace an existing sensor on this machine: back up its files, enroll with the new token, and retire the old sensor")
	noService := fs.Bool("no-service", false, "Enroll and auto-detect LAN CIDR without installing an OS service")
	var allowCIDRs, excludeCIDRs multiFlag
	fs.Var(&allowCIDRs, "allow-cidr", "Optional explicit private CIDR or IP (omit to auto-detect local LAN subnet)")
	fs.Var(&excludeCIDRs, "exclude", "Excluded IP or CIDR never to scan (repeatable or comma-separated)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	token, err := readEnrollToken(*tokenFlag, *tokenFile, *tokenStdin)
	if err != nil {
		return err
	}

	step("Cyphward sensor %s setup (%s/%s)", version.Version, runtime.GOOS, runtime.GOARCH)
	installService := !*noService && service.CanInstallSystemService()
	cfgPath := strings.TrimSpace(*cfgPathFlag)
	if installService && cfgPath == "" {
		cfgPath = service.DefaultSystemConfigPath()
	}

	step("Checking for an existing sensor on this machine...")
	prev, err := findExistingEnrollment(cfgPath)
	if err != nil {
		return fmt.Errorf("check existing setup (token not consumed): %w", err)
	}
	overwrite := *force || *replace
	switch {
	case prev == nil:
		step("None found; setting up a new sensor.")
	case overwrite:
		step("Found sensor %s at %s; it will be replaced.", prev.label(), prev.ConfigPath)
	default:
		restart := "cyphward-sensor daemon"
		if runtime.GOOS == "linux" {
			restart = "sudo systemctl restart cyphward-sensor"
		} else if runtime.GOOS == "windows" {
			restart = "Restart-Service CyphwardNetworkSensor"
		}
		return fmt.Errorf("this machine is already set up as sensor %s (%s).\n"+
			"  - To keep that sensor and run this version: %s\n"+
			"  - To replace it with this new enrollment token: re-run the setup command with --replace\n"+
			"The enrollment token was not used", prev.label(), prev.ConfigPath, restart)
	}

	var serviceExe string
	if installService {
		step("Checking the background service can be installed...")
		exe, err := os.Executable()
		if err != nil {
			return fmt.Errorf("locate sensor executable before enrollment (token not consumed): %w", err)
		}
		if err := service.PreflightInstall(exe, strings.TrimSpace(*svcUser), overwrite); err != nil {
			return fmt.Errorf("service preflight failed (token not consumed): %w", err)
		}
		serviceExe = exe
	}
	if len(allowCIDRs) == 0 {
		step("Detecting your local network...")
	}

	res, err := performEnroll(enrollOptions{
		APIURL:         *apiURL,
		Token:          token,
		Name:           *name,
		ConfigPath:     cfgPath,
		Force:          overwrite,
		BackupExisting: prev != nil,
		AutoCIDR:       len(allowCIDRs) == 0,
		AllowedCIDRs:   allowCIDRs,
		ExcludeCIDRs:   excludeCIDRs,
	})
	if err != nil {
		return err
	}

	fmt.Printf("\nEnrolled sensor %q (id=%s)\n", res.Response.Name, res.Response.SensorID)
	fmt.Printf("  Config:      %s\n", res.ConfigPath)
	fmt.Printf("  Credentials: %s (owner-only)\n", res.CredsPath)
	fmt.Printf("  Allowed:     %s\n\n", strings.Join(res.Config.AllowedCIDRs, ", "))

	if installService {
		if overwrite && runtime.GOOS == "windows" {
			step("Removing the previous Windows service...")
			_ = service.Uninstall()
		}
		step("Installing and starting the background service...")
		if err := service.Install(serviceExe, res.ConfigPath, res.CredsPath, strings.TrimSpace(*svcUser)); err != nil {
			exe := serviceExe
			if abs, aerr := filepath.Abs(exe); aerr == nil {
				exe = abs
			}
			return serviceInstallFailedError(err, prev, res, exe, strings.TrimSpace(*svcUser), runtime.GOOS)
		}
		step("Background service is running.")
		retireReplacedSensor(prev, res.Response.SensorID, res.Config.APIURL)
		fmt.Println("\nAll set! Your sensor is running as a background service and Online in your Cyphward dashboard.")
		fmt.Println("You can now click 'Run Scan' directly from https://app.cyphward.com/internal-security")
		return nil
	}
	retireReplacedSensor(prev, res.Response.SensorID, res.Config.APIURL)

	fmt.Println("\nSensor enrolled and configured!")
	if !*noService {
		fmt.Println("  To keep this sensor Online for dashboard-triggered scans, run:")
		fmt.Println("    cyphward-sensor daemon")
		if runtime.GOOS == "linux" {
			fmt.Println("  (Tip: run with 'sudo' on a systemd Linux host to install as a 24/7 background service.)")
		} else if runtime.GOOS == "windows" {
			fmt.Println("  (Tip: run in an elevated Administrator PowerShell to install as a 24/7 Windows Service.)")
		}
	}
	fmt.Println("  Or run an immediate one-shot scan: cyphward-sensor scan")
	return nil
}

// serviceInstallFailedError explains a background-service install failure after a successful enrollment:
// the new sensor is saved, so the fix is to install the service again, never to re-run setup. exe is the
// absolute path of this sensor binary, so the suggested command works whatever is on PATH.
func serviceInstallFailedError(err error, prev *existingEnrollment, res enrollResult, exe, svcUser, goos string) error {
	exeArg := shellQuote(goos, exe)
	if goos == "windows" && exeArg != exe {
		exeArg = "& " + exeArg // PowerShell runs a quoted path only through the call operator
	}
	retry := exeArg + " service install --config " + shellQuote(goos, res.ConfigPath)
	if svcUser != "" {
		retry += " --user " + shellQuote(goos, svcUser)
	}
	switch goos {
	case "windows":
		retry = "from an elevated (Administrator) PowerShell: " + retry
	case "linux":
		retry = "sudo " + retry
	}
	next := "Fix the cause above, then install the service for this sensor: " + retry
	if prev != nil {
		next += fmt.Sprintf("\nThe previous sensor %s was not retired; its files are backed up next to %s (*.bak-*). "+
			"Once the new sensor shows Online, revoke the previous one in the dashboard (Internal Security > Sensors & setup).", prev.label(), res.ConfigPath)
	}
	next += "\nDo not re-run setup --replace for this: it would enroll another sensor and retire the one just enrolled."
	return fmt.Errorf("sensor %q (id %s) enrolled, but background service install failed: %w\n%s",
		res.Response.Name, res.Response.SensorID, err, next)
}

// shellQuote quotes s for the user's shell when it holds characters the shell would split or expand:
// double quotes for PowerShell on Windows, single quotes for POSIX shells elsewhere.
func shellQuote(goos, s string) string {
	if s != "" && !strings.ContainsAny(s, " \t'\"$`&;|<>()*?[]{}!#~") {
		return s
	}
	if goos == "windows" {
		return `"` + strings.NewReplacer("`", "``", `"`, "`\"", "$", "`$").Replace(s) + `"`
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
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
	autoCIDR := fs.Bool("auto-cidr", false, "Auto-detect local private RFC1918 LAN subnet when --allow-cidr is omitted")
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

	res, err := performEnroll(enrollOptions{
		APIURL:       *apiURL,
		Token:        token,
		Name:         *name,
		ConfigPath:   *cfgPathFlag,
		Force:        *force,
		AutoCIDR:     *autoCIDR,
		AllowedCIDRs: allowCIDRs,
		ExcludeCIDRs: excludeCIDRs,
	})
	if err != nil {
		return err
	}

	fmt.Printf("Enrolled sensor %q (id=%s)\n", res.Response.Name, res.Response.SensorID)
	fmt.Printf("  Config:      %s\n", res.ConfigPath)
	fmt.Printf("  Credentials: %s (owner-only)\n", res.CredsPath)
	if len(res.Config.AllowedCIDRs) == 0 {
		fmt.Println("  Next step:   Add allowed_cidrs in sensor-config.yaml before running scans")
	} else {
		fmt.Printf("  Allowed:     %s\n", strings.Join(res.Config.AllowedCIDRs, ", "))
		fmt.Println("  Next steps:")
		fmt.Println("    - One-shot CLI scan:  cyphward-sensor scan")
		fmt.Println("    - Stay Online 24/7:   cyphward-sensor daemon   (or install as OS service)")
	}
	return nil
}

func startScanHeartbeat(
	ctx context.Context,
	apiClient *client.Client,
	cfg config.Config,
	quiet bool,
	onRevoked func(error),
) (func(), error) {
	hbInterval := time.Duration(cfg.HeartbeatSeconds) * time.Second
	if hbInterval < 15*time.Second {
		hbInterval = 60 * time.Second
	}
	return startScanHeartbeatWithInterval(ctx, apiClient, cfg, quiet, hbInterval, onRevoked)
}

func startScanHeartbeatWithInterval(
	ctx context.Context,
	apiClient *client.Client,
	cfg config.Config,
	quiet bool,
	hbInterval time.Duration,
	onRevoked func(error),
) (func(), error) {
	hbReq := model.HeartbeatRequest{
		Hostname:     safeHostname(),
		OS:           runtime.GOOS,
		Arch:         runtime.GOARCH,
		Version:      version.Version,
		AllowedCIDRs: cfg.AllowedCIDRs,
		Mode:         "cli_oneshot",
		// ActiveRunID intentionally nil and Mode="cli_oneshot" so a CLI scan never disturbs or renews daemon leases.
	}
	hbInitCtx, hbInitCancel := context.WithTimeout(ctx, 10*time.Second)
	hbResp, hbErr := apiClient.Heartbeat(hbInitCtx, hbReq)
	hbInitCancel()
	warnedPaused := false
	if hbErr != nil {
		if errors.Is(hbErr, client.ErrRevoked) {
			return nil, fmt.Errorf("sensor credentials were revoked in Cyphward dashboard (re-enroll or use --local-only): %w", hbErr)
		}
		if !quiet {
			fmt.Fprintf(os.Stderr, "Note: initial heartbeat failed (%v); continuing scan...\n", hbErr)
		}
	} else if hbResp.Status == "paused" && !quiet {
		warnedPaused = true
		fmt.Fprintln(os.Stderr, "Warning: sensor is paused in Cyphward dashboard — upload will be rejected until resumed (or pass --local-only / --out).")
	}

	hbCtx, hbCancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(hbInterval)
		defer ticker.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				reqCtx, reqCancel := context.WithTimeout(hbCtx, 10*time.Second)
				resp, err := apiClient.Heartbeat(reqCtx, hbReq)
				reqCancel()
				if errors.Is(err, client.ErrRevoked) {
					if onRevoked != nil {
						onRevoked(fmt.Errorf("sensor credentials were revoked in Cyphward dashboard during scan: %w", err))
					}
					return
				}
				if err == nil && resp.Status == "paused" && !quiet && !warnedPaused {
					warnedPaused = true
					fmt.Fprintln(os.Stderr, "Warning: sensor was paused in Cyphward dashboard — upload will be rejected until resumed.")
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			hbCancel()
			wg.Wait()
		})
	}, nil
}

func cmdScan(args []string) error {
	fs := flag.NewFlagSet("scan", flag.ContinueOnError)
	cfgPathFlag := fs.String("config", "", "Path to sensor-config.yaml")
	outPath := fs.String("out", "", "Optional path to write full JSON scan report locally")
	localOnly := fs.Bool("local-only", false, "Run locally without uploading results to Cyphward")
	ignoreWindow := fs.Bool("ignore-window", false, "Override configured scan_windows for this one-shot run")
	noDiscovery := fs.Bool("no-discovery", false, "Skip fast 2-stage LAN host discovery and probe every target/port directly")
	quiet := fs.Bool("quiet", false, "Suppress live per-host/port progress lines (print summary only)")
	rateLimit := fs.Int("rate", 0, "Override max probes per second (1..100)")
	concurrency := fs.Int("concurrency", 0, "Override max concurrent workers (1..64)")
	var cidrs, excludes multiFlag
	var portFlags portListFlag
	fs.Var(&cidrs, "cidr", "Target private IP or CIDR (repeatable or comma-separated)")
	fs.Var(&excludes, "exclude", "Excluded IP or CIDR (repeatable or comma-separated)")
	fs.Var(&portFlags, "ports", "Target TCP ports (repeatable or comma-separated, e.g. 22,80,443,445)")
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
	if *noDiscovery {
		cfg.SkipHostDiscovery = true
	}
	if len(excludes) > 0 {
		cfg.ExcludedCIDRs = append(cfg.ExcludedCIDRs, excludes...)
	}
	// Only promote --cidr into AllowedCIDRs when running standalone --local-only without a config file.
	if *localOnly && !loadedFromDisk && len(cfg.AllowedCIDRs) == 0 && len(cidrs) > 0 {
		cfg.AllowedCIDRs = append([]string{}, cidrs...)
	}
	if err := cfg.Normalize(); err != nil {
		return err
	}

	parentCtx, parentCancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer parentCancel()
	scanCtx, scanCancel := context.WithCancel(parentCtx)
	defer scanCancel()

	// Prepare credentials upfront, but start heartbeats strictly inside engine.Run's OnStart hook
	// (after scan_windows, target CIDRs, and ports pass validation) so refused runs never ping the API.
	var apiClient *client.Client
	var credsLoadErr error
	if !*localOnly && len(cfg.AllowedCIDRs) > 0 {
		credsPath := cfg.CredentialsFile
		if credsPath == "" && cfgPath != "" {
			credsPath = filepath.Join(filepath.Dir(cfgPath), config.DefaultCredsFileName)
		}
		creds, err := config.LoadCredentials(credsPath)
		if err != nil {
			credsLoadErr = err
			if !*quiet {
				fmt.Fprintf(os.Stderr, "Note: sensor credentials not loaded (%v); scan will run locally.\n", err)
			}
		} else {
			apiURL := cfg.APIURL
			if !loadedFromDisk && strings.TrimSpace(creds.APIURL) != "" {
				apiURL = creds.APIURL
			}
			c, err := client.New(client.Options{BaseURL: apiURL, APIKey: creds.APIKey})
			if err != nil {
				return err
			}
			apiClient = c
		}
	}

	var hbMu sync.Mutex
	stopHeartbeat := func() {}
	var revokedErr error
	defer func() {
		hbMu.Lock()
		stop := stopHeartbeat
		hbMu.Unlock()
		stop()
	}()

	var progressFn func(string)
	if !*quiet {
		progressFn = func(msg string) {
			fmt.Println(msg)
		}
	}

	var onStart func(context.Context) error
	if apiClient != nil {
		onStart = func(runCtx context.Context) error {
			stop, err := startScanHeartbeat(runCtx, apiClient, cfg, *quiet, func(revErr error) {
				hbMu.Lock()
				if revokedErr == nil {
					revokedErr = revErr
				}
				hbMu.Unlock()
				scanCancel()
			})
			if err != nil {
				return err
			}
			hbMu.Lock()
			stopHeartbeat = stop
			hbMu.Unlock()
			return nil
		}
	}

	report, err := engine.Run(scanCtx, engine.RunOptions{
		TriggerMode:     "cli_oneshot",
		RequestedCIDRs:  cidrs,
		Ports:           []int(portFlags),
		Config:          cfg,
		IgnoreWindow:    *ignoreWindow,
		VerboseProgress: !*quiet,
		ProgressFn:      progressFn,
		OnStart:         onStart,
	})
	hbMu.Lock()
	stop := stopHeartbeat
	stopHeartbeat = func() {}
	revErr := revokedErr
	hbMu.Unlock()
	stop()

	if revErr != nil {
		return revErr
	}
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
		if apiClient == nil {
			return fmt.Errorf("scan finished locally, but upload skipped (run 'cyphward-sensor enroll' first or use --local-only): %w", credsLoadErr)
		}
		runID, err := apiClient.IngestRun(parentCtx, report)
		if err != nil {
			return fmt.Errorf("failed to upload report to Cyphward: %w", err)
		}
		fmt.Printf("\nUploaded report to Cyphward dashboard (run_id=%s)\n", runID)
		if !*quiet {
			fmt.Println("Tip: One-shot 'scan' disconnects after finishing. Run 'cyphward-sensor daemon' (or 'service install') to keep this sensor Online for dashboard-triggered scans.")
		}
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
	if len(report.Hosts) > 0 {
		fmt.Println("\nDiscovered Hosts:")
		limit := len(report.Hosts)
		if limit > 50 {
			limit = 50
		}
		for _, h := range report.Hosts[:limit] {
			portLabels := make([]string, 0, len(h.OpenPorts))
			for _, p := range h.OpenPorts {
				if p.Service != "" {
					portLabels = append(portLabels, fmt.Sprintf("%d/%s", p.Port, p.Service))
				} else {
					portLabels = append(portLabels, strconv.Itoa(p.Port))
				}
			}
			hostLabel := h.IP
			if h.Hostname != "" {
				hostLabel = fmt.Sprintf("%s (%s)", h.IP, h.Hostname)
			}
			fmt.Printf("  %-34s  %s\n", hostLabel, strings.Join(portLabels, ", "))
		}
		if len(report.Hosts) > limit {
			fmt.Printf("  ... and %d more host(s) (see dashboard or --out JSON report)\n", len(report.Hosts)-limit)
		}
	}
	if len(report.Findings) > 0 {
		fmt.Println("\nFindings:")
		for _, f := range report.Findings {
			fmt.Printf("  [%-8s] %-11s %s:%d — %s\n", strings.ToUpper(f.Severity), f.CheckID, f.HostIP, f.Port, f.Title)
		}
	}
}
