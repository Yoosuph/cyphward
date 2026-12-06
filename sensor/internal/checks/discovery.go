package checks

import (
	"context"
	"fmt"
	"net"
	"strings"
	"time"
	"unicode"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

var bannerPorts = map[int]bool{
	21: true, 22: true, 23: true, 25: true, 110: true, 143: true, 5900: true,
}

type ctxBoundConn struct {
	net.Conn
	stop func() bool
}

func (c *ctxBoundConn) Close() error {
	if c.stop != nil {
		c.stop()
	}
	return c.Conn.Close()
}

// ProbeTCPPort checks whether host:port accepts a standard TCP connect (no raw sockets).
// For banner-first protocols it briefly reads up to 256 bytes of passive greeting.
func ProbeTCPPort(ctx context.Context, host string, port int, cfg ProbeConfig) (model.PortResult, bool) {
	if cfg.Limiter != nil {
		if err := cfg.Limiter.Wait(ctx); err != nil {
			return model.PortResult{}, false
		}
	}
	dialer := &net.Dialer{Timeout: cfg.ConnectTimeout}
	addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))
	rawConn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return model.PortResult{}, false
	}
	stop := context.AfterFunc(ctx, func() { _ = rawConn.SetDeadline(time.Now()) })
	conn := &ctxBoundConn{Conn: rawConn, stop: stop}
	defer conn.Close()

	res := model.PortResult{
		Port:     port,
		Protocol: "tcp",
		Service:  ServiceName(port),
	}

	if bannerPorts[port] {
		bannerTimeout := 600 * time.Millisecond
		if cfg.ReadTimeout > 0 && cfg.ReadTimeout < bannerTimeout {
			bannerTimeout = cfg.ReadTimeout
		}
		_ = conn.SetReadDeadline(time.Now().Add(bannerTimeout))
		buf := make([]byte, 256)
		n, _ := conn.Read(buf)
		if n > 0 {
			res.Banner = SanitizeText(string(buf[:n]), 180)
		}
	}
	return res, true
}

func dialBounded(ctx context.Context, host string, port int, cfg ProbeConfig) (net.Conn, error) {
	if cfg.Limiter != nil {
		if err := cfg.Limiter.Wait(ctx); err != nil {
			return nil, err
		}
	}
	dialer := &net.Dialer{Timeout: cfg.ConnectTimeout}
	rawConn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, fmt.Sprintf("%d", port)))
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(cfg.ReadTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = rawConn.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { _ = rawConn.SetDeadline(time.Now()) })
	return &ctxBoundConn{Conn: rawConn, stop: stop}, nil
}

// SanitizeText strips non-printable/control characters and caps length for safe JSON/terminal output.
func SanitizeText(raw string, maxLen int) string {
	var b strings.Builder
	for _, r := range raw {
		if b.Len() >= maxLen {
			break
		}
		if r == '\r' || r == '\n' || r == '\t' {
			b.WriteByte(' ')
		} else if unicode.IsPrint(r) && r < 127 {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(b.String())
}

func sanitizeBanner(raw string) string {
	return SanitizeText(raw, 180)
}
