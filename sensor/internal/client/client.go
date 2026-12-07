package client

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

// ErrRevoked signals that the sensor API key was revoked or rejected (401/403).
var ErrRevoked = errors.New("sensor credentials rejected or revoked")

var validRunIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// Client communicates outbound-only over HTTPS with Cyphward Core API.
type Client struct {
	baseURL    string
	apiKey     string
	httpClient *http.Client
}

// Options configures a Client instance.
type Options struct {
	BaseURL               string
	APIKey                string
	AllowInsecureLoopback bool
	HTTPClient            *http.Client
}

// New constructs a validated outbound-only Cyphward API client preserving proxy env settings
// and unconditionally refusing HTTP redirects so Authorization headers can never leak.
func New(opts Options) (*Client, error) {
	base := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
	if err := config.ValidateAPIURL(base, opts.AllowInsecureLoopback); err != nil {
		return nil, err
	}

	var hc http.Client
	if opts.HTTPClient != nil {
		hc = *opts.HTTPClient
	} else {
		var transport *http.Transport
		if dt, ok := http.DefaultTransport.(*http.Transport); ok {
			transport = dt.Clone()
		} else {
			transport = &http.Transport{Proxy: http.ProxyFromEnvironment}
		}
		if transport.TLSClientConfig == nil {
			transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		} else {
			tlsCfg := transport.TLSClientConfig.Clone()
			if tlsCfg.MinVersion < tls.VersionTLS12 {
				tlsCfg.MinVersion = tls.VersionTLS12
			}
			transport.TLSClientConfig = tlsCfg
		}
		hc = http.Client{
			Timeout:   30 * time.Second,
			Transport: transport,
		}
	}
	// Always disable redirects on auth-bearing requests (even if a custom HTTPClient was supplied).
	hc.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}

	return &Client{
		baseURL:    base,
		apiKey:     strings.TrimSpace(opts.APIKey),
		httpClient: &hc,
	}, nil
}

// Enroll exchanges a single-use enrollment token for a scoped sensor API key.
func (c *Client) Enroll(ctx context.Context, req model.EnrollRequest) (model.EnrollResponse, error) {
	var out model.EnrollResponse
	if err := c.postJSON(ctx, "/api/v1/network-scanner/sensors/enroll", req, &out, false); err != nil {
		return model.EnrollResponse{}, err
	}
	if strings.TrimSpace(out.SensorID) == "" || strings.TrimSpace(out.APIKey) == "" {
		return model.EnrollResponse{}, errors.New("enrollment response missing sensor_id or api_key")
	}
	return out, nil
}

// Heartbeat updates sensor liveness and reports locally allowed CIDRs.
func (c *Client) Heartbeat(ctx context.Context, req model.HeartbeatRequest) (model.HeartbeatResponse, error) {
	var out model.HeartbeatResponse
	if err := c.postJSON(ctx, "/api/v1/network-scanner/sensor/heartbeat", req, &out, true); err != nil {
		return model.HeartbeatResponse{}, err
	}
	return out, nil
}

// ClaimJob polls for a queued scan run assigned to this sensor.
func (c *Client) ClaimJob(ctx context.Context) (*model.ClaimedJob, error) {
	var out model.ClaimResponse
	if err := c.postJSON(ctx, "/api/v1/network-scanner/sensor/claim", map[string]any{}, &out, true); err != nil {
		return nil, err
	}
	return out.Job, nil
}

// IngestRun uploads an on-demand CLI one-shot scan report to Cyphward Core.
func (c *Client) IngestRun(ctx context.Context, report model.ScanReport) (string, error) {
	var out struct {
		RunID string `json:"run_id"`
	}
	if err := c.postJSON(ctx, "/api/v1/network-scanner/sensor/runs/ingest", report, &out, true); err != nil {
		return "", err
	}
	return out.RunID, nil
}

// ReportProgress streams an ephemeral mid-scan progress snapshot for a daemon-claimed run.
// Uses a single attempt (no retry backoff) so slow networks never stall scanning or cancellation.
func (c *Client) ReportProgress(ctx context.Context, runID string, snap model.ProgressSnapshot) (model.ProgressResponse, error) {
	if !validRunIDRe.MatchString(runID) {
		return model.ProgressResponse{}, fmt.Errorf("invalid run_id %q", runID)
	}
	var out model.ProgressResponse
	path := fmt.Sprintf("/api/v1/network-scanner/sensor/runs/%s/progress", url.PathEscape(runID))
	if err := c.postJSONWithAttempts(ctx, path, snap, &out, true, 1); err != nil {
		return model.ProgressResponse{}, err
	}
	return out, nil
}

// CompleteRun uploads the completed report for a daemon-claimed run.
func (c *Client) CompleteRun(ctx context.Context, runID string, report model.ScanReport) error {
	if !validRunIDRe.MatchString(runID) {
		return fmt.Errorf("invalid run_id %q", runID)
	}
	path := fmt.Sprintf("/api/v1/network-scanner/sensor/runs/%s/complete", url.PathEscape(runID))
	return c.postJSON(ctx, path, report, nil, true)
}

// FailRun reports a terminal error on a daemon-claimed run.
func (c *Client) FailRun(ctx context.Context, runID string, errMsg string) error {
	if !validRunIDRe.MatchString(runID) {
		return fmt.Errorf("invalid run_id %q", runID)
	}
	path := fmt.Sprintf("/api/v1/network-scanner/sensor/runs/%s/fail", url.PathEscape(runID))
	return c.postJSON(ctx, path, model.RunFailureRequest{ErrorMessage: truncateSnippet(errMsg, 1000)}, nil, true)
}

// RetireSensor revokes this sensor's own key; used when `setup --replace` re-enrolls the machine.
func (c *Client) RetireSensor(ctx context.Context) (model.RetireResponse, error) {
	var out model.RetireResponse
	err := c.postJSON(ctx, "/api/v1/network-scanner/sensor/retire", struct{}{}, &out, true)
	return out, err
}

func (c *Client) postJSON(ctx context.Context, path string, body any, out any, withAuth bool) error {
	return c.postJSONWithAttempts(ctx, path, body, out, withAuth, 3)
}

func (c *Client) postJSONWithAttempts(ctx context.Context, path string, body any, out any, withAuth bool, maxAttempts int) error {
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("marshal request: %w", err)
	}
	if len(payload) > 2*1024*1024 {
		return fmt.Errorf("request payload exceeds 2 MiB limit (%d bytes)", len(payload))
	}

	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * time.Second):
			}
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(payload))
		if err != nil {
			return fmt.Errorf("build request: %w", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "Cyphward-Network-Sensor/1.0")
		if withAuth {
			if c.apiKey == "" {
				return errors.New("missing sensor api_key")
			}
			req.Header.Set("Authorization", "Bearer "+c.apiKey)
		}

		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}

		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return fmt.Errorf("%w (HTTP %d: %s)", ErrRevoked, resp.StatusCode, truncateSnippet(string(raw), 512))
		}
		if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
			lastErr = fmt.Errorf("server returned HTTP %d: %s", resp.StatusCode, truncateSnippet(string(raw), 512))
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("API request failed (HTTP %d): %s", resp.StatusCode, truncateSnippet(string(raw), 512))
		}
		if out != nil && len(raw) > 0 {
			if err := json.Unmarshal(raw, out); err != nil {
				return fmt.Errorf("decode response: %w", err)
			}
		}
		return nil
	}
	return fmt.Errorf("API request failed after retries: %w", lastErr)
}

func truncateSnippet(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) <= max {
		return s
	}
	const suffix = "...[truncated]"
	if max <= len(suffix) {
		return s[:max]
	}
	return s[:max-len(suffix)] + suffix
}
