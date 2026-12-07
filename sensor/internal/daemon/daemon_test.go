package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/client"
	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func TestDaemonFailsJobLocallyWhenCloudRequestsOutOfScopeCIDR(t *testing.T) {
	var failedMsg atomic.Value
	var claimed atomic.Bool
	var heartbeats atomic.Int32

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/network-scanner/sensor/heartbeat":
			heartbeats.Add(1)
			_ = json.NewEncoder(w).Encode(model.HeartbeatResponse{Status: "active"})
		case "/api/v1/network-scanner/sensor/claim":
			if claimed.CompareAndSwap(false, true) {
				_ = json.NewEncoder(w).Encode(model.ClaimResponse{
					Job: &model.ClaimedJob{
						RunID:          "run-out-of-scope",
						RequestedCIDRs: []string{"10.99.0.0/24"}, // outside local AllowedCIDRs!
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(model.ClaimResponse{Job: nil})
		case "/api/v1/network-scanner/sensor/runs/run-out-of-scope/fail":
			var req model.RunFailureRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			failedMsg.Store(req.ErrorMessage)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	apiClient, err := client.New(client.Options{
		BaseURL:    srv.URL,
		APIKey:     "cws_live_test",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New client: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.APIURL = srv.URL
	cfg.AllowedCIDRs = []string{"192.168.1.0/24"}
	cfg.HeartbeatSeconds = 1
	cfg.PollSeconds = 1

	runner := &Runner{
		Config: cfg,
		Client: apiClient,
		Logger: log.New(io.Discard, "", 0),
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2300*time.Millisecond)
	defer cancel()
	if err := runner.Run(ctx); err != nil {
		t.Fatalf("runner.Run error: %v", err)
	}

	msg, _ := failedMsg.Load().(string)
	if msg == "" {
		t.Fatalf("expected daemon to report failure for out-of-scope cloud CIDR")
	}
	if heartbeats.Load() < 2 {
		t.Fatalf("expected non-blocking heartbeat loop to fire >=2 times, got %d", heartbeats.Load())
	}
}

func TestDaemonStreamsLiveProgressAndCompletesRun(t *testing.T) {
	var progressCalls atomic.Int32
	var completed atomic.Bool
	var claimed atomic.Bool

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/network-scanner/sensor/heartbeat":
			_ = json.NewEncoder(w).Encode(model.HeartbeatResponse{Status: "active"})
		case "/api/v1/network-scanner/sensor/claim":
			if claimed.CompareAndSwap(false, true) {
				_ = json.NewEncoder(w).Encode(model.ClaimResponse{
					Job: &model.ClaimedJob{
						RunID:          "run-live-progress",
						RequestedCIDRs: []string{"127.0.0.1/32"},
						Ports:          []int{1},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(model.ClaimResponse{Job: nil})
		case "/api/v1/network-scanner/sensor/runs/run-live-progress/progress":
			var snap model.ProgressSnapshot
			_ = json.NewDecoder(r.Body).Decode(&snap)
			if snap.Phase != "" {
				progressCalls.Add(1)
			}
			_ = json.NewEncoder(w).Encode(model.ProgressResponse{OK: true, Status: "running"})
		case "/api/v1/network-scanner/sensor/runs/run-live-progress/complete":
			completed.Store(true)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	apiClient, err := client.New(client.Options{
		BaseURL:    srv.URL,
		APIKey:     "cws_live_test",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New client: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.APIURL = srv.URL
	cfg.AllowedCIDRs = []string{"127.0.0.1/32"}
	cfg.HeartbeatSeconds = 60
	cfg.PollSeconds = 1

	runner := &Runner{
		Config:        cfg,
		Client:        apiClient,
		Logger:        log.New(io.Discard, "", 0),
		AllowLoopback: true,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2200*time.Millisecond)
	defer cancel()
	if err := runner.Run(ctx); err != nil {
		t.Fatalf("runner.Run error: %v", err)
	}
	if !completed.Load() {
		t.Fatalf("expected daemon run to complete")
	}
	if progressCalls.Load() < 1 {
		t.Fatalf("expected daemon to stream >=1 progress snapshot, got %d", progressCalls.Load())
	}
}
