package config

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestConfigNormalizeAndSaveLoad(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "sensor-config.yaml")

	cfg := Config{
		APIURL:           "https://api.cyphward.com/",
		SensorName:       "Lagos HQ",
		CredentialsFile:  "sensor-credentials.json", // relative -> resolved against config dir
		AllowedCIDRs:     []string{"192.168.1.0/24"},
		ExcludedCIDRs:    []string{"192.168.1.1"},
		ScanWindows:      []string{"Mon-Fri 20:00-06:00"},
		MaxConcurrency:   500,  // must clamp to 64
		RateLimitPerSec:  9999, // must clamp to 100
		ConnectTimeoutMs: 10,   // must normalize to default 2000
		ReadTimeoutMs:    99999,
	}
	if err := Save(cfgPath, cfg); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		info, err := os.Stat(cfgPath)
		if err != nil {
			t.Fatalf("stat config: %v", err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 perms on config, got %o", info.Mode().Perm())
		}
	}

	loaded, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if loaded.APIURL != "https://api.cyphward.com" {
		t.Fatalf("unexpected api_url: %q", loaded.APIURL)
	}
	if loaded.CredentialsFile != filepath.Join(dir, "sensor-credentials.json") {
		t.Fatalf("expected absolute credentials path, got %q", loaded.CredentialsFile)
	}
	if loaded.MaxConcurrency != MaxAllowedConcurrency {
		t.Fatalf("expected concurrency clamped to %d, got %d", MaxAllowedConcurrency, loaded.MaxConcurrency)
	}
	if loaded.RateLimitPerSec != MaxAllowedRateLimit {
		t.Fatalf("expected rate clamped to %d, got %d", MaxAllowedRateLimit, loaded.RateLimitPerSec)
	}
	if loaded.ConnectTimeoutMs != DefaultConnectTimeoutMs {
		t.Fatalf("expected connect timeout normalized to %d, got %d", DefaultConnectTimeoutMs, loaded.ConnectTimeoutMs)
	}
	if loaded.ReadTimeoutMs != 15000 {
		t.Fatalf("expected read timeout clamped to 15000, got %d", loaded.ReadTimeoutMs)
	}

	// Invalid scan window or CIDR must fail Normalize
	bad := DefaultConfig()
	bad.ScanWindows = []string{"NotADay 20:00-06:00"}
	if err := bad.Normalize(); err == nil {
		t.Fatalf("expected invalid scan_windows to fail Normalize")
	}
}

func TestValidateAPIURLRejectsCleartextQueriesFragmentsAndEmptyHost(t *testing.T) {
	if err := ValidateAPIURL("https://api.cyphward.com", false); err != nil {
		t.Fatalf("expected https URL valid: %v", err)
	}
	for _, bad := range []string{
		"http://api.cyphward.com",
		"http://127.0.0.1:8000",
		"https://user:pass@api.cyphward.com",
		"https://api.cyphward.com?foo=bar",
		"https://api.cyphward.com#frag",
		"https://:443",
		"ftp://api.cyphward.com",
		"",
	} {
		if err := ValidateAPIURL(bad, false); err == nil {
			t.Fatalf("expected error for %q, got nil", bad)
		}
	}
	if err := ValidateAPIURL("http://127.0.0.1:8000", true); err != nil {
		t.Fatalf("expected loopback http allowed when explicitly enabled: %v", err)
	}
	if err := ValidateAPIURL("http://10.0.0.1:8000", true); err == nil {
		t.Fatalf("expected non-loopback http rejected even with allowInsecureLoopback")
	}
}

func TestCredentialsSaveLoadAndUnixPermissionGuard(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sensor-credentials.json")
	orig := Credentials{
		SensorID: "sensor-123",
		OrgID:    "org-456",
		APIURL:   "https://api.cyphward.com",
		APIKey:   "cws_live_secret_token",
	}
	if err := SaveCredentials(path, orig); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}
	got, err := LoadCredentials(path)
	if err != nil {
		t.Fatalf("LoadCredentials: %v", err)
	}
	if got != orig {
		t.Fatalf("mismatch: got %+v want %+v", got, orig)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(path, 0o644); err != nil {
			t.Fatalf("chmod: %v", err)
		}
		if _, err := LoadCredentials(path); err == nil {
			t.Fatalf("expected group/world-readable credentials file to be rejected")
		}
	}
}

func TestWriteFileRestrictedPreservesPreExistingDirMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix mode test")
	}
	parent := filepath.Join(t.TempDir(), "shared-0755")
	if err := os.Mkdir(parent, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.Chmod(parent, 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	outPath := filepath.Join(parent, "report.json")
	if err := WriteFileRestricted(outPath, []byte(`{"ok":true}`)); err != nil {
		t.Fatalf("WriteFileRestricted: %v", err)
	}
	dirInfo, err := os.Stat(parent)
	if err != nil {
		t.Fatalf("stat parent: %v", err)
	}
	if dirInfo.Mode().Perm() != 0o755 {
		t.Fatalf("expected pre-existing dir mode 0755 preserved, got %04o", dirInfo.Mode().Perm())
	}
	fileInfo, err := os.Stat(outPath)
	if err != nil {
		t.Fatalf("stat file: %v", err)
	}
	if fileInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected file mode 0600, got %04o", fileInfo.Mode().Perm())
	}
}

func TestDefaultConnectTimeoutKeepsSlowHandshakes(t *testing.T) {
	// Full sweeps of routed subnets treat a timeout as "closed", and a closed port lets the server
	// auto-resolve its finding, so the default must stay generous.
	if DefaultConnectTimeoutMs < 2000 {
		t.Fatalf("DefaultConnectTimeoutMs=%d; must stay >= 2000", DefaultConnectTimeoutMs)
	}
}
