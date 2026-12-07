package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
