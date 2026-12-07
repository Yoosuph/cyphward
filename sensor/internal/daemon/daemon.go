package daemon

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"runtime"
	"sync/atomic"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/client"
	"github.com/Yoosuph/cyphward/sensor/internal/config"
	"github.com/Yoosuph/cyphward/sensor/internal/engine"
	"github.com/Yoosuph/cyphward/sensor/internal/model"
	"github.com/Yoosuph/cyphward/sensor/internal/scope"
	"github.com/Yoosuph/cyphward/sensor/internal/version"
)

// Runner executes the outbound heartbeat and scan-claim daemon loop.
// Scans run in a managed background goroutine so heartbeats, pause/revocation kill-switches,
// and scan_windows enforcement remain responsive throughout long scans.
type Runner struct {
	Config        config.Config
	Client        *client.Client
	Logger        *log.Logger
	AllowLoopback bool
	NowFunc       func() time.Time
	// ProgressMinGap is the minimum spacing between live progress POSTs (default 2s).
	ProgressMinGap time.Duration
	// ProgressInterval overrides the engine's periodic progress interval (engine default 3s when zero).
	ProgressInterval time.Duration
}

const defaultProgressMinGap = 2 * time.Second

func (r *Runner) progressMinGap() time.Duration {
	if r.ProgressMinGap > 0 {
		return r.ProgressMinGap
	}
	return defaultProgressMinGap
}

type activeScan struct {
	runID  string
	cancel context.CancelFunc
	done   chan error
}

// Run loops until ctx is cancelled or sensor credentials are revoked.
func (r *Runner) Run(ctx context.Context) error {
	if r.Logger == nil {
		r.Logger = log.New(os.Stderr, "[cyphward-sensor] ", log.LstdFlags)
	}
	nowFn := r.NowFunc
	if nowFn == nil {
		nowFn = time.Now
	}

	hostname, _ := os.Hostname()
	if hostname == "" {
		hostname = "unknown"
	}
	hbInterval := time.Duration(r.Config.HeartbeatSeconds) * time.Second
	pollInterval := time.Duration(r.Config.PollSeconds) * time.Second
	if hbInterval <= 0 {
		hbInterval = 60 * time.Second
	}
	if pollInterval <= 0 {
		pollInterval = 20 * time.Second
	}

	paused := false
	var active *activeScan

	cancelAndWaitActive := func(reason string) error {
		if active == nil {
			return nil
		}
		r.Logger.Printf("cancelling active run=%s (%s)", active.runID, reason)
		active.cancel()
		err := <-active.done
		active = nil
		return err
	}

	sendHeartbeat := func() error {
		curRunID := ""
		if active != nil {
			curRunID = active.runID
		}
		resp, err := r.Client.Heartbeat(ctx, model.HeartbeatRequest{
			Hostname:     hostname,
			OS:           runtime.GOOS,
			Arch:         runtime.GOARCH,
			Version:      version.Version,
			AllowedCIDRs: r.Config.AllowedCIDRs,
			ActiveRunID:  &curRunID,
			Mode:         "daemon",
		})
		if err != nil {
			if errors.Is(err, client.ErrRevoked) {
				_ = cancelAndWaitActive("sensor credentials revoked")
				return err
			}
			r.Logger.Printf("heartbeat error: %v", err)
			return nil
		}
		paused = resp.Status == "paused"
		if paused && active != nil {
			if jobErr := cancelAndWaitActive("sensor paused from dashboard"); errors.Is(jobErr, client.ErrRevoked) {
				return jobErr
			}
		}
		return nil
	}

	if err := sendHeartbeat(); err != nil {
		return err
	}
	r.Logger.Printf("daemon started (version=%s, allowed_cidrs=%v, heartbeat=%s, poll=%s)",
		version.Version, r.Config.AllowedCIDRs, hbInterval, pollInterval)

	hbTicker := time.NewTicker(hbInterval)
	defer hbTicker.Stop()
	pollTicker := time.NewTicker(pollInterval)
	defer pollTicker.Stop()

	for {
		var activeDone chan error
		if active != nil {
			activeDone = active.done
		}

		select {
		case <-ctx.Done():
			r.Logger.Printf("daemon shutting down")
			_ = cancelAndWaitActive("daemon shutdown")
			return nil

		case jobErr := <-activeDone:
			active = nil
			if errors.Is(jobErr, client.ErrRevoked) {
				return jobErr
			}

		case <-hbTicker.C:
			if err := sendHeartbeat(); err != nil {
				return err
			}

		case <-pollTicker.C:
			inWindow, err := scope.InAnyWindow(r.Config.ScanWindows, nowFn())
			if err != nil {
				r.Logger.Printf("invalid scan_windows config: %v", err)
				continue
			}
			if !inWindow {
				if active != nil {
					if jobErr := cancelAndWaitActive("scan window closed"); errors.Is(jobErr, client.ErrRevoked) {
						return jobErr
					}
				}
				continue
			}
			if paused || active != nil {
				continue
			}

			job, err := r.Client.ClaimJob(ctx)
			if err != nil {
				if errors.Is(err, client.ErrRevoked) {
					return err
				}
				r.Logger.Printf("claim error: %v", err)
				continue
			}
			if job == nil {
				continue
			}

			jobCtx, jobCancel := context.WithCancel(ctx)
			doneCh := make(chan error, 1)
			active = &activeScan{
				runID:  job.RunID,
				cancel: jobCancel,
				done:   doneCh,
			}
			go func(j *model.ClaimedJob, jctx context.Context, jcancel context.CancelFunc, ch chan error) {
				defer jcancel()
				ch <- r.executeJob(ctx, jctx, jcancel, j, nowFn)
			}(job, jobCtx, jobCancel, doneCh)
		}
	}
}

func (r *Runner) executeJob(parentCtx, jobCtx context.Context, jobCancel context.CancelFunc, job *model.ClaimedJob, nowFn func() time.Time) error {
	r.Logger.Printf("claimed run=%s requested_cidrs=%v", job.RunID, job.RequestedCIDRs)

	// Coalesced non-blocking progress reporter: always ships the latest snapshot without stalling workers.
	// POSTs are spaced at least progressMinGap apart so a busy scan never trips the API rate limit
	// (which would delay dashboard cancel signalling).
	progCh := make(chan model.ProgressSnapshot, 1)
	progDone := make(chan struct{})
	engineDone := make(chan struct{})
	var cancelledByDashboard atomic.Bool
	var terminalOnServer atomic.Bool
	var revokedByProgress atomic.Bool
	go func() {
		defer close(progDone)
		var lastSent time.Time
		for snap := range progCh {
			if cancelledByDashboard.Load() || terminalOnServer.Load() || revokedByProgress.Load() || jobCtx.Err() != nil {
				continue
			}
			if wait := r.progressMinGap() - time.Since(lastSent); !lastSent.IsZero() && wait > 0 {
				timer := time.NewTimer(wait)
				select {
				case <-timer.C:
				case <-jobCtx.Done():
				case <-engineDone:
				}
				timer.Stop()
				if jobCtx.Err() != nil {
					continue
				}
				// Prefer any newer snapshot that arrived while waiting.
				select {
				case newer, ok := <-progCh:
					if ok {
						snap = newer
					}
				default:
				}
			}
			lastSent = time.Now()
			reqCtx, reqCancel := context.WithTimeout(jobCtx, 5*time.Second)
			resp, err := r.Client.ReportProgress(reqCtx, job.RunID, snap)
			reqCancel()
			if err != nil {
				if errors.Is(err, client.ErrRevoked) {
					revokedByProgress.Store(true)
					jobCancel()
				}
				continue
			}
			if resp.OK || resp.Status == "" || resp.Status == "running" {
				continue
			}
			r.Logger.Printf("run=%s is %s on the server; aborting scan", job.RunID, resp.Status)
			switch resp.Status {
			case "cancelled":
				cancelledByDashboard.Store(true)
			case "paused":
				// Run is still active server-side; FailRun below records the local abort.
			default:
				// failed / completed / expired: the run is already terminal, so skip FailRun.
				terminalOnServer.Store(true)
			}
			jobCancel()
		}
	}()

	report, err := engine.Run(jobCtx, engine.RunOptions{
		TriggerMode:      "dashboard_queued",
		RequestedCIDRs:   job.RequestedCIDRs,
		Ports:            job.Ports,
		Config:           r.Config,
		AllowLoopback:    r.AllowLoopback,
		NowFunc:          nowFn,
		ProgressInterval: r.ProgressInterval,
		ProgressFn: func(msg string) {
			r.Logger.Printf("run=%s %s", job.RunID, msg)
		},
		SnapshotFn: func(snap model.ProgressSnapshot) {
			select {
			case <-progCh:
			default:
			}
			select {
			case progCh <- snap:
			default:
			}
		},
	})
	close(engineDone)
	close(progCh)
	<-progDone

	if revokedByProgress.Load() {
		return client.ErrRevoked
	}
	if cancelledByDashboard.Load() || terminalOnServer.Load() {
		return nil
	}
	if err != nil {
		msg := fmt.Sprintf("scan refused, cancelled, or failed locally: %v", err)
		r.Logger.Printf("run=%s %s", job.RunID, msg)
		// Use a short-lived context derived from parentCtx (or background if shutting down) to report failure.
		reportCtx, cancel := context.WithTimeout(context.WithoutCancel(parentCtx), 10*time.Second)
		defer cancel()
		if failErr := r.Client.FailRun(reportCtx, job.RunID, msg); failErr != nil {
			r.Logger.Printf("run=%s failed to report error to API: %v", job.RunID, failErr)
			if errors.Is(failErr, client.ErrRevoked) {
				return failErr
			}
		}
		return nil
	}

	if err := r.Client.CompleteRun(parentCtx, job.RunID, report); err != nil {
		r.Logger.Printf("run=%s upload failed: %v", job.RunID, err)
		if errors.Is(err, client.ErrRevoked) {
			return err
		}
		reportCtx, cancel := context.WithTimeout(context.WithoutCancel(parentCtx), 10*time.Second)
		defer cancel()
		_ = r.Client.FailRun(reportCtx, job.RunID, fmt.Sprintf("completed scan upload failed: %v", err))
		return nil
	}
	r.Logger.Printf("run=%s completed: hosts=%d open_ports=%d findings=%d (critical=%d high=%d)",
		job.RunID, report.HostsDiscovered, report.OpenPortsCount,
		report.FindingsSummary.Total, report.FindingsSummary.Critical, report.FindingsSummary.High)
	return nil
}
