package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"sync"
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

// slowLoopbackJobServer serves one claimable loopback job that takes several seconds to scan at the
// configured rate, and lets each test decide how /progress answers.
func slowLoopbackJobServer(t *testing.T, runID string, onProgress func(w http.ResponseWriter), completed, failed *atomic.Bool, claims *atomic.Int32) *httptest.Server {
	t.Helper()
	var claimed atomic.Bool
	ports := make([]int, 0, 60)
	for p := 1; p <= 60; p++ {
		ports = append(ports, p)
	}
	return httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/network-scanner/sensor/heartbeat":
			_ = json.NewEncoder(w).Encode(model.HeartbeatResponse{Status: "active"})
		case "/api/v1/network-scanner/sensor/claim":
			claims.Add(1)
			if claimed.CompareAndSwap(false, true) {
				_ = json.NewEncoder(w).Encode(model.ClaimResponse{Job: &model.ClaimedJob{
					RunID:          runID,
					RequestedCIDRs: []string{"127.0.0.1/32"},
					Ports:          ports,
				}})
				return
			}
			_ = json.NewEncoder(w).Encode(model.ClaimResponse{Job: nil})
		case "/api/v1/network-scanner/sensor/runs/" + runID + "/progress":
			onProgress(w)
		case "/api/v1/network-scanner/sensor/runs/" + runID + "/complete":
			completed.Store(true)
			w.WriteHeader(http.StatusOK)
		case "/api/v1/network-scanner/sensor/runs/" + runID + "/fail":
			failed.Store(true)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

func slowLoopbackRunner(t *testing.T, srv *httptest.Server, minGap time.Duration) *Runner {
	t.Helper()
	apiClient, err := client.New(client.Options{BaseURL: srv.URL, APIKey: "cws_live_test", HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("New client: %v", err)
	}
	cfg := config.DefaultConfig()
	cfg.APIURL = srv.URL
	cfg.AllowedCIDRs = []string{"127.0.0.1/32"}
	cfg.HeartbeatSeconds = 60
	cfg.PollSeconds = 1
	cfg.RateLimitPerSec = 5 // 60 probes => ~12s scan, far longer than each test runs
	return &Runner{
		Config:           cfg,
		Client:           apiClient,
		Logger:           log.New(io.Discard, "", 0),
		AllowLoopback:    true,
		ProgressMinGap:   minGap,
		ProgressInterval: 50 * time.Millisecond,
	}
}

func TestDaemonAbortsWithoutFailRunWhenServerRunIsTerminal(t *testing.T) {
	for _, status := range []string{"failed", "completed"} {
		t.Run(status, func(t *testing.T) {
			var completed, failed atomic.Bool
			var progressCalls, claims atomic.Int32
			srv := slowLoopbackJobServer(t, "run-terminal", func(w http.ResponseWriter) {
				progressCalls.Add(1)
				_ = json.NewEncoder(w).Encode(model.ProgressResponse{OK: false, Status: status})
			}, &completed, &failed, &claims)
			defer srv.Close()

			runner := slowLoopbackRunner(t, srv, 100*time.Millisecond)
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			if err := runner.Run(ctx); err != nil {
				t.Fatalf("runner.Run error: %v", err)
			}
			if progressCalls.Load() < 1 {
				t.Fatalf("expected at least one progress report")
			}
			if completed.Load() {
				t.Fatalf("scan must not upload results for a run that is %s on the server", status)
			}
			if failed.Load() {
				t.Fatalf("FailRun must be skipped for a run that is already %s on the server", status)
			}
			// The daemon only claims again once the job has ended, and the ~12s scan cannot finish
			// on its own within this test, so a second claim proves the scan was aborted.
			if claims.Load() < 2 {
				t.Fatalf("scan was not aborted (claims=%d)", claims.Load())
			}
		})
	}
}

func TestDaemonSpacesProgressPostsByMinGap(t *testing.T) {
	const minGap = 400 * time.Millisecond
	var completed, failed atomic.Bool
	var claims atomic.Int32
	var mu sync.Mutex
	var stamps []time.Time
	srv := slowLoopbackJobServer(t, "run-gap", func(w http.ResponseWriter) {
		mu.Lock()
		stamps = append(stamps, time.Now())
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(model.ProgressResponse{OK: true, Status: "running"})
	}, &completed, &failed, &claims)
	defer srv.Close()

	runner := slowLoopbackRunner(t, srv, minGap)
	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	if err := runner.Run(ctx); err != nil {
		t.Fatalf("runner.Run error: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(stamps) < 4 {
		t.Fatalf("expected several progress posts, got %d", len(stamps))
	}
	// Allow a little scheduling slack below the configured gap.
	for i := 1; i < len(stamps); i++ {
		if gap := stamps[i].Sub(stamps[i-1]); gap < minGap-50*time.Millisecond {
			t.Fatalf("progress posts %d and %d were only %v apart (min gap %v)", i-1, i, gap, minGap)
		}
	}
}
