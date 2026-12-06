package checks

import (
	"context"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net/netip"
	"strings"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func allAuditCipherSuites() []uint16 {
	var ids []uint16
	for _, cs := range tls.CipherSuites() {
		ids = append(ids, cs.ID)
	}
	for _, cs := range tls.InsecureCipherSuites() {
		ids = append(ids, cs.ID)
	}
	return ids
}

func validSNIName(hostname string) string {
	h := strings.TrimSpace(strings.TrimSuffix(hostname, "."))
	if h == "" {
		return ""
	}
	if _, err := netip.ParseAddr(h); err == nil {
		return "" // RFC 6066 forbids IP literals in SNI
	}
	return h
}

// CheckInternalTLS checks internal TLS endpoints (443, 636, 5986, 8443) for deprecated TLS 1.0/1.1,
// expired certificates, weak RSA keys (<2048 bits), or SHA-1/MD5 signatures (INT-TLS-001).
func CheckInternalTLS(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) []model.Finding {
	sni := validSNIName(hostname)
	ciphers := allAuditCipherSuites()

	// Perform normal handshake first so non-TLS ports don't waste 2 extra legacy probes.
	cert, negotiated, ok := fetchLeafCert(ctx, host, sni, port, ciphers, cfg)
	if !ok {
		return nil
	}

	var legacyVersions []string
	if acceptsTLSVersion(ctx, host, sni, port, tls.VersionTLS10, ciphers, cfg) {
		legacyVersions = append(legacyVersions, "TLS 1.0")
	}
	if acceptsTLSVersion(ctx, host, sni, port, tls.VersionTLS11, ciphers, cfg) {
		legacyVersions = append(legacyVersions, "TLS 1.1")
	}

	var findings []model.Finding
	if len(legacyVersions) > 0 {
		findings = append(findings, model.Finding{
			CheckID:     "INT-TLS-001",
			Category:    model.CategoryInternalTLS,
			Title:       "Deprecated TLS Protocol Accepted on Internal Service",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("The internal TLS endpoint accepts deprecated protocol version(s): %s.", strings.Join(legacyVersions, ", ")),
			Remediation: "Disable TLS 1.0 and TLS 1.1 on the service or Windows SCHANNEL registry and enforce TLS 1.2 or TLS 1.3.",
			Evidence: map[string]any{
				"accepted_legacy_versions": legacyVersions,
				"default_negotiated":       tlsVersionName(negotiated),
			},
			Fingerprint: MakeFingerprint("INT-TLS-001", host, port, "legacy-tls"),
		})
	}

	if cert == nil {
		return findings
	}

	now := time.Now().UTC()
	if now.After(cert.NotAfter) {
		findings = append(findings, model.Finding{
			CheckID:     "INT-TLS-001",
			Category:    model.CategoryInternalTLS,
			Title:       "Expired TLS Certificate on Internal Service",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("The TLS certificate (subject %q) expired on %s.", sanitizeBanner(cert.Subject.CommonName), cert.NotAfter.UTC().Format(time.RFC3339)),
			Remediation: "Renew and deploy a valid internal CA or ACME certificate and automate certificate rotation.",
			Evidence: map[string]any{
				"subject":   sanitizeBanner(cert.Subject.CommonName),
				"not_after": cert.NotAfter.UTC().Format(time.RFC3339),
				"expired":   true,
			},
			Fingerprint: MakeFingerprint("INT-TLS-001", host, port, "expired-cert"),
		})
	}

	if pub, isRSA := cert.PublicKey.(*rsa.PublicKey); isRSA && pub.N.BitLen() < 2048 {
		findings = append(findings, model.Finding{
			CheckID:     "INT-TLS-001",
			Category:    model.CategoryInternalTLS,
			Title:       "Weak RSA Key Size on Internal TLS Certificate",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("The internal TLS certificate uses a %d-bit RSA key (below the 2048-bit minimum).", pub.N.BitLen()),
			Remediation: "Reissue the certificate with at least a 2048-bit RSA or 256-bit ECDSA (P-256) key.",
			Evidence: map[string]any{
				"subject":      sanitizeBanner(cert.Subject.CommonName),
				"rsa_key_bits": pub.N.BitLen(),
			},
			Fingerprint: MakeFingerprint("INT-TLS-001", host, port, "weak-rsa"),
		})
	}

	if isWeakSignatureAlg(cert.SignatureAlgorithm) {
		findings = append(findings, model.Finding{
			CheckID:     "INT-TLS-001",
			Category:    model.CategoryInternalTLS,
			Title:       "Weak Certificate Signature Algorithm (MD5/SHA-1)",
			Severity:    model.SeverityMedium,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("The internal TLS certificate is signed with deprecated algorithm %s.", cert.SignatureAlgorithm.String()),
			Remediation: "Reissue the certificate signed with SHA-256 or stronger.",
			Evidence: map[string]any{
				"subject":             sanitizeBanner(cert.Subject.CommonName),
				"signature_algorithm": cert.SignatureAlgorithm.String(),
			},
			Fingerprint: MakeFingerprint("INT-TLS-001", host, port, "weak-sig"),
		})
	}

	return findings
}

func acceptsTLSVersion(ctx context.Context, host, sni string, port int, ver uint16, ciphers []uint16, cfg ProbeConfig) bool {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return false
	}
	defer conn.Close()

	tlsConn := tls.Client(conn, &tls.Config{
		InsecureSkipVerify: true,
		ServerName:         sni,
		MinVersion:         ver,
		MaxVersion:         ver,
		CipherSuites:       ciphers,
	})
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		return false
	}
	return tlsConn.ConnectionState().Version == ver
}

func fetchLeafCert(ctx context.Context, host, sni string, port int, ciphers []uint16, cfg ProbeConfig) (*x509.Certificate, uint16, bool) {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil, 0, false
	}
	defer conn.Close()

	tlsConn := tls.Client(conn, &tls.Config{
		InsecureSkipVerify: true,
		ServerName:         sni,
		MinVersion:         tls.VersionTLS10,
		CipherSuites:       ciphers,
	})
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		return nil, 0, false
	}
	state := tlsConn.ConnectionState()
	if len(state.PeerCertificates) == 0 {
		return nil, state.Version, true
	}
	return state.PeerCertificates[0], state.Version, true
}

func isWeakSignatureAlg(alg x509.SignatureAlgorithm) bool {
	switch alg {
	case x509.MD2WithRSA, x509.MD5WithRSA, x509.SHA1WithRSA, x509.DSAWithSHA1, x509.ECDSAWithSHA1:
		return true
	default:
		return false
	}
}

func tlsVersionName(v uint16) string {
	switch v {
	case tls.VersionTLS10:
		return "TLS 1.0"
	case tls.VersionTLS11:
		return "TLS 1.1"
	case tls.VersionTLS12:
		return "TLS 1.2"
	case tls.VersionTLS13:
		return "TLS 1.3"
	default:
		return fmt.Sprintf("0x%04x", v)
	}
}
