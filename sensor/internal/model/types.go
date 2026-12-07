package model

import "time"

// Severity levels accepted by Cyphward Core API.
const (
	SeverityCritical = "critical"
	SeverityHigh     = "high"
	SeverityMedium   = "medium"
	SeverityLow      = "low"
	SeverityInfo     = "info"
)

// Finding categories matching the Network Scanner dashboard filters.
const (
	CategoryActiveDirectory = "active_directory"
	CategoryExposedServices = "exposed_services"
	CategoryRemoteAccess    = "remote_access"
	CategoryInternalTLS     = "internal_tls"
)

// PortResult describes a single discovered open TCP port on an internal host.
type PortResult struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
	Service  string `json:"service"`
	Banner   string `json:"banner,omitempty"`
}

// HostResult summarizes a reachable host found during a scan.
type HostResult struct {
	IP        string       `json:"ip"`
	Hostname  string       `json:"hostname,omitempty"`
	OpenPorts []PortResult `json:"open_ports"`
}

// Finding is a verified, deduplicable internal network security finding.
type Finding struct {
	CheckID     string         `json:"check_id"`
	Category    string         `json:"category"`
	Title       string         `json:"title"`
	Severity    string         `json:"severity"`
	HostIP      string         `json:"host_ip"`
	Hostname    string         `json:"hostname,omitempty"`
	Port        int            `json:"port"`
	Protocol    string         `json:"protocol"`
	Description string         `json:"description"`
	Remediation string         `json:"remediation"`
	Evidence    map[string]any `json:"evidence"`
	Fingerprint string         `json:"fingerprint"`
}

// FindingsSummary counts findings by severity.
type FindingsSummary struct {
	Critical int `json:"critical"`
	High     int `json:"high"`
	Medium   int `json:"medium"`
	Low      int `json:"low"`
	Info     int `json:"info"`
	Total    int `json:"total"`
}

// ScanReport is the full output of a sensor run (saved locally and/or uploaded to Cyphward).
type ScanReport struct {
	ClientRunID     string          `json:"client_run_id"`
	SensorVersion   string          `json:"sensor_version"`
	TriggerMode     string          `json:"trigger_mode"`
	RequestedCIDRs  []string        `json:"requested_cidrs"`
	EffectiveCIDRs  []string        `json:"effective_cidrs"`
	ExcludedCIDRs   []string        `json:"excluded_cidrs,omitempty"`
	EffectivePorts  []int           `json:"effective_ports,omitempty"`
	StartedAt       time.Time       `json:"started_at"`
	CompletedAt     time.Time       `json:"completed_at"`
	HostsTargeted   int             `json:"hosts_targeted"`
	HostsDiscovered               int             `json:"hosts_discovered"`
	OpenPortsCount                int             `json:"open_ports_count"`
	Truncated                     bool            `json:"truncated,omitempty"`
	TotalFindingsBeforeTruncation int             `json:"total_findings_before_truncation,omitempty"`
	FindingsSummary               FindingsSummary `json:"findings_summary"`
	Hosts           []HostResult    `json:"hosts"`
	Findings        []Finding       `json:"findings"`
}

// EnrollRequest exchanges a single-use dashboard token for a scoped sensor API key.
type EnrollRequest struct {
	Token        string   `json:"token"`
	Name         string   `json:"name,omitempty"`
	Hostname     string   `json:"hostname"`
	OS           string   `json:"os"`
	Arch         string   `json:"arch"`
	Version      string   `json:"sensor_version"`
	AllowedCIDRs []string `json:"allowed_cidrs,omitempty"`
}

// EnrollResponse carries the newly issued sensor credentials.
type EnrollResponse struct {
	SensorID string `json:"sensor_id"`
	OrgID    string `json:"org_id"`
	Name     string `json:"name"`
	APIKey   string `json:"api_key"`
}

// HeartbeatRequest reports sensor liveness and locally configured scope summary.
type HeartbeatRequest struct {
	Hostname     string   `json:"hostname"`
	OS           string   `json:"os"`
	Arch         string   `json:"arch"`
	Version      string   `json:"sensor_version"`
	AllowedCIDRs []string `json:"allowed_cidrs"`
	ActiveRunID  *string  `json:"active_run_id,omitempty"`
	Mode         string   `json:"mode,omitempty"`
}

// HeartbeatResponse carries desired status from Cyphward Core.
type HeartbeatResponse struct {
	Status string `json:"status"`
}

// ClaimedJob represents a scan run queued from the Cyphward dashboard for daemon mode.
type ClaimedJob struct {
	RunID          string   `json:"run_id"`
	RequestedCIDRs []string `json:"requested_cidrs"`
	Ports          []int    `json:"ports,omitempty"`
}

// ClaimResponse is returned by POST /api/v1/network-scanner/sensor/claim.
type ClaimResponse struct {
	Job *ClaimedJob `json:"job"`
}

// RunFailureRequest reports a failed daemon scan back to Cyphward Core.
type RunFailureRequest struct {
	ErrorMessage string `json:"error_message"`
}
