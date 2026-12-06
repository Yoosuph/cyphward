package checks

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

// CheckTelnet flags exposed cleartext Telnet (TCP 23) under INT-AD-004.
func CheckTelnet(host, hostname string, port int, banner string) model.Finding {
	return model.Finding{
		CheckID:     "INT-AD-004",
		Category:    model.CategoryRemoteAccess,
		Title:       "Cleartext Telnet Service Exposed",
		Severity:    model.SeverityHigh,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "Telnet transmits administrative credentials and interactive sessions in plaintext over the internal network.",
		Remediation: "Disable Telnet and migrate administrative access to SSHv2 with key-based authentication.",
		Evidence: map[string]any{
			"service": "telnet",
			"banner":  banner,
		},
		Fingerprint: MakeFingerprint("INT-AD-004", host, port, "telnet"),
	}
}

// CheckWinRMHTTP checks port 5985 for unencrypted Windows Remote Management (INT-AD-004).
func CheckWinRMHTTP(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	hostPort := net.JoinHostPort(host, strconv.Itoa(port))
	req := fmt.Sprintf("POST /wsman HTTP/1.1\r\nHost: %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", hostPort)
	if _, err := conn.Write([]byte(req)); err != nil {
		return nil
	}

	// Read only HTTP status line + headers up to blank line so keep-alive servers never stall ReadTimeout.
	r := bufio.NewReader(io.LimitReader(conn, 4096))
	statusLine, err := r.ReadString('\n')
	if err != nil || !strings.HasPrefix(statusLine, "HTTP/1.") {
		return nil
	}
	var hdrBuf strings.Builder
	for i := 0; i < 32; i++ {
		line, err := r.ReadString('\n')
		if err != nil || strings.TrimSpace(line) == "" {
			break
		}
		hdrBuf.WriteString(strings.ToLower(line))
	}
	headers := hdrBuf.String()
	if !strings.Contains(headers, "microsoft-httpapi") && !strings.Contains(headers, "www-authenticate:") {
		return nil
	}
	return &model.Finding{
		CheckID:     "INT-AD-004",
		Category:    model.CategoryRemoteAccess,
		Title:       "Unencrypted HTTP WinRM Endpoint Exposed",
		Severity:    model.SeverityMedium,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "Windows Remote Management (WinRM) is listening over unencrypted HTTP (port 5985). If Basic authentication or unencrypted SOAP traffic is enabled, administrative sessions can be intercepted or relayed.",
		Remediation: "Configure WinRM over HTTPS (port 5986) with a valid internal PKI certificate, disable AllowUnencrypted, and restrict WinRM access via Windows Firewall.",
		Evidence: map[string]any{
			"service":     "winrm-http",
			"http_status": sanitizeBanner(statusLine),
		},
		Fingerprint: MakeFingerprint("INT-AD-004", host, port, "winrm-http"),
	}
}

// CheckVNC inspects RFB security handshake on TCP 5900 per RFC 6143 §7.1.1 to detect unauthenticated VNC (INT-AD-004).
func CheckVNC(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	reader := bufio.NewReader(io.LimitReader(conn, 1024))
	greeting, err := reader.ReadString('\n')
	if err != nil || !strings.HasPrefix(greeting, "RFB ") {
		return nil
	}
	greeting = strings.TrimSpace(greeting)
	major, minor, ok := parseRFBVersion(greeting)
	if !ok || major < 3 {
		return nil
	}

	// RFC 6143 §7.1.1: never negotiate a version higher than the server offered;
	// treat 3.3–3.6 as 3.3 (single 4-byte uint32 security type); cap 4.x+ at 3.8.
	var clientVer string
	useLegacy33 := major == 3 && minor < 7
	switch {
	case useLegacy33:
		clientVer = "RFB 003.003\n"
	case major == 3 && minor == 7:
		clientVer = "RFB 003.007\n"
	default:
		clientVer = "RFB 003.008\n"
	}
	if _, err := conn.Write([]byte(clientVer)); err != nil {
		return nil
	}

	noneAllowed := false
	if useLegacy33 {
		var secType uint32
		if err := binary.Read(reader, binary.BigEndian, &secType); err != nil {
			return nil
		}
		noneAllowed = secType == 1
	} else {
		countByte, err := reader.ReadByte()
		if err != nil || countByte == 0 || countByte > 32 {
			return nil
		}
		secTypes := make([]byte, int(countByte))
		if _, err := io.ReadFull(reader, secTypes); err != nil {
			return nil
		}
		for _, t := range secTypes {
			if t == 1 { // RFB Security Type 1 = None (no authentication)
				noneAllowed = true
				break
			}
		}
	}

	if !noneAllowed {
		return nil
	}
	return &model.Finding{
		CheckID:     "INT-AD-004",
		Category:    model.CategoryRemoteAccess,
		Title:       "Unauthenticated VNC Remote Desktop Exposed",
		Severity:    model.SeverityCritical,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "The VNC server advertises RFB security type 1 (None), allowing anyone on the internal network to view and control the host desktop without authentication.",
		Remediation: "Disable unauthenticated VNC access immediately, require strong authentication with TLS/SSH tunneling, and restrict port 5900 to management subnets.",
		Evidence: map[string]any{
			"service":       "vnc",
			"rfb_version":   greeting,
			"security_none": true,
		},
		Fingerprint: MakeFingerprint("INT-AD-004", host, port, "vnc-noauth"),
	}
}

func parseRFBVersion(greeting string) (int, int, bool) {
	// Expected format: "RFB 003.008"
	if len(greeting) < 11 || !strings.HasPrefix(greeting, "RFB ") || greeting[7] != '.' {
		return 0, 0, false
	}
	maj, err1 := strconv.Atoi(greeting[4:7])
	min, err2 := strconv.Atoi(greeting[8:11])
	if err1 != nil || err2 != nil {
		return 0, 0, false
	}
	return maj, min, true
}

// CheckRDPNLA probes RDP X.224 Connection Request with PROTOCOL_RDP (0x00) and, if SSL is required,
// retries with PROTOCOL_SSL (0x01) to detect both legacy-RDP and TLS-without-NLA servers (INT-AD-004).
func CheckRDPNLA(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	res := probeRDPProtocol(ctx, host, port, 0x00000000, cfg)
	if res.failureCode == 0x00000001 { // SSL_REQUIRED_BY_SERVER -> test TLS without NLA (CredSSP)
		res = probeRDPProtocol(ctx, host, port, 0x00000001, cfg)
	}
	if !res.conclusive || res.nlaRequired {
		return nil
	}
	return &model.Finding{
		CheckID:     "INT-AD-004",
		Category:    model.CategoryRemoteAccess,
		Title:       "RDP Network Level Authentication (NLA) Not Enforced",
		Severity:    model.SeverityHigh,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "The Remote Desktop (RDP) service accepted a connection negotiation without requiring Network Level Authentication (CredSSP). This increases exposure to pre-authentication RDP vulnerabilities and credential harvesting.",
		Remediation: "Enable 'Require user authentication for remote connections by using Network Level Authentication' via Group Policy and restrict RDP (3389) to jump hosts or VPN subnets.",
		Evidence: map[string]any{
			"service":           "rdp",
			"nla_required":      false,
			"selected_protocol": fmt.Sprintf("0x%08x", res.selectedProtocol),
		},
		Fingerprint: MakeFingerprint("INT-AD-004", host, port, "rdp-no-nla"),
	}
}

type rdpProbeResult struct {
	conclusive       bool
	nlaRequired      bool
	selectedProtocol uint32
	failureCode      uint32
}

func probeRDPProtocol(ctx context.Context, host string, port int, requestedProto uint32, cfg ProbeConfig) rdpProbeResult {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return rdpProbeResult{}
	}
	defer conn.Close()

	// TPKT (4) + X.224 CR (7) + RDP_NEG_REQ (8) = 19 bytes
	pkt := []byte{
		0x03, 0x00, 0x00, 0x13, // TPKT v3, len=19
		0x0e,       // X.224 length indicator (14)
		0xe0,       // CR TPDU
		0x00, 0x00, // DST-REF
		0x00, 0x00, // SRC-REF
		0x00,       // Class 0
		0x01,       // TYPE_RDP_NEG_REQ
		0x00,       // flags
		0x08, 0x00, // length = 8
		0x00, 0x00, 0x00, 0x00,
	}
	binary.LittleEndian.PutUint32(pkt[15:19], requestedProto)
	if _, err := conn.Write(pkt); err != nil {
		return rdpProbeResult{}
	}

	hdr := make([]byte, 4)
	if _, err := io.ReadFull(conn, hdr); err != nil || hdr[0] != 0x03 {
		return rdpProbeResult{}
	}
	totalLen := int(binary.BigEndian.Uint16(hdr[2:4]))
	if totalLen < 11 || totalLen > 1024 {
		return rdpProbeResult{}
	}
	body := make([]byte, totalLen-4)
	if _, err := io.ReadFull(conn, body); err != nil {
		return rdpProbeResult{}
	}
	// Validate X.224 Connection Confirm (0xd0) and length indicator matches remaining body.
	if len(body) < 7 || body[1] != 0xd0 || int(body[0]) != len(body)-1 {
		return rdpProbeResult{}
	}
	// Bare X.224 CC without RDP_NEG block (only valid if PROTOCOL_RDP was requested and accepted by legacy RDP).
	if len(body) == 7 {
		if requestedProto == 0x00000000 {
			return rdpProbeResult{conclusive: true, nlaRequired: false, selectedProtocol: 0}
		}
		return rdpProbeResult{}
	}
	if len(body) < 15 || binary.LittleEndian.Uint16(body[9:11]) != 8 {
		return rdpProbeResult{}
	}
	negType := body[7]
	code := binary.LittleEndian.Uint32(body[11:15])
	switch negType {
	case 0x03: // TYPE_RDP_NEG_FAILURE
		// 0x05 = HYBRID_REQUIRED_BY_SERVER, 0x06 = SSL_WITH_USER_AUTH_REQUIRED_BY_SERVER
		if code == 0x00000005 || code == 0x00000006 {
			return rdpProbeResult{conclusive: true, nlaRequired: true, failureCode: code}
		}
		return rdpProbeResult{conclusive: false, failureCode: code}
	case 0x02: // TYPE_RDP_NEG_RSP
		// 0x02 = PROTOCOL_HYBRID (CredSSP), 0x08 = PROTOCOL_HYBRID_EX
		return rdpProbeResult{
			conclusive:       true,
			nlaRequired:      (code & 0x0000000A) != 0,
			selectedProtocol: code,
		}
	default:
		return rdpProbeResult{}
	}
}
