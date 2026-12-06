package checks

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"io"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

// CheckSMB runs unauthenticated SMBv1 (INT-AD-001) and SMB2/3 signing (INT-AD-002) checks on TCP 445.
func CheckSMB(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) []model.Finding {
	var findings []model.Finding

	if accepted, err := probeSMBv1(ctx, host, port, cfg); err == nil && accepted {
		findings = append(findings, model.Finding{
			CheckID:     "INT-AD-001",
			Category:    model.CategoryActiveDirectory,
			Title:       "SMBv1 Protocol Enabled",
			Severity:    model.SeverityCritical,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: "The host accepted an SMBv1 (NT LM 0.12) protocol negotiation. SMBv1 is deprecated and exposed to wormable remote code execution flaws such as EternalBlue.",
			Remediation: "Disable SMBv1 across Windows servers/workstations (Set-SmbServerConfiguration -EnableSMB1Protocol $false) and Samba (server min protocol = SMB2_10).",
			Evidence: map[string]any{
				"dialect_offered": "NT LM 0.12",
				"smbv1_accepted":  true,
			},
			Fingerprint: MakeFingerprint("INT-AD-001", host, port, "smbv1"),
		})
	}

	if res, ok := probeSMB2Signing(ctx, host, port, cfg); ok && !res.signingRequired {
		findings = append(findings, model.Finding{
			CheckID:     "INT-AD-002",
			Category:    model.CategoryActiveDirectory,
			Title:       "SMB Signing Not Required",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("The SMB server (%s) does not require message signing (SecurityMode=0x%04x). Attackers on the internal network can perform NTLM relay attacks for lateral movement.", res.dialectName, res.securityMode),
			Remediation: "Enforce SMB signing via Group Policy ('Microsoft network server: Digitally sign communications (always)') or Samba 'server signing = mandatory'.",
			Evidence: map[string]any{
				"dialect":          res.dialectName,
				"security_mode":    fmt.Sprintf("0x%04x", res.securityMode),
				"signing_enabled":  res.signingEnabled,
				"signing_required": res.signingRequired,
			},
			Fingerprint: MakeFingerprint("INT-AD-002", host, port, "smb-signing"),
		})
	}

	return findings
}

func buildSMBv1Negotiate() []byte {
	// 32-byte SMB1 header + 1-byte WordCount + 2-byte ByteCount + 12-byte dialect ("\x02NT LM 0.12\x00")
	dialect := []byte("\x02NT LM 0.12\x00")
	smb := make([]byte, 32+1+2+len(dialect))
	copy(smb[0:4], []byte{0xff, 'S', 'M', 'B'})
	smb[4] = 0x72 // SMB_COM_NEGOTIATE
	smb[9] = 0x18 // Flags: canonicalized paths + case-insensitive
	binary.LittleEndian.PutUint16(smb[10:12], 0xc853)
	binary.LittleEndian.PutUint16(smb[26:28], 0xfeff) // PID
	binary.LittleEndian.PutUint16(smb[30:32], 1)      // MID
	smb[32] = 0                                       // WordCount
	binary.LittleEndian.PutUint16(smb[33:35], uint16(len(dialect)))
	copy(smb[35:], dialect)
	return wrapNetBIOS(smb)
}

func probeSMBv1(ctx context.Context, host string, port int, cfg ProbeConfig) (bool, error) {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return false, err
	}
	defer conn.Close()

	if _, err := conn.Write(buildSMBv1Negotiate()); err != nil {
		return false, err
	}
	payload, err := readNetBIOSMessage(conn, 4096)
	if err != nil || len(payload) < 35 {
		return false, err
	}
	if !bytes.Equal(payload[0:4], []byte{0xff, 'S', 'M', 'B'}) {
		return false, nil
	}
	if payload[4] != 0x72 || (payload[9]&0x80) == 0 { // Must be SMB_COM_NEGOTIATE with SMB_FLAGS_REPLY
		return false, nil
	}
	status := binary.LittleEndian.Uint32(payload[5:9])
	if status != 0 {
		return false, nil
	}
	wordCount := payload[32]
	if wordCount < 1 {
		return false, nil
	}
	// Only dialect index 0 ("NT LM 0.12") was offered.
	dialectIdx := binary.LittleEndian.Uint16(payload[33:35])
	return dialectIdx == 0, nil
}

type smb2NegotiateResult struct {
	dialectName     string
	securityMode    uint16
	signingEnabled  bool
	signingRequired bool
}

// buildSMB2Negotiate builds a spec-compliant MS-SMB2 Section 2.2.3 / 3.3.5.4 Negotiate request
// offering SMB 2.0.2 through 3.1.1 with required 8-byte-aligned SMB 3.1.1 NegotiateContexts
// (SMB2_PREAUTH_INTEGRITY_CAPABILITIES + SMB2_ENCRYPTION_CAPABILITIES).
func buildSMB2Negotiate() []byte {
	dialects := []uint16{0x0202, 0x0210, 0x0300, 0x0302, 0x0311}

	// Context 1: SMB2_PREAUTH_INTEGRITY_CAPABILITIES (0x0001)
	// Data: HashAlgorithmCount(2)=1 + SaltLength(2)=32 + SHA-512(2)=0x0001 + Salt(32) = 38 bytes
	var salt [32]byte
	_, _ = rand.Read(salt[:])
	ctx1Data := make([]byte, 38)
	binary.LittleEndian.PutUint16(ctx1Data[0:2], 1)      // HashAlgorithmCount
	binary.LittleEndian.PutUint16(ctx1Data[2:4], 32)     // SaltLength
	binary.LittleEndian.PutUint16(ctx1Data[4:6], 0x0001) // SHA-512
	copy(ctx1Data[6:], salt[:])

	ctx1 := make([]byte, 8+len(ctx1Data)+2) // 46 bytes + 2 zero pad bytes -> 48 (8-byte aligned)
	binary.LittleEndian.PutUint16(ctx1[0:2], 0x0001)
	binary.LittleEndian.PutUint16(ctx1[2:4], uint16(len(ctx1Data)))
	copy(ctx1[8:], ctx1Data)

	// Context 2: SMB2_ENCRYPTION_CAPABILITIES (0x0002)
	// Data: CipherCount(2)=2 + AES-128-GCM(0x0002) + AES-128-CCM(0x0001) = 6 bytes
	ctx2Data := make([]byte, 6)
	binary.LittleEndian.PutUint16(ctx2Data[0:2], 2)
	binary.LittleEndian.PutUint16(ctx2Data[2:4], 0x0002)
	binary.LittleEndian.PutUint16(ctx2Data[4:6], 0x0001)

	ctx2 := make([]byte, 8+len(ctx2Data))
	binary.LittleEndian.PutUint16(ctx2[0:2], 0x0002)
	binary.LittleEndian.PutUint16(ctx2[2:4], uint16(len(ctx2Data)))
	copy(ctx2[8:], ctx2Data)

	// SMB2 Header (64) + Fixed Body (36) + Dialects (10) = 110 -> pad 2 bytes -> NegotiateContextOffset = 112
	preCtxLen := 64 + 36 + len(dialects)*2
	padLen := (8 - (preCtxLen % 8)) % 8
	negCtxOffset := uint32(preCtxLen + padLen)

	smb := make([]byte, int(negCtxOffset)+len(ctx1)+len(ctx2))
	// SMB2 header (64 bytes)
	copy(smb[0:4], []byte{0xfe, 'S', 'M', 'B'})
	binary.LittleEndian.PutUint16(smb[4:6], 64)  // StructureSize
	binary.LittleEndian.PutUint16(smb[12:14], 0) // Command: NEGOTIATE
	binary.LittleEndian.PutUint16(smb[14:16], 1) // CreditRequest

	// SMB2 Negotiate Request body starts at 64
	body := smb[64:]
	binary.LittleEndian.PutUint16(body[0:2], 36)                    // StructureSize
	binary.LittleEndian.PutUint16(body[2:4], uint16(len(dialects))) // DialectCount
	binary.LittleEndian.PutUint16(body[4:6], 0x0001)                // SecurityMode: signing enabled
	binary.LittleEndian.PutUint32(body[8:12], 0x00000040)           // Capabilities: ENCRYPTION
	_, _ = rand.Read(body[12:28])                                   // ClientGuid (16 bytes)
	binary.LittleEndian.PutUint32(body[28:32], negCtxOffset)        // NegotiateContextOffset
	binary.LittleEndian.PutUint16(body[32:34], 2)                   // NegotiateContextCount
	for i, d := range dialects {
		binary.LittleEndian.PutUint16(body[36+i*2:38+i*2], d)
	}
	copy(smb[negCtxOffset:], ctx1)
	copy(smb[int(negCtxOffset)+len(ctx1):], ctx2)
	return wrapNetBIOS(smb)
}

func probeSMB2Signing(ctx context.Context, host string, port int, cfg ProbeConfig) (smb2NegotiateResult, bool) {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return smb2NegotiateResult{}, false
	}
	defer conn.Close()

	if _, err := conn.Write(buildSMB2Negotiate()); err != nil {
		return smb2NegotiateResult{}, false
	}
	payload, err := readNetBIOSMessage(conn, 8192)
	if err != nil || len(payload) < 70 {
		return smb2NegotiateResult{}, false
	}
	if !bytes.Equal(payload[0:4], []byte{0xfe, 'S', 'M', 'B'}) {
		return smb2NegotiateResult{}, false
	}
	status := binary.LittleEndian.Uint32(payload[8:12])
	cmd := binary.LittleEndian.Uint16(payload[12:14])
	flags := binary.LittleEndian.Uint32(payload[16:20])
	// Must be NEGOTIATE response with STATUS_SUCCESS and SMB2_FLAGS_SERVER_TO_REDIR (0x01).
	if status != 0 || cmd != 0 || (flags&0x00000001) == 0 {
		return smb2NegotiateResult{}, false
	}
	body := payload[64:]
	structSize := binary.LittleEndian.Uint16(body[0:2])
	if structSize != 65 {
		return smb2NegotiateResult{}, false
	}
	secMode := binary.LittleEndian.Uint16(body[2:4])
	dialect := binary.LittleEndian.Uint16(body[4:6])
	return smb2NegotiateResult{
		dialectName:     smbDialectLabel(dialect),
		securityMode:    secMode,
		signingEnabled:  (secMode & 0x0001) != 0,
		signingRequired: (secMode & 0x0002) != 0,
	}, true
}

func smbDialectLabel(d uint16) string {
	switch d {
	case 0x0202:
		return "SMB 2.0.2"
	case 0x0210:
		return "SMB 2.1"
	case 0x0300:
		return "SMB 3.0"
	case 0x0302:
		return "SMB 3.0.2"
	case 0x0311:
		return "SMB 3.1.1"
	default:
		return fmt.Sprintf("SMB 0x%04x", d)
	}
}

func wrapNetBIOS(payload []byte) []byte {
	out := make([]byte, 4+len(payload))
	out[0] = 0x00
	out[1] = byte((len(payload) >> 16) & 0xff)
	out[2] = byte((len(payload) >> 8) & 0xff)
	out[3] = byte(len(payload) & 0xff)
	copy(out[4:], payload)
	return out
}

func readNetBIOSMessage(r io.Reader, maxLen int) ([]byte, error) {
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(r, hdr); err != nil {
		return nil, err
	}
	if hdr[0] != 0x00 {
		return nil, fmt.Errorf("unexpected NetBIOS packet type 0x%02x", hdr[0])
	}
	n := int(hdr[1])<<16 | int(hdr[2])<<8 | int(hdr[3])
	if n <= 0 || n > maxLen {
		return nil, fmt.Errorf("invalid NetBIOS payload size %d", n)
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, err
	}
	return buf, nil
}
