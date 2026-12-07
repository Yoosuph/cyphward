package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/Yoosuph/cyphward/sensor/internal/scope"
	"gopkg.in/yaml.v3"
)

const (
	DefaultAPIURL           = "https://api.cyphward.com"
	DefaultMaxConcurrency   = 32
	MaxAllowedConcurrency   = 64
	DefaultRateLimitPerSec  = 50
	MaxAllowedRateLimit     = 100
	DefaultConnectTimeoutMs = 2000
	DefaultReadTimeoutMs    = 3000
	DefaultHeartbeatSeconds = 60
	DefaultPollSeconds      = 20
	DefaultConfigFileName   = "sensor-config.yaml"
	DefaultCredsFileName    = "sensor-credentials.json"
)

// Config is the customer-owned local safety policy for cyphward-sensor.
// Even in daemon mode, the sensor NEVER expands beyond AllowedCIDRs or touches ExcludedCIDRs.
type Config struct {
	APIURL             string   `yaml:"api_url"`
	SensorName         string   `yaml:"sensor_name,omitempty"`
	CredentialsFile    string   `yaml:"credentials_file,omitempty"`
	AllowedCIDRs       []string `yaml:"allowed_cidrs"`
	ExcludedCIDRs      []string `yaml:"excluded_cidrs,omitempty"`
	Ports              []int    `yaml:"ports,omitempty"`
	MaxConcurrency     int      `yaml:"max_concurrency"`
	RateLimitPerSec    int      `yaml:"rate_limit_per_sec"`
	ConnectTimeoutMs   int      `yaml:"connect_timeout_ms"`
	ReadTimeoutMs      int      `yaml:"read_timeout_ms"`
	ScanWindows        []string `yaml:"scan_windows,omitempty"`
	HeartbeatSeconds   int      `yaml:"heartbeat_seconds,omitempty"`
	PollSeconds        int      `yaml:"poll_seconds,omitempty"`
	AllowPublicTargets bool     `yaml:"allow_public_targets,omitempty"`
	SkipHostDiscovery  bool     `yaml:"skip_host_discovery,omitempty"`
}

// Credentials holds the revocable sensor API key stored separately from config (owner-only).
type Credentials struct {
	SensorID string `json:"sensor_id"`
	OrgID    string `json:"org_id"`
	APIURL   string `json:"api_url"`
	APIKey   string `json:"api_key"`
}

// DefaultDir returns the per-user default config directory ($CYPHWARD_SENSOR_HOME or ~/.cyphward-sensor).
func DefaultDir() (string, error) {
	if env := strings.TrimSpace(os.Getenv("CYPHWARD_SENSOR_HOME")); env != "" {
		return filepath.Abs(env)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve user home dir: %w", err)
	}
	return filepath.Join(home, ".cyphward-sensor"), nil
}

// DefaultConfig returns safe conservative defaults.
func DefaultConfig() Config {
	return Config{
		APIURL:           DefaultAPIURL,
		MaxConcurrency:   DefaultMaxConcurrency,
		RateLimitPerSec:  DefaultRateLimitPerSec,
		ConnectTimeoutMs: DefaultConnectTimeoutMs,
		ReadTimeoutMs:    DefaultReadTimeoutMs,
		HeartbeatSeconds: DefaultHeartbeatSeconds,
		PollSeconds:      DefaultPollSeconds,
	}
}

// Normalize clamps settings to hard safety bounds and validates API URL, CIDRs, ports, and scan windows.
func (c *Config) Normalize() error {
	if strings.TrimSpace(c.APIURL) == "" {
		c.APIURL = DefaultAPIURL
	}
	c.APIURL = strings.TrimRight(strings.TrimSpace(c.APIURL), "/")
	if err := ValidateAPIURL(c.APIURL, false); err != nil {
		return err
	}

	if c.MaxConcurrency <= 0 {
		c.MaxConcurrency = DefaultMaxConcurrency
	}
	if c.MaxConcurrency > MaxAllowedConcurrency {
		c.MaxConcurrency = MaxAllowedConcurrency
	}

	if c.RateLimitPerSec <= 0 {
		c.RateLimitPerSec = DefaultRateLimitPerSec
	}
	if c.RateLimitPerSec > MaxAllowedRateLimit {
		c.RateLimitPerSec = MaxAllowedRateLimit
	}

	if c.ConnectTimeoutMs < 250 {
		c.ConnectTimeoutMs = DefaultConnectTimeoutMs
	} else if c.ConnectTimeoutMs > 10000 {
		c.ConnectTimeoutMs = 10000
	}

	if c.ReadTimeoutMs < 500 {
		c.ReadTimeoutMs = DefaultReadTimeoutMs
	} else if c.ReadTimeoutMs > 15000 {
		c.ReadTimeoutMs = 15000
	}

	if c.HeartbeatSeconds < 15 {
		c.HeartbeatSeconds = DefaultHeartbeatSeconds
	}
	if c.PollSeconds < 5 {
		c.PollSeconds = DefaultPollSeconds
	}

	if len(c.Ports) > scope.MaxPortsPerScan {
		return fmt.Errorf("configured ports count %d exceeds maximum %d", len(c.Ports), scope.MaxPortsPerScan)
	}
	for _, p := range c.Ports {
		if p < 1 || p > 65535 {
			return fmt.Errorf("invalid port %d in config (must be 1..65535)", p)
		}
	}
	for _, raw := range c.AllowedCIDRs {
		if _, err := scope.ParseTarget(raw); err != nil {
			return fmt.Errorf("allowed_cidrs: %w", err)
		}
	}
	for _, raw := range c.ExcludedCIDRs {
		if _, err := scope.ParseTarget(raw); err != nil {
			return fmt.Errorf("excluded_cidrs: %w", err)
		}
	}
	for _, w := range c.ScanWindows {
		if _, err := scope.ParseScanWindow(w); err != nil {
			return fmt.Errorf("scan_windows: %w", err)
		}
	}
	return nil
}

// ValidateAPIURL enforces HTTPS (with no query/fragment/userinfo) so tokens and API keys are never leaked.
func ValidateAPIURL(raw string, allowInsecureLoopback bool) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid api_url: %w", err)
	}
	if u.Hostname() == "" {
		return errors.New("api_url must include a non-empty hostname")
	}
	if u.User != nil {
		return errors.New("api_url must not contain embedded credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return errors.New("api_url must not contain query parameters or fragments")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "https" {
		return nil
	}
	if scheme == "http" && allowInsecureLoopback {
		host := strings.ToLower(u.Hostname())
		if host == "127.0.0.1" || host == "localhost" || host == "::1" {
			return nil
		}
	}
	return fmt.Errorf("api_url must use https:// (got %q)", raw)
}

// Load reads and normalizes a YAML config file, resolving relative credentials_file against the config's directory.
func Load(path string) (Config, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return Config{}, fmt.Errorf("resolve config path %s: %w", path, err)
	}
	raw, err := os.ReadFile(absPath)
	if err != nil {
		return Config{}, fmt.Errorf("read config %s: %w", absPath, err)
	}
	cfg := DefaultConfig()
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return Config{}, fmt.Errorf("parse config %s: %w", absPath, err)
	}
	if cfg.CredentialsFile == "" {
		cfg.CredentialsFile = filepath.Join(filepath.Dir(absPath), DefaultCredsFileName)
	} else if !filepath.IsAbs(cfg.CredentialsFile) {
		cfg.CredentialsFile = filepath.Join(filepath.Dir(absPath), cfg.CredentialsFile)
	}
	if err := cfg.Normalize(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Save writes the YAML config atomically with restrictive owner-only permissions.
func Save(path string, cfg Config) error {
	if err := cfg.Normalize(); err != nil {
		return err
	}
	data, err := yaml.Marshal(&cfg)
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}
	header := "# Cyphward Network Sensor local policy.\n# This file is enforced locally — Cyphward cloud cannot override allowed_cidrs or excluded_cidrs.\n"
	return WriteFileRestricted(path, append([]byte(header), data...))
}

// LoadCredentials reads the enrolled sensor credentials file after verifying restrictive file permissions.
func LoadCredentials(path string) (Credentials, error) {
	if err := checkCredentialsFilePermissions(path); err != nil {
		return Credentials{}, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Credentials{}, fmt.Errorf("read credentials %s: %w", path, err)
	}
	var creds Credentials
	if err := json.Unmarshal(raw, &creds); err != nil {
		return Credentials{}, fmt.Errorf("parse credentials %s: %w", path, err)
	}
	if strings.TrimSpace(creds.SensorID) == "" || strings.TrimSpace(creds.APIKey) == "" {
		return Credentials{}, errors.New("credentials file is missing sensor_id or api_key")
	}
	return creds, nil
}

// SaveCredentials writes sensor credentials atomically with strict 0600 / Windows NTFS owner-only ACL.
func SaveCredentials(path string, creds Credentials) error {
	data, err := json.MarshalIndent(creds, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal credentials: %w", err)
	}
	data = append(data, '\n')
	return WriteFileRestricted(path, data)
}
