package client

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func TestClientRejectsCleartextAndEnforcesNoRedirectEvenOnCustomHTTPClient(t *testing.T) {
	if _, err := New(Options{BaseURL: "http://api.cyphward.com"}); err == nil {
		t.Fatalf("expected cleartext non-loopback URL to be rejected")
	}

	redirectTargetHit := atomic.Bool{}
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectTargetHit.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer targetSrv.Close()

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL, http.StatusFound)
	}))
	defer srv.Close()

	// Intentionally pass srv.Client() WITHOUT setting CheckRedirect — client.New MUST enforce it!
	c, err := New(Options{BaseURL: srv.URL, APIKey: "cws_live_test", HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := c.Heartbeat(context.Background(), model.HeartbeatRequest{}); err == nil {
		t.Fatalf("expected redirect 302 to fail rather than follow")
	}
	if redirectTargetHit.Load() {
		t.Fatalf("client followed redirect and could have leaked Authorization header")
	}

	// Reject path-traversal runIDs
	if err := c.FailRun(context.Background(), "../../admin", "boom"); err == nil {
		t.Fatalf("expected path-traversal runID to be rejected")
	}
}

func TestClientEnrollRetryAndRevokedHandling(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/network-scanner/sensors/enroll":
			if attempts.Add(1) == 1 {
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				SensorID: "s-1",
				OrgID:    "o-1",
				Name:     "HQ",
				APIKey:   "cws_live_abc",
			})
		case "/api/v1/network-scanner/sensor/heartbeat":
			if r.Header.Get("Authorization") != "Bearer cws_live_abc" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(model.HeartbeatResponse{Status: "active"})
		case "/api/v1/network-scanner/sensor/claim":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"detail":"revoked"}`))
		}
	}))
	defer srv.Close()

	c, err := New(Options{BaseURL: srv.URL, HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	enrolled, err := c.Enroll(context.Background(), model.EnrollRequest{Token: "cws_enroll_123"})
	if err != nil {
		t.Fatalf("Enroll failed after retry: %v", err)
	}
	if enrolled.SensorID != "s-1" || attempts.Load() != 2 {
		t.Fatalf("unexpected enroll result=%+v attempts=%d", enrolled, attempts.Load())
	}

	authed, _ := New(Options{BaseURL: srv.URL, APIKey: enrolled.APIKey, HTTPClient: srv.Client()})
	hb, err := authed.Heartbeat(context.Background(), model.HeartbeatRequest{})
	if err != nil || hb.Status != "active" {
		t.Fatalf("Heartbeat failed: resp=%+v err=%v", hb, err)
	}
	if _, err := authed.ClaimJob(context.Background()); !errors.Is(err, ErrRevoked) {
		t.Fatalf("expected ErrRevoked on 403, got %v", err)
	}
}
