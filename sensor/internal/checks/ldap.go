package checks

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"strings"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

const ldapStartTLSOID = "1.3.6.1.4.1.1466.20037"

// CheckLDAP performs safe unauthenticated LDAPv3 RootDSE + bounded naming-context checks (INT-AD-003).
// - Queries defaultNamingContext, rootDomainNamingContext, AND RFC 4512 namingContexts (supporting both AD and OpenLDAP/FreeIPA).
// - Flags High only when anonymous directory enumeration of a naming context actually returns entries.
// - On cleartext LDAP (389/3268), flags Medium ONLY when StartTLS is NOT advertised (avoids false positives on hardened AD DCs where RootDSE is mandatory by RFC 4512).
func CheckLDAP(ctx context.Context, host, hostname string, port int, useTLS bool, cfg ProbeConfig) []model.Finding {
	conn, err := dialLDAP(ctx, host, hostname, port, useTLS, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	// 1. Query RootDSE (base="", scope=baseObject, filter=(objectClass=*))
	rootReq := encodeLDAPSearchRequest(1, "", 0, 1, 3, []string{
		"defaultNamingContext",
		"rootDomainNamingContext",
		"namingContexts",
		"dnsHostName",
		"supportedExtension",
		"supportedLDAPVersion",
	})
	if _, err := conn.Write(rootReq); err != nil {
		return nil
	}
	rootEntries := readLDAPSearchEntries(conn, 1, 32768)
	if len(rootEntries) == 0 {
		return nil
	}

	// Deterministic attribute extraction (raw UTF-8 values kept intact for protocol queries).
	var defaultNC, rootDomainNC, genericNC, dnsHost string
	supportsStartTLS := false
	for _, e := range rootEntries {
		lowerAttrs := make(map[string][]string, len(e.attrs))
		for k, vals := range e.attrs {
			lowerAttrs[strings.ToLower(k)] = vals
		}
		if vals := lowerAttrs["defaultnamingcontext"]; len(vals) > 0 && defaultNC == "" {
			defaultNC = vals[0]
		}
		if vals := lowerAttrs["rootdomainnamingcontext"]; len(vals) > 0 && rootDomainNC == "" {
			rootDomainNC = vals[0]
		}
		if vals := lowerAttrs["namingcontexts"]; len(vals) > 0 && genericNC == "" {
			for _, nc := range vals {
				lnc := strings.ToLower(nc)
				if strings.HasPrefix(lnc, "cn=configuration,") || strings.HasPrefix(lnc, "cn=schema,") || strings.HasPrefix(lnc, "dc=forestdnszones,") || strings.HasPrefix(lnc, "dc=domaindnszones,") {
					continue
				}
				genericNC = nc
				break
			}
			if genericNC == "" {
				genericNC = vals[0]
			}
		}
		if vals := lowerAttrs["dnshostname"]; len(vals) > 0 && dnsHost == "" {
			dnsHost = vals[0]
		}
		for _, oid := range lowerAttrs["supportedextension"] {
			if strings.TrimSpace(oid) == ldapStartTLSOID {
				supportsStartTLS = true
				break
			}
		}
	}

	targetNC := defaultNC
	if targetNC == "" {
		targetNC = rootDomainNC
	}
	if targetNC == "" {
		targetNC = genericNC
	}

	// 2. If RootDSE disclosed a naming context, verify whether anonymous directory read returns entries.
	anonEntries := 0
	if targetNC != "" {
		subReq := encodeLDAPSearchRequest(2, targetNC, 1, 5, 3, []string{"cn", "objectClass"})
		if _, err := conn.Write(subReq); err == nil {
			entries := readLDAPSearchEntries(conn, 2, 32768)
			anonEntries = len(entries)
		}
	}

	if anonEntries > 0 {
		return []model.Finding{{
			CheckID:     "INT-AD-003",
			Category:    model.CategoryActiveDirectory,
			Title:       "Anonymous LDAP Directory Enumeration Enabled",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("The LDAP server returned %d directory entries from naming context %q without authentication. Unauthenticated users on the internal network can enumerate directory objects.", anonEntries, sanitizeBanner(targetNC)),
			Remediation: "Disable anonymous LDAP binds (dsHeuristics 7th character != 2 in Active Directory; require authentication via olcDisallows: bind_anon in OpenLDAP) and enforce LDAPS / LDAP signing.",
			Evidence: map[string]any{
				"naming_context":          sanitizeBanner(targetNC),
				"dns_host_name":           sanitizeBanner(dnsHost),
				"anonymous_entries_count": anonEntries,
				"cleartext":               !useTLS,
				"supports_starttls":       supportsStartTLS,
			},
			Fingerprint: MakeFingerprint("INT-AD-003", host, port, "anon-enum"),
		}}
	}

	// On cleartext LDAP, only flag Medium when StartTLS is NOT advertised (prevents false positives
	// on hardened Active Directory Domain Controllers where RootDSE on 389 is mandatory by design).
	if !useTLS && !supportsStartTLS {
		return []model.Finding{{
			CheckID:     "INT-AD-003",
			Category:    model.CategoryActiveDirectory,
			Title:       "Cleartext LDAP Service Without StartTLS Support",
			Severity:    model.SeverityMedium,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: "An unencrypted LDAP service responded on a cleartext port without advertising the StartTLS extension (OID 1.3.6.1.4.1.1466.20037), preventing clients from upgrading connections to TLS.",
			Remediation: "Configure an internal TLS certificate on the directory server to enable StartTLS and LDAPS (port 636), and enforce LDAP signing and channel binding.",
			Evidence: map[string]any{
				"naming_context":    sanitizeBanner(targetNC),
				"dns_host_name":     sanitizeBanner(dnsHost),
				"cleartext":         true,
				"supports_starttls": false,
			},
			Fingerprint: MakeFingerprint("INT-AD-003", host, port, "cleartext-ldap-no-starttls"),
		}}
	}

	return nil
}

func dialLDAP(ctx context.Context, host, hostname string, port int, useTLS bool, cfg ProbeConfig) (net.Conn, error) {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil, err
	}
	if !useTLS {
		return conn, nil
	}
	tlsCfg := &tls.Config{
		InsecureSkipVerify: true, // Internal AD certificates are frequently private-CA signed.
		MinVersion:         tls.VersionTLS10,
	}
	if sni := validSNIName(hostname); sni != "" {
		tlsCfg.ServerName = sni
	}
	tlsConn := tls.Client(conn, tlsCfg)
	deadline := time.Now().Add(cfg.ReadTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = tlsConn.SetDeadline(deadline)
	if err := tlsConn.HandshakeContext(ctx); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return tlsConn, nil
}

// --- Minimal ASN.1 BER LDAPv3 encoder & SearchResultEntry decoder ---

func berLen(n int) []byte {
	if n < 0x80 {
		return []byte{byte(n)}
	}
	var tmp [4]byte
	i := 4
	for v := n; v > 0; v >>= 8 {
		i--
		tmp[i] = byte(v & 0xff)
	}
	count := 4 - i
	out := make([]byte, 1+count)
	out[0] = byte(0x80 | count)
	copy(out[1:], tmp[i:])
	return out
}

func berTLV(tag byte, content []byte) []byte {
	l := berLen(len(content))
	out := make([]byte, 1+len(l)+len(content))
	out[0] = tag
	copy(out[1:], l)
	copy(out[1+len(l):], content)
	return out
}

func berInt(v int) []byte {
	if v == 0 {
		return berTLV(0x02, []byte{0})
	}
	var tmp [5]byte
	i := len(tmp)
	for n := uint32(v); n > 0; n >>= 8 {
		i--
		tmp[i] = byte(n & 0xff)
	}
	if tmp[i]&0x80 != 0 {
		i--
		tmp[i] = 0
	}
	return berTLV(0x02, tmp[i:])
}

func berEnum(v int) []byte {
	return berTLV(0x0a, []byte{byte(v)})
}

func berOctet(s string) []byte {
	return berTLV(0x04, []byte(s))
}

func encodeLDAPSearchRequest(msgID int, baseDN string, scopeVal, sizeLimit, timeLimit int, attrs []string) []byte {
	var attrBytes []byte
	for _, a := range attrs {
		attrBytes = append(attrBytes, berOctet(a)...)
	}
	var body []byte
	body = append(body, berOctet(baseDN)...)
	body = append(body, berEnum(scopeVal)...)
	body = append(body, berEnum(0)...)
	body = append(body, berInt(sizeLimit)...)
	body = append(body, berInt(timeLimit)...)
	body = append(body, berTLV(0x01, []byte{0})...)
	body = append(body, berTLV(0x87, []byte("objectClass"))...)
	body = append(body, berTLV(0x30, attrBytes)...)

	var msg []byte
	msg = append(msg, berInt(msgID)...)
	msg = append(msg, berTLV(0x63, body)...)
	return berTLV(0x30, msg)
}

type ldapEntry struct {
	dn    string
	attrs map[string][]string
}

func readLDAPSearchEntries(r io.Reader, expectedMsgID int, maxBytes int) []ldapEntry {
	var entries []ldapEntry
	total := 0
	for len(entries) < 10 && total < maxBytes {
		tag, payload, n, err := readBERTLV(r, maxBytes-total)
		if err != nil {
			break
		}
		total += n
		if tag != 0x30 {
			break
		}
		idTag, idVal, rest, ok := parseBERTLV(payload)
		if !ok || idTag != 0x02 {
			continue
		}
		msgID, ok := parseBERInt(idVal)
		if !ok || msgID != expectedMsgID {
			continue
		}
		opTag, opVal, _, ok := parseBERTLV(rest)
		if !ok {
			break
		}
		if opTag == 0x65 { // SearchResultDone
			break
		}
		if opTag == 0x64 { // SearchResultEntry
			if entry, ok := parseLDAPSearchResultEntry(opVal); ok {
				entries = append(entries, entry)
			}
		}
	}
	return entries
}

func parseLDAPSearchResultEntry(body []byte) (ldapEntry, bool) {
	dnTag, dnVal, rest, ok := parseBERTLV(body)
	if !ok || dnTag != 0x04 {
		return ldapEntry{}, false
	}
	seqTag, attrsBody, _, ok := parseBERTLV(rest)
	if !ok || seqTag != 0x30 {
		return ldapEntry{}, false
	}
	entry := ldapEntry{dn: string(dnVal), attrs: map[string][]string{}}
	for len(attrsBody) > 0 {
		paTag, paBody, next, ok := parseBERTLV(attrsBody)
		if !ok {
			break
		}
		attrsBody = next
		if paTag != 0x30 {
			continue
		}
		typeTag, typeVal, valsRest, ok := parseBERTLV(paBody)
		if !ok || typeTag != 0x04 {
			continue
		}
		setTag, setBody, _, ok := parseBERTLV(valsRest)
		if !ok || setTag != 0x31 {
			continue
		}
		var vals []string
		for len(setBody) > 0 && len(vals) < 64 {
			vTag, vVal, vNext, ok := parseBERTLV(setBody)
			if !ok {
				break
			}
			setBody = vNext
			if vTag == 0x04 {
				// Keep raw UTF-8 string intact for protocol queries; sanitize only for Evidence output.
				vals = append(vals, string(vVal))
			}
		}
		entry.attrs[string(typeVal)] = vals
	}
	return entry, true
}

func readBERTLV(r io.Reader, maxLen int) (byte, []byte, int, error) {
	hdr := make([]byte, 2)
	if _, err := io.ReadFull(r, hdr); err != nil {
		return 0, nil, 0, err
	}
	tag := hdr[0]
	readCount := 2
	var length uint64
	if hdr[1]&0x80 == 0 {
		length = uint64(hdr[1])
	} else {
		numBytes := int(hdr[1] & 0x7f)
		if numBytes == 0 || numBytes > 4 {
			return 0, nil, readCount, fmt.Errorf("unsupported BER length bytes %d", numBytes)
		}
		lb := make([]byte, numBytes)
		if _, err := io.ReadFull(r, lb); err != nil {
			return 0, nil, readCount, err
		}
		readCount += numBytes
		for _, b := range lb {
			length = (length << 8) | uint64(b)
		}
	}
	if maxLen < 0 || length > uint64(maxLen) {
		return 0, nil, readCount, fmt.Errorf("BER payload length %d exceeds limit %d", length, maxLen)
	}
	val := make([]byte, int(length))
	if _, err := io.ReadFull(r, val); err != nil {
		return 0, nil, readCount, err
	}
	return tag, val, readCount + int(length), nil
}

func parseBERTLV(buf []byte) (byte, []byte, []byte, bool) {
	if len(buf) < 2 {
		return 0, nil, nil, false
	}
	tag := buf[0]
	idx := 2
	var length uint64
	if buf[1]&0x80 == 0 {
		length = uint64(buf[1])
	} else {
		numBytes := int(buf[1] & 0x7f)
		if numBytes == 0 || numBytes > 4 || len(buf) < 2+numBytes {
			return 0, nil, nil, false
		}
		for i := 0; i < numBytes; i++ {
			length = (length << 8) | uint64(buf[2+i])
		}
		idx = 2 + numBytes
	}
	if length > uint64(len(buf)-idx) {
		return 0, nil, nil, false
	}
	end := idx + int(length)
	return tag, buf[idx:end], buf[end:], true
}

func parseBERInt(b []byte) (int, bool) {
	if len(b) == 0 || len(b) > 4 {
		return 0, false
	}
	v := 0
	for _, x := range b {
		v = (v << 8) | int(x)
	}
	return v, true
}
