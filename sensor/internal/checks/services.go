package checks

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/Yoosuph/cyphward/sensor/internal/model"
)

// CheckRedis probes TCP 6379 with a benign PING for unauthenticated Redis (INT-SVC-001).
func CheckRedis(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	if _, err := conn.Write([]byte("PING\r\n")); err != nil {
		return nil
	}
	r := bufio.NewReader(io.LimitReader(conn, 8192))
	line, err := r.ReadString('\n')
	if err != nil || !strings.HasPrefix(strings.TrimSpace(line), "+PONG") {
		return nil
	}

	version := ""
	// Pipeline INFO server + QUIT so Redis closes the socket immediately without stalling ReadTimeout.
	if _, err := conn.Write([]byte("INFO server\r\nQUIT\r\n")); err == nil {
		bulkHdr, err := r.ReadString('\n')
		if err == nil && strings.HasPrefix(bulkHdr, "$") {
			if n, err := strconv.Atoi(strings.TrimSpace(bulkHdr[1:])); err == nil && n > 0 {
				toRead := n
				if toRead > 4096 {
					toRead = 4096
				}
				buf := make([]byte, toRead)
				nRead, _ := io.ReadFull(r, buf)
				for _, l := range strings.Split(string(buf[:nRead]), "\n") {
					if strings.HasPrefix(l, "redis_version:") {
						version = sanitizeBanner(strings.TrimPrefix(l, "redis_version:"))
						break
					}
				}
			}
		}
	}

	return &model.Finding{
		CheckID:     "INT-SVC-001",
		Category:    model.CategoryExposedServices,
		Title:       "Unauthenticated Redis Instance Exposed",
		Severity:    model.SeverityCritical,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "Redis responded '+PONG' without requiring authentication. Unauthenticated Redis allows reading/modifying cached data and frequently leads to remote code execution on the host.",
		Remediation: "Bind Redis to 127.0.0.1 or a private segment, enable ACLs / requirepass with a strong secret, enable TLS, and disable dangerous commands (CONFIG, FLUSHALL).",
		Evidence: map[string]any{
			"service":       "redis",
			"ping_response": "+PONG",
			"redis_version": version,
		},
		Fingerprint: MakeFingerprint("INT-SVC-001", host, port, "redis-noauth"),
	}
}

// CheckDockerAPI probes TCP 2375 for unauthenticated cleartext Docker Engine API (INT-SVC-002).
func CheckDockerAPI(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	endpoint := fmt.Sprintf("http://%s/version", net.JoinHostPort(host, strconv.Itoa(port)))
	body, status, err := httpGetBounded(ctx, endpoint, cfg, 8192)
	if err != nil || status != http.StatusOK {
		return nil
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil
	}
	apiVer, _ := payload["ApiVersion"].(string)
	ver, _ := payload["Version"].(string)
	if apiVer == "" || ver == "" {
		return nil
	}
	cleanVer := sanitizeBanner(ver)
	cleanAPIVer := sanitizeBanner(apiVer)
	return &model.Finding{
		CheckID:     "INT-SVC-002",
		Category:    model.CategoryExposedServices,
		Title:       "Unauthenticated Docker Daemon API Exposed",
		Severity:    model.SeverityCritical,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: fmt.Sprintf("The Docker Engine API (v%s, API %s) is exposed on port %d without authentication or TLS. Any user on the network can launch privileged containers and take full root control of the host.", cleanVer, cleanAPIVer, port),
		Remediation: "Disable TCP listener 2375 immediately (use the local Unix socket only), or require mutual TLS (mTLS) client certificates on port 2376 restricted to management hosts.",
		Evidence: map[string]any{
			"service":        "docker-api",
			"docker_version": cleanVer,
			"api_version":    cleanAPIVer,
		},
		Fingerprint: MakeFingerprint("INT-SVC-002", host, port, "docker-unauth"),
	}
}

// CheckMongoDB sends a pure-Go MongoDB OP_MSG listDatabases (nameOnly) probe on TCP 27017 (INT-SVC-003).
func CheckMongoDB(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	if _, err := conn.Write(buildMongoListDatabasesMsg()); err != nil {
		return nil
	}

	hdr := make([]byte, 16)
	if _, err := io.ReadFull(conn, hdr); err != nil {
		return nil
	}
	msgLen := int(binary.LittleEndian.Uint32(hdr[0:4]))
	responseTo := binary.LittleEndian.Uint32(hdr[8:12])
	opCode := binary.LittleEndian.Uint32(hdr[12:16])
	// Allow up to 1 MiB reply for large multi-database servers; verify responseTo matches our requestID (1).
	if opCode != 2013 || responseTo != 1 || msgLen < 26 || msgLen > (1<<20) {
		return nil
	}
	rest := make([]byte, msgLen-16)
	if _, err := io.ReadFull(conn, rest); err != nil {
		return nil
	}
	if len(rest) < 10 || rest[4] != 0 {
		return nil
	}
	doc := rest[5:]
	okVal, hasDatabases := parseMongoListDatabasesReply(doc)
	if !okVal || !hasDatabases {
		return nil
	}
	return &model.Finding{
		CheckID:     "INT-SVC-003",
		Category:    model.CategoryExposedServices,
		Title:       "Unauthenticated MongoDB Instance Exposed",
		Severity:    model.SeverityCritical,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "MongoDB allowed an unauthenticated 'listDatabases' command over the internal network, enabling unauthorized data extraction or destruction.",
		Remediation: "Enable MongoDB authorization (security.authorization: enabled), create least-privilege database users, enforce TLS, and bind to loopback or firewall-restricted subnets.",
		Evidence: map[string]any{
			"service":                 "mongodb",
			"unauthenticated_listing": true,
		},
		Fingerprint: MakeFingerprint("INT-SVC-003", host, port, "mongodb-noauth"),
	}
}

func buildMongoListDatabasesMsg() []byte {
	var fields bytes.Buffer
	fields.WriteByte(0x10)
	fields.WriteString("listDatabases\x00")
	_ = binary.Write(&fields, binary.LittleEndian, int32(1))
	fields.WriteByte(0x08)
	fields.WriteString("nameOnly\x00")
	fields.WriteByte(0x01)
	fields.WriteByte(0x02)
	fields.WriteString("$db\x00")
	_ = binary.Write(&fields, binary.LittleEndian, int32(6))
	fields.WriteString("admin\x00")
	fields.WriteByte(0x00)

	docLen := 4 + fields.Len()
	doc := make([]byte, docLen)
	binary.LittleEndian.PutUint32(doc[0:4], uint32(docLen))
	copy(doc[4:], fields.Bytes())

	total := 16 + 4 + 1 + len(doc)
	pkt := make([]byte, total)
	binary.LittleEndian.PutUint32(pkt[0:4], uint32(total))
	binary.LittleEndian.PutUint32(pkt[4:8], 1)     // requestID
	binary.LittleEndian.PutUint32(pkt[8:12], 0)    // responseTo
	binary.LittleEndian.PutUint32(pkt[12:16], 2013) // OP_MSG
	binary.LittleEndian.PutUint32(pkt[16:20], 0)   // flagBits
	pkt[20] = 0                                    // section kind 0 (Body)
	copy(pkt[21:], doc)
	return pkt
}

// parseMongoListDatabasesReply scans all standard BSON element types safely without aborting on valid types.
func parseMongoListDatabasesReply(doc []byte) (okOne bool, hasDatabases bool) {
	if len(doc) < 5 {
		return false, false
	}
	docLen := int(binary.LittleEndian.Uint32(doc[0:4]))
	if docLen < 5 || docLen > len(doc) {
		return false, false
	}
	i := 4
	end := docLen - 1
	for i < end {
		elemType := doc[i]
		i++
		if elemType == 0x00 {
			break
		}
		nul := bytes.IndexByte(doc[i:end], 0x00)
		if nul < 0 {
			break
		}
		key := string(doc[i : i+nul])
		i += nul + 1

		switch elemType {
		case 0x01: // double
			if i+8 > end {
				return okOne, hasDatabases
			}
			bits := binary.LittleEndian.Uint64(doc[i : i+8])
			if key == "ok" && bits == 0x3ff0000000000000 {
				okOne = true
			}
			i += 8
		case 0x02, 0x0d, 0x0e: // UTF-8 string, JS code, Symbol
			if i+4 > end {
				return okOne, hasDatabases
			}
			sLen := int(binary.LittleEndian.Uint32(doc[i : i+4]))
			if sLen < 1 || i+4+sLen > end {
				return okOne, hasDatabases
			}
			i += 4 + sLen
		case 0x03, 0x04, 0x0f: // embedded doc, array, code_w_s
			if i+4 > end {
				return okOne, hasDatabases
			}
			subLen := int(binary.LittleEndian.Uint32(doc[i : i+4]))
			if subLen < 5 || i+subLen > end {
				return okOne, hasDatabases
			}
			if key == "databases" && elemType == 0x04 {
				hasDatabases = true
			}
			i += subLen
		case 0x05: // binary: int32 len + 1-byte subtype + bytes
			if i+5 > end {
				return okOne, hasDatabases
			}
			bLen := int(binary.LittleEndian.Uint32(doc[i : i+4]))
			if bLen < 0 || i+5+bLen > end {
				return okOne, hasDatabases
			}
			i += 5 + bLen
		case 0x06, 0x0a, 0x7f, 0xff: // undefined, null, maxkey, minkey (0 bytes)
		case 0x07: // ObjectId (12 bytes)
			if i+12 > end {
				return okOne, hasDatabases
			}
			i += 12
		case 0x08: // bool (1 byte)
			if i+1 > end {
				return okOne, hasDatabases
			}
			i++
		case 0x09, 0x11, 0x12: // datetime, timestamp, int64 (8 bytes)
			if i+8 > end {
				return okOne, hasDatabases
			}
			if elemType == 0x12 {
				val := int64(binary.LittleEndian.Uint64(doc[i : i+8]))
				if key == "ok" && val == 1 {
					okOne = true
				}
			}
			i += 8
		case 0x0b: // regex: two cstrings
			n1 := bytes.IndexByte(doc[i:end], 0x00)
			if n1 < 0 {
				return okOne, hasDatabases
			}
			i += n1 + 1
			n2 := bytes.IndexByte(doc[i:end], 0x00)
			if n2 < 0 {
				return okOne, hasDatabases
			}
			i += n2 + 1
		case 0x0c: // DBPointer: string + 12-byte ObjectId
			if i+4 > end {
				return okOne, hasDatabases
			}
			sLen := int(binary.LittleEndian.Uint32(doc[i : i+4]))
			if sLen < 1 || i+4+sLen+12 > end {
				return okOne, hasDatabases
			}
			i += 4 + sLen + 12
		case 0x10: // int32 (4 bytes)
			if i+4 > end {
				return okOne, hasDatabases
			}
			val := int32(binary.LittleEndian.Uint32(doc[i : i+4]))
			if key == "ok" && val == 1 {
				okOne = true
			}
			i += 4
		case 0x13: // decimal128 (16 bytes)
			if i+16 > end {
				return okOne, hasDatabases
			}
			i += 16
		default:
			return okOne, hasDatabases
		}
	}
	return okOne, hasDatabases
}

// CheckElasticsearch probes TCP 9200 (HTTP and HTTPS fallback) for unauthenticated Elasticsearch / OpenSearch (INT-SVC-004).
func CheckElasticsearch(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	hostPort := net.JoinHostPort(host, strconv.Itoa(port))
	for _, scheme := range []string{"http", "https"} {
		body, status, err := httpGetBounded(ctx, fmt.Sprintf("%s://%s/", scheme, hostPort), cfg, 8192)
		if err != nil || status != http.StatusOK {
			continue
		}
		var payload map[string]any
		if err := json.Unmarshal(body, &payload); err != nil {
			continue
		}
		clusterName, _ := payload["cluster_name"].(string)
		verObj, _ := payload["version"].(map[string]any)
		verNum := ""
		if verObj != nil {
			verNum, _ = verObj["number"].(string)
		}
		if clusterName == "" || verNum == "" {
			continue
		}
		return &model.Finding{
			CheckID:     "INT-SVC-004",
			Category:    model.CategoryExposedServices,
			Title:       "Unauthenticated Elasticsearch / OpenSearch Exposed",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: fmt.Sprintf("Elasticsearch/OpenSearch cluster %q (v%s) responded over %s without authentication, exposing indexed logs and operational data.", sanitizeBanner(clusterName), sanitizeBanner(verNum), strings.ToUpper(scheme)),
			Remediation: "Enable built-in security (xpack.security.enabled: true or OpenSearch Security plugin), enforce HTTPS/TLS, and restrict port 9200 to authorized clients.",
			Evidence: map[string]any{
				"service":      "elasticsearch",
				"scheme":       scheme,
				"cluster_name": sanitizeBanner(clusterName),
				"version":      sanitizeBanner(verNum),
			},
			Fingerprint: MakeFingerprint("INT-SVC-004", host, port, "es-noauth"),
		}
	}
	return nil
}

// CheckMemcached probes TCP 11211 with 'version' + 'stats' to confirm unauthenticated command access (INT-SVC-005).
func CheckMemcached(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	if _, err := conn.Write([]byte("version\r\nstats\r\nquit\r\n")); err != nil {
		return nil
	}
	r := bufio.NewReader(io.LimitReader(conn, 4096))
	line, err := r.ReadString('\n')
	if err != nil {
		return nil
	}
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "VERSION ") {
		return nil
	}
	statsLine, err := r.ReadString('\n')
	if err != nil || !strings.HasPrefix(strings.TrimSpace(statsLine), "STAT ") {
		return nil
	}
	return &model.Finding{
		CheckID:     "INT-SVC-005",
		Category:    model.CategoryExposedServices,
		Title:       "Unauthenticated Memcached Service Exposed",
		Severity:    model.SeverityHigh,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "Memcached accepted unauthenticated 'version' and 'stats' commands over the internal network, allowing cache inspection or session/data poisoning.",
		Remediation: "Bind Memcached to 127.0.0.1 (-l 127.0.0.1), disable UDP (-U 0), and enable SASL/TLS if network access is required.",
		Evidence: map[string]any{
			"service":        "memcached",
			"version":        sanitizeBanner(strings.TrimPrefix(line, "VERSION ")),
			"stats_exposed":  true,
		},
		Fingerprint: MakeFingerprint("INT-SVC-005", host, port, "memcached-noauth"),
	}
}

// CheckFTP probes TCP 21 for anonymous FTP login (USER anonymous only) and cleartext FTP (INT-SVC-007).
// Servers that require Explicit FTPS (rejecting USER with a TLS/SSL-required error) are not falsely flagged.
func CheckFTP(ctx context.Context, host, hostname string, port int, cfg ProbeConfig) *model.Finding {
	conn, err := dialBounded(ctx, host, port, cfg)
	if err != nil {
		return nil
	}
	defer conn.Close()

	r := bufio.NewReader(io.LimitReader(conn, 4096))
	banner, err := readFTPResponse(r)
	if err != nil || !strings.HasPrefix(banner, "220") {
		return nil
	}

	anonAllowed := false
	tlsRequired := false
	if _, err := conn.Write([]byte("USER anonymous\r\n")); err == nil {
		resp, err := readFTPResponse(r)
		if err == nil {
			lresp := strings.ToLower(resp)
			if (strings.HasPrefix(resp, "530") || strings.HasPrefix(resp, "534") || strings.HasPrefix(resp, "550")) &&
				(strings.Contains(lresp, "tls") || strings.Contains(lresp, "ssl") || strings.Contains(lresp, "encrypt") || strings.Contains(lresp, "secure")) {
				tlsRequired = true
			} else if strings.HasPrefix(resp, "230") {
				anonAllowed = true
			} else if strings.HasPrefix(resp, "331") {
				if _, err := conn.Write([]byte("PASS cyphward-audit@example.invalid\r\n")); err == nil {
					passResp, err := readFTPResponse(r)
					if err == nil && strings.HasPrefix(passResp, "230") {
						anonAllowed = true
					}
				}
			}
		}
	}
	_, _ = conn.Write([]byte("QUIT\r\n"))

	if anonAllowed {
		return &model.Finding{
			CheckID:     "INT-SVC-007",
			Category:    model.CategoryExposedServices,
			Title:       "Anonymous FTP Login Enabled",
			Severity:    model.SeverityHigh,
			HostIP:      host,
			Hostname:    hostname,
			Port:        port,
			Protocol:    "tcp",
			Description: "The FTP server permitted login with the anonymous account over cleartext TCP, exposing hosted files without user authentication.",
			Remediation: "Disable anonymous FTP login and replace plaintext FTP with SFTP (SSH File Transfer Protocol).",
			Evidence: map[string]any{
				"service":         "ftp",
				"banner":          sanitizeBanner(banner),
				"anonymous_login": true,
			},
			Fingerprint: MakeFingerprint("INT-SVC-007", host, port, "ftp-anon"),
		}
	}
	if tlsRequired {
		return nil
	}

	return &model.Finding{
		CheckID:     "INT-SVC-007",
		Category:    model.CategoryExposedServices,
		Title:       "Cleartext FTP Service Exposed",
		Severity:    model.SeverityMedium,
		HostIP:      host,
		Hostname:    hostname,
		Port:        port,
		Protocol:    "tcp",
		Description: "An unencrypted FTP service accepted cleartext authentication commands on the internal network without enforcing Explicit FTPS.",
		Remediation: "Migrate file transfers to SFTP or enforce explicit FTPS (TLS) and disable plaintext authentication.",
		Evidence: map[string]any{
			"service":         "ftp",
			"banner":          sanitizeBanner(banner),
			"anonymous_login": false,
		},
		Fingerprint: MakeFingerprint("INT-SVC-007", host, port, "ftp-cleartext"),
	}
}

func readFTPResponse(r *bufio.Reader) (string, error) {
	line, err := r.ReadString('\n')
	if err != nil {
		return "", err
	}
	if len(line) >= 4 && line[3] == '-' {
		prefix := line[:3] + " "
		for {
			next, err := r.ReadString('\n')
			if err != nil {
				break
			}
			line = next
			if strings.HasPrefix(next, prefix) {
				break
			}
		}
	}
	return strings.TrimSpace(line), nil
}
