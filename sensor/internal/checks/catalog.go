package checks

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
	"github.com/Yoosuph/cyphward/sensor/internal/scope"
)

// CheckMeta describes a built-in v1 check for `cyphward-sensor version` and validation.
type CheckMeta struct {
	ID       string `json:"id"`
	Category string `json:"category"`
	Name     string `json:"name"`
	Severity string `json:"severity"`
}

// Catalog lists every check implemented in cyphward-sensor v1.
var Catalog = []CheckMeta{
	{ID: "INT-AD-001", Category: model.CategoryActiveDirectory, Name: "SMBv1 Protocol Enabled", Severity: model.SeverityCritical},
	{ID: "INT-AD-002", Category: model.CategoryActiveDirectory, Name: "SMB Signing Not Required", Severity: model.SeverityHigh},
	{ID: "INT-AD-003", Category: model.CategoryActiveDirectory, Name: "Anonymous or Cleartext LDAP Exposure", Severity: model.SeverityHigh},
	{ID: "INT-AD-004", Category: model.CategoryRemoteAccess, Name: "Insecure Remote Administration (Telnet/WinRM/VNC/RDP-NLA)", Severity: model.SeverityHigh},
	{ID: "INT-SVC-001", Category: model.CategoryExposedServices, Name: "Unauthenticated Redis", Severity: model.SeverityCritical},
	{ID: "INT-SVC-002", Category: model.CategoryExposedServices, Name: "Unauthenticated Docker Daemon API", Severity: model.SeverityCritical},
	{ID: "INT-SVC-003", Category: model.CategoryExposedServices, Name: "Unauthenticated MongoDB", Severity: model.SeverityCritical},
	{ID: "INT-SVC-004", Category: model.CategoryExposedServices, Name: "Unauthenticated Elasticsearch / OpenSearch", Severity: model.SeverityHigh},
	{ID: "INT-SVC-005", Category: model.CategoryExposedServices, Name: "Unauthenticated Memcached", Severity: model.SeverityHigh},
	{ID: "INT-SVC-006", Category: model.CategoryExposedServices, Name: "Exposed Internal Admin Panels", Severity: model.SeverityHigh},
	{ID: "INT-SVC-007", Category: model.CategoryExposedServices, Name: "Cleartext or Anonymous FTP", Severity: model.SeverityHigh},
	{ID: "INT-TLS-001", Category: model.CategoryInternalTLS, Name: "Weak Internal TLS or Expired Certificate", Severity: model.SeverityHigh},
}

// DefaultPorts is the curated enterprise TCP connect discovery set (35 high-signal ports).
var DefaultPorts = []int{
	21, 22, 23, 25, 53,
	80, 88, 110, 135, 139, 143,
	389, 443, 445, 464, 636,
	1433, 1521, 2375, 2376,
	3268, 3269, 3306, 3389,
	5432, 5900, 5985, 5986,
	6379, 8080, 8443, 9000,
	9200, 11211, 27017,
}

var portServiceNames = map[int]string{
	21:    "ftp",
	22:    "ssh",
	23:    "telnet",
	25:    "smtp",
	53:    "dns",
	80:    "http",
	88:    "kerberos",
	110:   "pop3",
	135:   "msrpc",
	139:   "netbios-ssn",
	143:   "imap",
	389:   "ldap",
	443:   "https",
	445:   "smb",
	464:   "kpasswd",
	636:   "ldaps",
	1433:  "mssql",
	1521:  "oracle",
	2375:  "docker-api",
	2376:  "docker-tls",
	3268:  "ldap-gc",
	3269:  "ldaps-gc",
	3306:  "mysql",
	3389:  "rdp",
	5432:  "postgresql",
	5900:  "vnc",
	5985:  "winrm-http",
	5986:  "winrm-https",
	6379:  "redis",
	8080:  "http-alt",
	8443:  "https-alt",
	9000:  "http-admin",
	9200:  "elasticsearch",
	11211: "memcached",
	27017: "mongodb",
}

// ServiceName returns a canonical service label for a TCP port.
func ServiceName(port int) string {
	if name, ok := portServiceNames[port]; ok {
		return name
	}
	return fmt.Sprintf("tcp-%d", port)
}

// ProbeConfig controls timeouts and pacing shared across all network checks.
type ProbeConfig struct {
	ConnectTimeout time.Duration
	ReadTimeout    time.Duration
	Limiter        *scope.RateLimiter
}

// MakeFingerprint generates a stable deduplication fingerprint for a finding.
func MakeFingerprint(checkID, hostIP string, port int, discriminator string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%s|%d|%s", checkID, hostIP, port, discriminator)))
	return hex.EncodeToString(sum[:16])
}
