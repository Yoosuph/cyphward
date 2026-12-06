package checks

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func httpGetBounded(ctx context.Context, rawURL string, cfg ProbeConfig, maxBytes int64) ([]byte, int, error) {
	if cfg.Limiter != nil {
		if err := cfg.Limiter.Wait(ctx); err != nil {
			return nil, 0, err
		}
	}
	transport := &http.Transport{
		DialContext: (&net.Dialer{Timeout: cfg.ConnectTimeout}).DialContext,
		TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true, // Internal services frequently use private CAs.
			MinVersion:         tls.VersionTLS10,
		},
		DisableKeepAlives: true,
	}
	defer transport.CloseIdleConnections()

	client := &http.Client{
		Transport: transport,
		Timeout:   cfg.ConnectTimeout + cfg.ReadTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("User-Agent", "Cyphward-Network-Sensor/1.0")
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	return body, resp.StatusCode, nil
}

// CheckAdminPanels sends safe read-only GET probes for high-signal unauthenticated internal admin panels (INT-SVC-006).
func CheckAdminPanels(ctx context.Context, host, hostname string, port int, useTLS bool, cfg ProbeConfig) []model.Finding {
	scheme := "http"
	if useTLS {
		scheme = "https"
	}
	base := fmt.Sprintf("%s://%s", scheme, net.JoinHostPort(host, strconv.Itoa(port)))

	type probeSpec struct {
		id          string
		path        string
		title       string
		severity    string
		description string
		remediation string
		match       func(status int, body []byte) bool
	}

	specs := []probeSpec{
		{
			id:          "spring-actuator-env",
			path:        "/actuator/env",
			title:       "Unauthenticated Spring Boot Actuator /actuator/env Exposed",
			severity:    model.SeverityCritical,
			description: "Spring Boot Actuator's /actuator/env endpoint returned application environment properties without authentication, often disclosing database passwords and API secrets.",
			remediation: "Restrict Spring Boot Actuator endpoints to localhost or require authentication, and expose only /actuator/health in production.",
			match: func(status int, body []byte) bool {
				if status != http.StatusOK {
					return false
				}
				var obj map[string]any
				if err := json.Unmarshal(body, &obj); err != nil {
					return false
				}
				_, hasPS := obj["propertySources"]
				_, hasAP := obj["activeProfiles"]
				return hasPS && hasAP
			},
		},
		{
			id:          "jenkins-unauth",
			path:        "/api/json",
			title:       "Unauthenticated Jenkins API Exposed",
			severity:    model.SeverityHigh,
			description: "The Jenkins JSON API responded without requiring authentication, exposing build jobs and potentially allowing unauthorized job execution or secret extraction.",
			remediation: "Enable Jenkins Matrix/Role-based authorization, disable anonymous read access, and place Jenkins behind SSO.",
			match: func(status int, body []byte) bool {
				if status != http.StatusOK {
					return false
				}
				var obj map[string]any
				if err := json.Unmarshal(body, &obj); err != nil {
					return false
				}
				cls, _ := obj["_class"].(string)
				_, hasJobs := obj["jobs"]
				return cls == "hudson.model.Hudson" && hasJobs
			},
		},
		{
			id:          "grafana-anon",
			path:        "/api/org",
			title:       "Unauthenticated Grafana Organization API Exposed",
			severity:    model.SeverityHigh,
			description: "Grafana returned organization metadata from /api/org without authentication (anonymous access enabled).",
			remediation: "Set [auth.anonymous] enabled = false in grafana.ini and require authenticated logins.",
			match: func(status int, body []byte) bool {
				if status != http.StatusOK {
					return false
				}
				// Require Grafana-specific /api/org schema (id, name, address.{address1,zipCode}).
				var obj map[string]any
				if err := json.Unmarshal(body, &obj); err != nil {
					return false
				}
				if _, ok := obj["id"].(float64); !ok {
					return false
				}
				if name, ok := obj["name"].(string); !ok || name == "" {
					return false
				}
				addr, ok := obj["address"].(map[string]any)
				if !ok {
					return false
				}
				_, hasAddr1 := addr["address1"]
				_, hasZip := addr["zipCode"]
				return hasAddr1 && hasZip
			},
		},
		{
			id:          "tomcat-manager",
			path:        "/manager/html",
			title:       "Unauthenticated Apache Tomcat Manager Exposed",
			severity:    model.SeverityCritical,
			description: "Apache Tomcat's Web Application Manager (/manager/html) returned HTTP 200 without authentication, permitting arbitrary WAR deployment and remote code execution.",
			remediation: "Require strong authentication for /manager/html, restrict access to localhost via RemoteAddrValve, or remove the manager webapp in production.",
			match: func(status int, body []byte) bool {
				return status == http.StatusOK && strings.Contains(string(body), "Tomcat Web Application Manager")
			},
		},
		{
			id:          "phpmyadmin-exposed",
			path:        "/phpmyadmin/",
			title:       "Internal phpMyAdmin Panel Exposed",
			severity:    model.SeverityMedium,
			description: "A phpMyAdmin database management interface is directly reachable on the internal network.",
			remediation: "Restrict phpMyAdmin to dedicated bastion/admin subnets, enforce HTTPS, and place it behind SSO or VPN authentication.",
			match: func(status int, body []byte) bool {
				s := string(body)
				return status == http.StatusOK && strings.Contains(s, "phpMyAdmin") && strings.Contains(s, "pma_username")
			},
		},
	}

	var findings []model.Finding
	for _, sp := range specs {
		body, status, err := httpGetBounded(ctx, base+sp.path, cfg, 32768)
		if err != nil {
			continue
		}
		if sp.match(status, body) {
			findings = append(findings, model.Finding{
				CheckID:     "INT-SVC-006",
				Category:    model.CategoryExposedServices,
				Title:       sp.title,
				Severity:    sp.severity,
				HostIP:      host,
				Hostname:    hostname,
				Port:        port,
				Protocol:    "tcp",
				Description: sp.description,
				Remediation: sp.remediation,
				Evidence: map[string]any{
					"panel":       sp.id,
					"url":         base + sp.path,
					"http_status": status,
				},
				Fingerprint: MakeFingerprint("INT-SVC-006", host, port, sp.id),
			})
		}
	}
	return findings
}
