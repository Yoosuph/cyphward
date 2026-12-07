package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/client"
	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func TestPortListFlagRejectsEmptyAndOutOfRangeValues(t *testing.T) {
	var p portListFlag
	for _, bad := range []string{"", "   ", ",", ",,", "0", "65536", "abc", "80,bad"} {
		p = nil
		if err := p.Set(bad); err == nil {
			t.Fatalf("expected error for --ports %q, got %v", bad, p)
		}
	}

	p = nil
	if err := p.Set("22, 80, 443"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(p) != 3 || p[0] != 22 || p[1] != 80 || p[2] != 443 {
		t.Fatalf("unexpected parsed ports: %v", p)
	}
}

func TestStartScanHeartbeatSendsCliOneshotModeAndTriggersRevocationCallback(t *testing.T) {
	var calls atomic.Int32
	var seenMode atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/network-scanner/sensor/heartbeat" {
			http.NotFound(w, r)
			return
		}
		var req model.HeartbeatRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		seenMode.Store(req.Mode)
		n := calls.Add(1)
		if n == 1 {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"active"}`))
			return
		}
		http.Error(w, `{"detail":"revoked"}`, http.StatusUnauthorized)
	}))
	defer srv.Close()

	apiClient, err := client.New(client.Options{
		BaseURL:               srv.URL,
		APIKey:                "cws_live_test_key_12345678901234567890",
		AllowInsecureLoopback: true,
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	// Verify initial revocation aborts immediately before starting background loop.
	revSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"detail":"revoked"}`, http.StatusUnauthorized)
	}))
	defer revSrv.Close()
	revClient, _ := client.New(client.Options{
		BaseURL:               revSrv.URL,
		APIKey:                "cws_live_test_key_12345678901234567890",
		AllowInsecureLoopback: true,
	})
	cfg := config.DefaultConfig()
	cfg.AllowedCIDRs = []string{"192.168.1.0/24"}
	if _, err := startScanHeartbeat(context.Background(), revClient, cfg, true, nil); !errors.Is(err, client.ErrRevoked) {
		t.Fatalf("expected ErrRevoked on initial heartbeat, got %v", err)
	}

	// Verify cli_oneshot mode is sent and background revocation triggers onRevoked on heartbeat #2.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	revokedCh := make(chan error, 1)
	stop, err := startScanHeartbeatWithInterval(ctx, apiClient, cfg, true, 25*time.Millisecond, func(revErr error) {
		revokedCh <- revErr
	})
	if err != nil {
		t.Fatalf("startScanHeartbeatWithInterval failed: %v", err)
	}
	defer stop()

	select {
	case revErr := <-revokedCh:
		if !errors.Is(revErr, client.ErrRevoked) {
			t.Fatalf("expected ErrRevoked from background callback, got %v", revErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for mid-scan onRevoked callback")
	}
	if got := seenMode.Load(); got != "cli_oneshot" {
		t.Fatalf("expected heartbeat mode cli_oneshot, got %v", got)
	}
}

func writeTestEnrollment(t *testing.T, dir, name, sensorID, apiKey string) string {
	t.Helper()
	cfgPath := filepath.Join(dir, "sensor-config.yaml")
	cfg := config.DefaultConfig()
	cfg.SensorName = name
	cfg.AllowedCIDRs = []string{"192.168.0.0/24"}
	cfg.CredentialsFile = filepath.Join(dir, config.DefaultCredsFileName)
	if err := config.Save(cfgPath, cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}
	if err := config.SaveCredentials(cfg.CredentialsFile, config.Credentials{
		SensorID: sensorID, OrgID: "00000000-0000-4000-8000-000000000001", APIURL: "https://api.example.test", APIKey: apiKey,
	}); err != nil {
		t.Fatalf("save credentials: %v", err)
	}
	return cfgPath
}

func TestFindExistingEnrollment(t *testing.T) {
	dir := t.TempDir()
	if got, err := findExistingEnrollment(filepath.Join(dir, "sensor-config.yaml")); err != nil || got != nil {
		t.Fatalf("empty dir: got %+v, %v", got, err)
	}
	cfgPath := writeTestEnrollment(t, dir, "ARCH_LINUX", "11111111-1111-4111-8111-111111111111", "cws_old_key")
	got, err := findExistingEnrollment(cfgPath)
	if err != nil || got == nil {
		t.Fatalf("expected an existing enrollment, got %+v, %v", got, err)
	}
	if got.Name != "ARCH_LINUX" || got.Credentials.SensorID != "11111111-1111-4111-8111-111111111111" || got.Credentials.APIKey != "cws_old_key" {
		t.Fatalf("unexpected enrollment details: %+v", got)
	}
}

func TestSetupRefusesExistingEnrollmentWithoutReplaceAndKeepsToken(t *testing.T) {
	dir := t.TempDir()
	cfgPath := writeTestEnrollment(t, dir, "ARCH_LINUX", "11111111-1111-4111-8111-111111111111", "cws_old_key")
	t.Setenv("CYPHWARD_ENROLL_TOKEN", "cws_enroll_unused")
	err := cmdSetup([]string{"--no-service", "--config", cfgPath, "--api", "https://127.0.0.1:1"})
	if err == nil {
		t.Fatalf("setup must refuse to overwrite an existing enrollment without --replace")
	}
	for _, want := range []string{"already set up as sensor", "ARCH_LINUX", "--replace", "token was not used"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q should mention %q", err.Error(), want)
		}
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, config.DefaultCredsFileName)); !strings.Contains(string(raw), "cws_old_key") {
		t.Fatalf("existing credentials must be left untouched")
	}
}

func TestRetireReplacedSensorUsesOldKey(t *testing.T) {
	var gotAuth atomic.Value
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/network-scanner/sensor/retire" || r.Method != http.MethodPost {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		calls.Add(1)
		gotAuth.Store(r.Header.Get("Authorization"))
		_ = json.NewEncoder(w).Encode(model.RetireResponse{Retired: true, SensorID: "old"})
	}))
	defer srv.Close()
	orig := newRetireClient
	defer func() { newRetireClient = orig }()
	newRetireClient = func(api, apiKey string) (*client.Client, error) {
		return client.New(client.Options{BaseURL: srv.URL, APIKey: apiKey, HTTPClient: srv.Client()})
	}

	prev := &existingEnrollment{Name: "ARCH_LINUX", Credentials: config.Credentials{SensorID: "old-id", APIKey: "cws_old_key", APIURL: srv.URL}}
	retireReplacedSensor(prev, "new-id", srv.URL)
	if calls.Load() != 1 || gotAuth.Load() != "Bearer cws_old_key" {
		t.Fatalf("expected one retire call with the old key, got calls=%d auth=%v", calls.Load(), gotAuth.Load())
	}

	// Same sensor id (re-enrolled into the same sensor) or no previous key: nothing to retire.
	retireReplacedSensor(&existingEnrollment{Credentials: config.Credentials{SensorID: "same", APIKey: "k"}}, "same", srv.URL)
	retireReplacedSensor(&existingEnrollment{Credentials: config.Credentials{SensorID: "old-id"}}, "new-id", srv.URL)
	retireReplacedSensor(nil, "new-id", srv.URL)
	if calls.Load() != 1 {
		t.Fatalf("retire must only run for a different, keyed previous sensor (calls=%d)", calls.Load())
	}
}

func TestSetupReplaceBacksUpReenrollsAndRetiresOldSensor(t *testing.T) {
	const oldID, newID = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	var retireAuth atomic.Value
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/network-scanner/sensors/enroll":
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				SensorID: newID, OrgID: "00000000-0000-4000-8000-000000000001", Name: "ARCH_LINUX v2", APIKey: "cws_new_key",
			})
		case "/api/v1/network-scanner/sensor/retire":
			retireAuth.Store(r.Header.Get("Authorization"))
			_ = json.NewEncoder(w).Encode(model.RetireResponse{Retired: true, SensorID: oldID})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	origEnroll, origRetire := newEnrollClient, newRetireClient
	defer func() { newEnrollClient, newRetireClient = origEnroll, origRetire }()
	newEnrollClient = func(string) (*client.Client, error) {
		return client.New(client.Options{BaseURL: srv.URL, HTTPClient: srv.Client()})
	}
	newRetireClient = func(_, apiKey string) (*client.Client, error) {
		return client.New(client.Options{BaseURL: srv.URL, APIKey: apiKey, HTTPClient: srv.Client()})
	}

	dir := t.TempDir()
	cfgPath := writeTestEnrollment(t, dir, "ARCH_LINUX", oldID, "cws_old_key")
	t.Setenv("CYPHWARD_ENROLL_TOKEN", "cws_enroll_new")
	if err := cmdSetup([]string{"--replace", "--no-service", "--config", cfgPath, "--api", srv.URL, "--allow-cidr", "192.168.0.0/24"}); err != nil {
		t.Fatalf("setup --replace: %v", err)
	}

	creds, err := config.LoadCredentials(filepath.Join(dir, config.DefaultCredsFileName))
	if err != nil || creds.SensorID != newID || creds.APIKey != "cws_new_key" {
		t.Fatalf("new credentials not written: %+v, %v", creds, err)
	}
	backups, _ := filepath.Glob(filepath.Join(dir, "*.bak-*"))
	if len(backups) != 2 {
		t.Fatalf("expected the old config and credentials to be backed up, got %v", backups)
	}
	var oldKeyBackedUp bool
	for _, b := range backups {
		if raw, _ := os.ReadFile(b); strings.Contains(string(raw), "cws_old_key") {
			oldKeyBackedUp = true
		}
	}
	if !oldKeyBackedUp {
		t.Fatalf("backup should hold the previous credentials")
	}
	if retireAuth.Load() != "Bearer cws_old_key" {
		t.Fatalf("old sensor should be retired with its own key, got %v", retireAuth.Load())
	}
}

// replaceTestServer serves enroll (status enrollStatus) and counts retire calls.
func replaceTestServer(t *testing.T, enrollStatus int, retires *atomic.Int32) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/network-scanner/sensors/enroll":
			if enrollStatus != http.StatusOK {
				w.WriteHeader(enrollStatus)
				return
			}
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				SensorID: "22222222-2222-4222-8222-222222222222", OrgID: "00000000-0000-4000-8000-000000000001",
				Name: "ARCH_LINUX v2", APIKey: "cws_new_key",
			})
		case "/api/v1/network-scanner/sensor/retire":
			retires.Add(1)
			_ = json.NewEncoder(w).Encode(model.RetireResponse{Retired: true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	origEnroll, origRetire := newEnrollClient, newRetireClient
	t.Cleanup(func() { newEnrollClient, newRetireClient = origEnroll, origRetire })
	newEnrollClient = func(string) (*client.Client, error) {
		return client.New(client.Options{BaseURL: srv.URL, HTTPClient: srv.Client()})
	}
	newRetireClient = func(_, apiKey string) (*client.Client, error) {
		return client.New(client.Options{BaseURL: srv.URL, APIKey: apiKey, HTTPClient: srv.Client()})
	}
	return srv
}

func assertOldEnrollmentIntact(t *testing.T, dir string) {
	t.Helper()
	creds, err := config.LoadCredentials(filepath.Join(dir, config.DefaultCredsFileName))
	if err != nil || creds.APIKey != "cws_old_key" {
		t.Fatalf("previous credentials should be in place: %+v, %v", creds, err)
	}
	if _, err := config.Load(filepath.Join(dir, "sensor-config.yaml")); err != nil {
		t.Fatalf("previous config should be in place: %v", err)
	}
	if backups, _ := filepath.Glob(filepath.Join(dir, "*.bak-*")); len(backups) != 0 {
		t.Fatalf("no backups should remain after a rollback, got %v", backups)
	}
}

func TestSetupReplaceRollsBackWhenSavingFails(t *testing.T) {
	var retires atomic.Int32
	srv := replaceTestServer(t, http.StatusOK, &retires)
	orig := saveCredentialsFn
	defer func() { saveCredentialsFn = orig }()
	saveCredentialsFn = func(string, config.Credentials) error { return errors.New("disk full") }

	dir := t.TempDir()
	cfgPath := writeTestEnrollment(t, dir, "ARCH_LINUX", "11111111-1111-4111-8111-111111111111", "cws_old_key")
	t.Setenv("CYPHWARD_ENROLL_TOKEN", "cws_enroll_new")
	err := cmdSetup([]string{"--replace", "--no-service", "--config", cfgPath, "--api", srv.URL, "--allow-cidr", "192.168.0.0/24"})
	if err == nil || !strings.Contains(err.Error(), "disk full") || !strings.Contains(err.Error(), "22222222-2222-4222-8222-222222222222") {
		t.Fatalf("expected a save error naming the new sensor to revoke, got %v", err)
	}
	assertOldEnrollmentIntact(t, dir)
	if retires.Load() != 0 {
		t.Fatalf("the old sensor must not be retired when the new one could not be saved")
	}
}

func TestSetupReplaceRollsBackWhenSecondBackupFails(t *testing.T) {
	var retires atomic.Int32
	srv := replaceTestServer(t, http.StatusOK, &retires)
	orig := renameFn
	defer func() { renameFn = orig }()
	var calls int
	renameFn = func(from, to string) error {
		calls++
		if calls == 2 {
			return errors.New("permission denied")
		}
		return os.Rename(from, to)
	}

	dir := t.TempDir()
	cfgPath := writeTestEnrollment(t, dir, "ARCH_LINUX", "11111111-1111-4111-8111-111111111111", "cws_old_key")
	t.Setenv("CYPHWARD_ENROLL_TOKEN", "cws_enroll_new")
	if err := cmdSetup([]string{"--replace", "--no-service", "--config", cfgPath, "--api", srv.URL, "--allow-cidr", "192.168.0.0/24"}); err == nil {
		t.Fatalf("expected the backup failure to be reported")
	}
	assertOldEnrollmentIntact(t, dir)
	if retires.Load() != 0 {
		t.Fatalf("the old sensor must not be retired after a failed replace")
	}
}

func TestSetupReplaceLeavesFilesUntouchedWhenEnrollFails(t *testing.T) {
	var retires atomic.Int32
	srv := replaceTestServer(t, http.StatusBadRequest, &retires)
	dir := t.TempDir()
	cfgPath := writeTestEnrollment(t, dir, "ARCH_LINUX", "11111111-1111-4111-8111-111111111111", "cws_old_key")
	t.Setenv("CYPHWARD_ENROLL_TOKEN", "cws_enroll_expired")
	if err := cmdSetup([]string{"--replace", "--no-service", "--config", cfgPath, "--api", srv.URL, "--allow-cidr", "192.168.0.0/24"}); err == nil {
		t.Fatalf("expected the enrollment failure to be reported")
	}
	assertOldEnrollmentIntact(t, dir)
	if retires.Load() != 0 {
		t.Fatalf("nothing must be retired when enrollment fails")
	}
}
