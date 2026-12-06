package checks

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

func testProbeCfg() ProbeConfig {
	return ProbeConfig{
		ConnectTimeout: 2 * time.Second,
		ReadTimeout:    2 * time.Second,
	}
}

func startMockTCP(t *testing.T, handler func(conn net.Conn)) (string, int) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				handler(conn)
			}(c)
		}
	}()
	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	return host, port
}

func TestCheckSMBv1AndSMB311StrictNegotiateContexts(t *testing.T) {
	// Strict modern SMB 3.1.1 mock: REJECTS request unless NegotiateContextOffset is 8-byte aligned,
	// NegotiateContextCount >= 2, and SMB2_PREAUTH_INTEGRITY_CAPABILITIES (0x0001) is present!
	host, port := startMockTCP(t, func(conn net.Conn) {
		msg, err := readNetBIOSMessage(conn, 4096)
		if err != nil || len(msg) < 4 {
			return
		}
		if bytes.Equal(msg[0:4], []byte{0xff, 'S', 'M', 'B'}) {
			resp := make([]byte, 37)
			copy(resp[0:4], []byte{0xff, 'S', 'M', 'B'})
			resp[4] = 0x72
			resp[9] = 0x80 // SMB_FLAGS_REPLY
			resp[32] = 17
			binary.LittleEndian.PutUint16(resp[33:35], 0)
			_, _ = conn.Write(wrapNetBIOS(resp))
			return
		}
		if bytes.Equal(msg[0:4], []byte{0xfe, 'S', 'M', 'B'}) {
			body := msg[64:]
			ctxOff := binary.LittleEndian.Uint32(body[28:32])
			ctxCnt := binary.LittleEndian.Uint16(body[32:34])
			if ctxOff%8 != 0 || ctxCnt < 2 || int(ctxOff)+8 > len(msg) || binary.LittleEndian.Uint16(msg[ctxOff:ctxOff+2]) != 0x0001 {
				// Return STATUS_INVALID_PARAMETER just like Windows 10/11 / Server 2016+
				errResp := make([]byte, 64+8)
				copy(errResp[0:4], []byte{0xfe, 'S', 'M', 'B'})
				binary.LittleEndian.PutUint32(errResp[8:12], 0xC000000D)
				binary.LittleEndian.PutUint32(errResp[16:20], 0x00000001)
				_, _ = conn.Write(wrapNetBIOS(errResp))
				return
			}
			resp := make([]byte, 64+65)
			copy(resp[0:4], []byte{0xfe, 'S', 'M', 'B'})
			binary.LittleEndian.PutUint16(resp[4:6], 64)
			binary.LittleEndian.PutUint32(resp[16:20], 0x00000001) // SMB2_FLAGS_SERVER_TO_REDIR
			rbody := resp[64:]
			binary.LittleEndian.PutUint16(rbody[0:2], 65)
			binary.LittleEndian.PutUint16(rbody[2:4], 0x0001) // Signing enabled only (NOT required)
			binary.LittleEndian.PutUint16(rbody[4:6], 0x0311) // SMB 3.1.1
			_, _ = conn.Write(wrapNetBIOS(resp))
		}
	})

	findings := CheckSMB(context.Background(), host, "dc01.corp.local", port, testProbeCfg())
	if len(findings) != 2 {
		t.Fatalf("expected 2 SMB findings (SMBv1 + Signing on SMB 3.1.1), got %d: %+v", len(findings), findings)
	}
	if findings[0].CheckID != "INT-AD-001" || findings[0].Severity != model.SeverityCritical {
		t.Fatalf("unexpected first SMB finding: %+v", findings[0])
	}
	if findings[1].CheckID != "INT-AD-002" || findings[1].Severity != model.SeverityHigh {
		t.Fatalf("unexpected second SMB finding: %+v", findings[1])
	}

	// Hardened SMB server: rejects SMBv1 (0xFFFF) and sets SMB2 SecurityMode=0x0003 (signing required).
	hHost, hPort := startMockTCP(t, func(conn net.Conn) {
		msg, err := readNetBIOSMessage(conn, 4096)
		if err != nil || len(msg) < 4 {
			return
		}
		if bytes.Equal(msg[0:4], []byte{0xff, 'S', 'M', 'B'}) {
			resp := make([]byte, 37)
			copy(resp[0:4], []byte{0xff, 'S', 'M', 'B'})
			resp[4] = 0x72
			resp[9] = 0x80
			resp[32] = 1
			binary.LittleEndian.PutUint16(resp[33:35], 0xFFFF)
			_, _ = conn.Write(wrapNetBIOS(resp))
			return
		}
		if bytes.Equal(msg[0:4], []byte{0xfe, 'S', 'M', 'B'}) {
			resp := make([]byte, 64+65)
			copy(resp[0:4], []byte{0xfe, 'S', 'M', 'B'})
			binary.LittleEndian.PutUint16(resp[4:6], 64)
			binary.LittleEndian.PutUint32(resp[16:20], 0x00000001)
			rbody := resp[64:]
			binary.LittleEndian.PutUint16(rbody[0:2], 65)
			binary.LittleEndian.PutUint16(rbody[2:4], 0x0003) // Signing REQUIRED
			binary.LittleEndian.PutUint16(rbody[4:6], 0x0311)
			_, _ = conn.Write(wrapNetBIOS(resp))
		}
	})
	if got := CheckSMB(context.Background(), hHost, "dc02.corp.local", hPort, testProbeCfg()); len(got) != 0 {
		t.Fatalf("expected 0 findings for hardened SMB server, got %+v", got)
	}
}

func makeLDAPEntryPacket(msgID int, dn string, attrs map[string]string) []byte {
	var attrList []byte
	for k, v := range attrs {
		pa := append(berOctet(k), berTLV(0x31, berOctet(v))...)
		attrList = append(attrList, berTLV(0x30, pa)...)
	}
	entry := append(berOctet(dn), berTLV(0x30, attrList)...)
	msg := append(berInt(msgID), berTLV(0x64, entry)...)
	return berTLV(0x30, msg)
}

func makeLDAPDonePacket(msgID int) []byte {
	done := append(berEnum(0), append(berOctet(""), berOctet("")...)...)
	msg := append(berInt(msgID), berTLV(0x65, done)...)
	return berTLV(0x30, msg)
}

func TestCheckLDAPOpenLDAPAndHardenedADNoFalsePositive(t *testing.T) {
	// 1. OpenLDAP returning RFC 4512 `namingContexts` (no AD defaultNamingContext) + anonymous entries -> High
	host, port := startMockTCP(t, func(conn net.Conn) {
		for reqNum := 1; reqNum <= 2; reqNum++ {
			if _, _, _, err := readBERTLV(conn, 8192); err != nil {
				return
			}
			if reqNum == 1 {
				_, _ = conn.Write(makeLDAPEntryPacket(1, "", map[string]string{
					"namingContexts": "dc=example,dc=org",
				}))
				_, _ = conn.Write(makeLDAPDonePacket(1))
			} else {
				_, _ = conn.Write(makeLDAPEntryPacket(2, "ou=people,dc=example,dc=org", map[string]string{
					"cn": "people",
				}))
				_, _ = conn.Write(makeLDAPDonePacket(2))
			}
		}
	})
	findings := CheckLDAP(context.Background(), host, "ldap.corp.local", port, false, testProbeCfg())
	if len(findings) != 1 || findings[0].CheckID != "INT-AD-003" || findings[0].Severity != model.SeverityHigh {
		t.Fatalf("expected 1 High OpenLDAP anonymous enum finding, got %+v", findings)
	}

	// 2. Hardened Active Directory DC: RootDSE advertises StartTLS OID and returns 0 anonymous entries -> 0 findings!
	adHost, adPort := startMockTCP(t, func(conn net.Conn) {
		for reqNum := 1; reqNum <= 2; reqNum++ {
			if _, _, _, err := readBERTLV(conn, 8192); err != nil {
				return
			}
			if reqNum == 1 {
				_, _ = conn.Write(makeLDAPEntryPacket(1, "", map[string]string{
					"defaultNamingContext": "DC=corp,DC=local",
					"supportedExtension":   ldapStartTLSOID,
				}))
				_, _ = conn.Write(makeLDAPDonePacket(1))
			} else {
				_, _ = conn.Write(makeLDAPDonePacket(2)) // 0 entries returned
			}
		}
	})
	if got := CheckLDAP(context.Background(), adHost, "dc01.corp.local", adPort, false, testProbeCfg()); len(got) != 0 {
		t.Fatalf("expected 0 false positives on hardened AD DC with StartTLS, got %+v", got)
	}
}

func TestCheckRDPNLATLSWithoutNLAAndVNC36AndWinRM(t *testing.T) {
	// 1. RDP server with SSL required (0x01) but NLA disabled: first probe returns SSL_REQUIRED, second accepts SSL!
	rdpHost, rdpPort := startMockTCP(t, func(conn net.Conn) {
		buf := make([]byte, 64)
		n, _ := conn.Read(buf)
		if n < 19 {
			return
		}
		reqProto := binary.LittleEndian.Uint32(buf[15:19])
		if reqProto == 0x00000000 {
			_, _ = conn.Write([]byte{
				0x03, 0x00, 0x00, 0x13,
				0x0e, 0xd0, 0x00, 0x00, 0x12, 0x34, 0x00,
				0x03, 0x00, 0x08, 0x00, 0x01, 0x00, 0x00, 0x00, // SSL_REQUIRED_BY_SERVER
			})
			return
		}
		_, _ = conn.Write([]byte{
			0x03, 0x00, 0x00, 0x13,
			0x0e, 0xd0, 0x00, 0x00, 0x12, 0x34, 0x00,
			0x02, 0x00, 0x08, 0x00, 0x01, 0x00, 0x00, 0x00, // PROTOCOL_SSL accepted (no NLA!)
		})
	})
	if f := CheckRDPNLA(context.Background(), rdpHost, "", rdpPort, testProbeCfg()); f == nil || f.CheckID != "INT-AD-004" {
		t.Fatalf("expected RDP TLS-without-NLA finding, got %+v", f)
	}

	// 2. Hardened RDP: rejects with HYBRID_REQUIRED_BY_SERVER (0x05)
	hardHost, hardPort := startMockTCP(t, func(conn net.Conn) {
		buf := make([]byte, 64)
		_, _ = conn.Read(buf)
		_, _ = conn.Write([]byte{
			0x03, 0x00, 0x00, 0x13,
			0x0e, 0xd0, 0x00, 0x00, 0x12, 0x34, 0x00,
			0x03, 0x00, 0x08, 0x00, 0x05, 0x00, 0x00, 0x00,
		})
	})
	if f := CheckRDPNLA(context.Background(), hardHost, "", hardPort, testProbeCfg()); f != nil {
		t.Fatalf("expected nil for NLA-enforced RDP, got %+v", f)
	}

	// 3. Unauthenticated RFB 3.6 VNC (legacy 4-byte uint32 security type = 1 per RFC 6143)
	vncHost, vncPort := startMockTCP(t, func(conn net.Conn) {
		_, _ = conn.Write([]byte("RFB 003.006\n"))
		buf := make([]byte, 32)
		_, _ = conn.Read(buf)
		_, _ = conn.Write([]byte{0x00, 0x00, 0x00, 0x01}) // uint32(1) = None
	})
	if f := CheckVNC(context.Background(), vncHost, "", vncPort, testProbeCfg()); f == nil || f.Severity != model.SeverityCritical {
		t.Fatalf("expected Critical unauth VNC 3.6 finding, got %+v", f)
	}

	// 4. HTTP WinRM
	winrmHost, winrmPort := startMockTCP(t, func(conn net.Conn) {
		buf := make([]byte, 512)
		_, _ = conn.Read(buf)
		_, _ = conn.Write([]byte("HTTP/1.1 401 Unauthorized\r\nServer: Microsoft-HTTPAPI/2.0\r\nWWW-Authenticate: Negotiate\r\nContent-Length: 0\r\n\r\n"))
	})
	if f := CheckWinRMHTTP(context.Background(), winrmHost, "", winrmPort, testProbeCfg()); f == nil || f.CheckID != "INT-AD-004" {
		t.Fatalf("expected WinRM HTTP finding, got %+v", f)
	}
}

func TestCheckExposedServices(t *testing.T) {
	// 1. Redis open vs NOAUTH (verifying fast bulk string read without timeout stall)
	redisHost, redisPort := startMockTCP(t, func(conn net.Conn) {
		r := bufio.NewReader(conn)
		line, _ := r.ReadString('\n')
		if strings.TrimSpace(line) == "PING" {
			_, _ = conn.Write([]byte("+PONG\r\n"))
		}
		line2, _ := r.ReadString('\n')
		if strings.HasPrefix(line2, "INFO") {
			payload := "redis_version:7.2.4\r\n"
			_, _ = conn.Write([]byte("$" + strconv.Itoa(len(payload)) + "\r\n" + payload + "\r\n"))
		}
	})
	start := time.Now()
	f := CheckRedis(context.Background(), redisHost, "", redisPort, testProbeCfg())
	if f == nil || f.CheckID != "INT-SVC-001" || f.Evidence["redis_version"] != "7.2.4" {
		t.Fatalf("expected Redis finding with version 7.2.4, got %+v", f)
	}
	if time.Since(start) > 1*time.Second {
		t.Fatalf("CheckRedis stalled instead of completing immediately (%s)", time.Since(start))
	}

	authRedisHost, authRedisPort := startMockTCP(t, func(conn net.Conn) {
		_, _ = conn.Write([]byte("-NOAUTH Authentication required.\r\n"))
	})
	if f := CheckRedis(context.Background(), authRedisHost, "", authRedisPort, testProbeCfg()); f != nil {
		t.Fatalf("expected nil for authenticated Redis, got %+v", f)
	}

	// 2. Docker API
	dockerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/version" {
			_, _ = w.Write([]byte(`{"Version":"27.1.0","ApiVersion":"1.46"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer dockerSrv.Close()
	dHost, dPortStr, _ := net.SplitHostPort(dockerSrv.Listener.Addr().String())
	dPort, _ := strconv.Atoi(dPortStr)
	if f := CheckDockerAPI(context.Background(), dHost, "", dPort, testProbeCfg()); f == nil || f.CheckID != "INT-SVC-002" {
		t.Fatalf("expected Docker API finding, got %+v", f)
	}

	// 3. MongoDB OP_MSG with extra ObjectId + Binary + Decimal128 fields preceding `ok` & `databases`
	mongoHost, mongoPort := startMockTCP(t, func(conn net.Conn) {
		hdr := make([]byte, 16)
		if _, err := io.ReadFull(conn, hdr); err != nil {
			return
		}
		n := int(binary.LittleEndian.Uint32(hdr[0:4]))
		reqID := binary.LittleEndian.Uint32(hdr[4:8])
		_, _ = io.ReadFull(conn, make([]byte, n-16))

		var fields bytes.Buffer
		// ObjectId (0x07, 12 bytes)
		fields.WriteByte(0x07)
		fields.WriteString("_id\x00")
		fields.Write(make([]byte, 12))
		// Binary (0x05, 4-byte len + 1-byte subtype + 3 bytes)
		fields.WriteByte(0x05)
		fields.WriteString("sig\x00")
		_ = binary.Write(&fields, binary.LittleEndian, int32(3))
		fields.WriteByte(0x00)
		fields.Write([]byte{1, 2, 3})
		// Decimal128 (0x13, 16 bytes)
		fields.WriteByte(0x13)
		fields.WriteString("dec\x00")
		fields.Write(make([]byte, 16))
		// empty array "databases"
		fields.WriteByte(0x04)
		fields.WriteString("databases\x00")
		_ = binary.Write(&fields, binary.LittleEndian, int32(5))
		fields.WriteByte(0x00)
		// double "ok" = 1.0
		fields.WriteByte(0x01)
		fields.WriteString("ok\x00")
		_ = binary.Write(&fields, binary.LittleEndian, uint64(0x3ff0000000000000))
		fields.WriteByte(0x00)

		docLen := 4 + fields.Len()
		doc := make([]byte, docLen)
		binary.LittleEndian.PutUint32(doc[0:4], uint32(docLen))
		copy(doc[4:], fields.Bytes())

		total := 16 + 4 + 1 + len(doc)
		reply := make([]byte, total)
		binary.LittleEndian.PutUint32(reply[0:4], uint32(total))
		binary.LittleEndian.PutUint32(reply[8:12], reqID) // responseTo = requestID
		binary.LittleEndian.PutUint32(reply[12:16], 2013)
		reply[20] = 0
		copy(reply[21:], doc)
		_, _ = conn.Write(reply)
	})
	if f := CheckMongoDB(context.Background(), mongoHost, "", mongoPort, testProbeCfg()); f == nil || f.CheckID != "INT-SVC-003" {
		t.Fatalf("expected MongoDB finding with complex BSON fields, got %+v", f)
	}

	// 4. Elasticsearch over HTTPS (TLS fallback)
	esSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"cluster_name":"prod-logs","version":{"number":"8.14.0"}}`))
	}))
	defer esSrv.Close()
	esHost, esPortStr, _ := net.SplitHostPort(esSrv.Listener.Addr().String())
	esPort, _ := strconv.Atoi(esPortStr)
	if f := CheckElasticsearch(context.Background(), esHost, "", esPort, testProbeCfg()); f == nil || f.CheckID != "INT-SVC-004" || f.Evidence["scheme"] != "https" {
		t.Fatalf("expected HTTPS Elasticsearch finding, got %+v", f)
	}

	// 5. Memcached (requires STAT after VERSION)
	mcHost, mcPort := startMockTCP(t, func(conn net.Conn) {
		r := bufio.NewReader(conn)
		if line, _ := r.ReadString('\n'); strings.TrimSpace(line) == "version" {
			_, _ = conn.Write([]byte("VERSION 1.6.22\r\n"))
		}
		if line2, _ := r.ReadString('\n'); strings.TrimSpace(line2) == "stats" {
			_, _ = conn.Write([]byte("STAT pid 1234\r\nEND\r\n"))
		}
	})
	if f := CheckMemcached(context.Background(), mcHost, "", mcPort, testProbeCfg()); f == nil || f.CheckID != "INT-SVC-005" {
		t.Fatalf("expected Memcached finding, got %+v", f)
	}

	// 6. Explicit FTPS-enforced FTP server -> 0 false positives!
	ftpsHost, ftpsPort := startMockTCP(t, func(conn net.Conn) {
		_, _ = conn.Write([]byte("220 Secure FTP Server\r\n"))
		r := bufio.NewReader(conn)
		_, _ = r.ReadString('\n')
		_, _ = conn.Write([]byte("530 Non-anonymous sessions must use encryption (TLS required).\r\n"))
	})
	if f := CheckFTP(context.Background(), ftpsHost, "", ftpsPort, testProbeCfg()); f != nil {
		t.Fatalf("expected 0 false positives on Explicit FTPS-enforced server, got %+v", f)
	}
}

func TestCheckAdminPanelsAndGrafanaFalsePositiveResistance(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/actuator/env":
			_, _ = w.Write([]byte(`{"activeProfiles":["prod"],"propertySources":[{"name":"env"}]}`))
		case "/api/json":
			_, _ = w.Write([]byte(`{"_class":"hudson.model.Hudson","jobs":[{"name":"deploy"}]}`))
		case "/api/org":
			// Non-Grafana internal API returning generic string "address" -> MUST NOT match Grafana!
			_, _ = w.Write([]byte(`{"id":1,"name":"Acme","address":"123 Main St"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	host, portStr, _ := net.SplitHostPort(srv.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	findings := CheckAdminPanels(context.Background(), host, "", port, false, testProbeCfg())
	if len(findings) != 2 {
		t.Fatalf("expected exactly 2 findings (Actuator + Jenkins, NOT generic /api/org), got %d: %+v", len(findings), findings)
	}
}

func TestCheckInternalTLSDetectsExpiredWeakKeyAndCleanCert(t *testing.T) {
	weakKey, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("rsa keygen: %v", err)
	}
	expiredTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "legacy.corp.local"},
		NotBefore:    time.Now().Add(-48 * time.Hour),
		NotAfter:     time.Now().Add(-24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, expiredTmpl, expiredTmpl, &weakKey.PublicKey, weakKey)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	vulnCert := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: weakKey}

	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{vulnCert},
		MinVersion:   tls.VersionTLS10,
	})
	if err != nil {
		t.Fatalf("tls listen: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_ = conn.(*tls.Conn).Handshake()
			}(c)
		}
	}()

	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	findings := CheckInternalTLS(context.Background(), host, "legacy.corp.local", port, testProbeCfg())
	if len(findings) < 3 {
		t.Fatalf("expected >=3 TLS findings (TLS 1.0/1.1 + expired + 1024-bit RSA), got %d: %+v", len(findings), findings)
	}

	goodKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa keygen: %v", err)
	}
	goodTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "modern.corp.local"},
		NotBefore:    time.Now().Add(-1 * time.Hour),
		NotAfter:     time.Now().Add(365 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	goodDER, err := x509.CreateCertificate(rand.Reader, goodTmpl, goodTmpl, &goodKey.PublicKey, goodKey)
	if err != nil {
		t.Fatalf("create good cert: %v", err)
	}
	goodLn, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{goodDER}, PrivateKey: goodKey}},
		MinVersion:   tls.VersionTLS12,
	})
	if err != nil {
		t.Fatalf("tls listen good: %v", err)
	}
	defer goodLn.Close()
	go func() {
		for {
			c, err := goodLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_ = conn.(*tls.Conn).Handshake()
			}(c)
		}
	}()
	gHost, gPortStr, _ := net.SplitHostPort(goodLn.Addr().String())
	gPort, _ := strconv.Atoi(gPortStr)
	if got := CheckInternalTLS(context.Background(), gHost, "modern.corp.local", gPort, testProbeCfg()); len(got) != 0 {
		t.Fatalf("expected 0 findings on clean TLS 1.2+ server, got %+v", got)
	}
}
