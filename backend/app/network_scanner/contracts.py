"""Strict Pydantic contracts, check catalog, and private CIDR validation for Network Scanner.

Matches the Go sensor wire format (`sensor/internal/model/types.go` & `sensor/internal/checks/catalog.go`)
while sanitizing control characters, bounding JSON & binary jsonb sizes, refusing non-private/IMDS CIDRs
on dashboard-queued runs, and rejecting unknown check IDs, IPv6 zone suffixes, or NaN/Infinity values.
"""
import hashlib
import ipaddress
import json
import math
import re
import unicodedata
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional, Sequence, Tuple, Union
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator, model_validator

MAX_CONTROL_BODY_BYTES = 64 * 1024          # enroll / heartbeat / claim / fail
MAX_REPORT_BODY_BYTES = 2 * 1024 * 1024     # ingest / complete (matches Go sensor 2 MiB cap)
MAX_EVIDENCE_JSON_BYTES = 14 * 1024         # safely under Postgres octet_length<=16384 & pg_column_size<=65536
MAX_EVIDENCE_NODES = 250                    # bounds uncompressed binary jsonb JEntry expansion
MAX_HOSTS_SNAPSHOT_BYTES = 512 * 1024       # safely under Postgres octet_length<=1MiB & pg_column_size<=2MiB
MAX_FINDINGS_INPUT = 4096                   # accepted raw input; deduplicated & capped to MAX_FINDINGS_STORED
MAX_FINDINGS_STORED = 1000
MAX_HOSTS_PER_RUN = 4096
MAX_PORTS_PER_HOST = 256
MAX_OPEN_PORTS_COUNT = MAX_HOSTS_PER_RUN * MAX_PORTS_PER_HOST  # 1,048,576
MAX_CIDRS = 64
MAX_EXCLUDED_CIDRS = 128
MAX_REQUESTED_PORTS = 256

Severity = Literal["critical", "high", "medium", "low", "info"]
Category = Literal["active_directory", "exposed_services", "remote_access", "internal_tls"]
FindingStatus = Literal["open", "resolved", "accepted"]
SensorStatus = Literal["pending_enrollment", "active", "paused", "revoked"]
TriggerMode = Literal["cli_oneshot", "dashboard_queued"]

_OS_ARCH_RE = re.compile(r"^[a-z0-9._-]{1,32}\Z")
_CLIENT_RUN_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}\Z")
_FINGERPRINT_RE = re.compile(r"^[0-9a-f]{32,64}\Z")
_ENROLL_TOKEN_RE = re.compile(r"^cws_enroll_[A-Za-z0-9_-]{16,128}\Z")
_SENSOR_KEY_RE = re.compile(r"^cws_live_[A-Za-z0-9_-]{16,128}\Z")
_WHITESPACE_CTRL_RE = re.compile(r"[\r\n\t]+")

# Canonical v1 check catalog — exact 1:1 mirror of sensor/internal/checks/catalog.go.
CHECK_CATALOG: Dict[str, Dict[str, str]] = {
    "INT-AD-001": {
        "id": "INT-AD-001",
        "category": "active_directory",
        "name": "SMBv1 Protocol Enabled",
        "severity": "critical",
    },
    "INT-AD-002": {
        "id": "INT-AD-002",
        "category": "active_directory",
        "name": "SMB Signing Not Required",
        "severity": "high",
    },
    "INT-AD-003": {
        "id": "INT-AD-003",
        "category": "active_directory",
        "name": "Anonymous or Cleartext LDAP Exposure",
        "severity": "high",
    },
    "INT-AD-004": {
        "id": "INT-AD-004",
        "category": "remote_access",
        "name": "Insecure Remote Administration (Telnet/WinRM/VNC/RDP-NLA)",
        "severity": "high",
    },
    "INT-SVC-001": {
        "id": "INT-SVC-001",
        "category": "exposed_services",
        "name": "Unauthenticated Redis",
        "severity": "critical",
    },
    "INT-SVC-002": {
        "id": "INT-SVC-002",
        "category": "exposed_services",
        "name": "Unauthenticated Docker Daemon API",
        "severity": "critical",
    },
    "INT-SVC-003": {
        "id": "INT-SVC-003",
        "category": "exposed_services",
        "name": "Unauthenticated MongoDB",
        "severity": "critical",
    },
    "INT-SVC-004": {
        "id": "INT-SVC-004",
        "category": "exposed_services",
        "name": "Unauthenticated Elasticsearch / OpenSearch",
        "severity": "high",
    },
    "INT-SVC-005": {
        "id": "INT-SVC-005",
        "category": "exposed_services",
        "name": "Unauthenticated Memcached",
        "severity": "high",
    },
    "INT-SVC-006": {
        "id": "INT-SVC-006",
        "category": "exposed_services",
        "name": "Exposed Internal Admin Panels",
        "severity": "high",
    },
    "INT-SVC-007": {
        "id": "INT-SVC-007",
        "category": "exposed_services",
        "name": "Cleartext or Anonymous FTP",
        "severity": "high",
    },
    "INT-TLS-001": {
        "id": "INT-TLS-001",
        "category": "internal_tls",
        "name": "Weak Internal TLS or Expired Certificate",
        "severity": "high",
    },
}

SEVERITY_RANK: Dict[str, int] = {
    "critical": 5,
    "high": 4,
    "medium": 3,
    "low": 2,
    "info": 1,
}

# Unconditionally blocked ranges mirroring sensor/internal/scope/scope.go.
_ALLOWED_PRIVATE_V4: Tuple[ipaddress.IPv4Network, ...] = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
    ipaddress.IPv4Network("100.64.0.0/10"),  # RFC 6598 CGNAT (excluding Alibaba IMDS below)
)
_ALLOWED_PRIVATE_V6: Tuple[ipaddress.IPv6Network, ...] = (
    ipaddress.IPv6Network("fc00::/7"),       # RFC 4193 ULA (excluding AWS IPv6 IMDS below)
)
_DENY_V4: Tuple[ipaddress.IPv4Network, ...] = (
    ipaddress.IPv4Network("0.0.0.0/8"),
    ipaddress.IPv4Network("127.0.0.0/8"),
    ipaddress.IPv4Network("169.254.0.0/16"),
    ipaddress.IPv4Network("100.100.100.200/32"),  # Alibaba Cloud IMDS
    ipaddress.IPv4Network("168.63.129.16/32"),    # Azure WireServer
    ipaddress.IPv4Network("224.0.0.0/4"),
    ipaddress.IPv4Network("240.0.0.0/4"),
)
_DENY_V6: Tuple[ipaddress.IPv6Network, ...] = (
    ipaddress.IPv6Network("::/128"),
    ipaddress.IPv6Network("::1/128"),
    ipaddress.IPv6Network("fe80::/10"),
    ipaddress.IPv6Network("ff00::/8"),
    ipaddress.IPv6Network("fd00:ec2::254/128"),   # AWS EC2 IPv6 IMDS
    ipaddress.IPv6Network("64:ff9b::/96"),        # NAT64
    ipaddress.IPv6Network("64:ff9b:1::/48"),      # Local-use NAT64
    ipaddress.IPv6Network("2001::/32"),           # Teredo
    ipaddress.IPv6Network("2002::/16"),           # 6to4
)

IPNet = Union[ipaddress.IPv4Network, ipaddress.IPv6Network]


def contains_control_chars(value: str) -> bool:
    for ch in value:
        code = ord(ch)
        if code < 0x20 or code == 0x7F or unicodedata.category(ch) == "Cc":
            return True
    return False


def sanitize_single_line(value: str, *, max_len: int) -> str:
    """Collapse newlines/tabs to spaces, strip remaining control chars, trim, and cap length."""
    text = _WHITESPACE_CTRL_RE.sub(" ", str(value or ""))
    cleaned = "".join(
        ch for ch in text
        if ord(ch) >= 0x20 and ord(ch) != 0x7F and unicodedata.category(ch) != "Cc"
    ).strip()
    if len(cleaned) > max_len:
        return cleaned[:max_len].rstrip()
    return cleaned


def _normalize_network(raw: str) -> IPNet:
    text = (raw or "").strip()
    if not text or len(text) > 64 or "%" in text or contains_control_chars(text):
        raise ValueError(f"Invalid CIDR or IP '{raw}'.")
    try:
        net = ipaddress.ip_network(text, strict=False)
    except ValueError as exc:
        raise ValueError(f"Invalid CIDR or IP '{raw}'.") from exc
    if isinstance(net, ipaddress.IPv6Network):
        mapped_base = ipaddress.IPv6Network("::ffff:0:0/96")
        if net.overlaps(mapped_base):
            if net.prefixlen < 96:
                raise ValueError(f"IPv4-mapped IPv6 CIDR '{raw}' is too broad.")
            v4_int = int(net.network_address) & 0xFFFFFFFF
            v4_prefix = net.prefixlen - 96
            return ipaddress.IPv4Network((v4_int, v4_prefix), strict=False)
    return net


def validate_private_cidr(raw: str) -> str:
    """Validate and normalize a private RFC1918/CGNAT/ULA CIDR; refuse public, loopback, zone IDs, and IMDS."""
    net = _normalize_network(raw)
    if isinstance(net, ipaddress.IPv4Network):
        if any(net.overlaps(deny) for deny in _DENY_V4):
            raise ValueError(f"CIDR '{raw}' overlaps a blocked address range (loopback/link-local/IMDS/multicast).")
        if not any(net.subnet_of(allowed) for allowed in _ALLOWED_PRIVATE_V4):
            raise ValueError(f"CIDR '{raw}' must be inside a private network range (RFC1918/RFC6598).")
    else:
        if any(net.overlaps(deny) for deny in _DENY_V6):
            raise ValueError(f"CIDR '{raw}' overlaps a blocked IPv6 range.")
        if not any(net.subnet_of(allowed) for allowed in _ALLOWED_PRIVATE_V6):
            raise ValueError(f"CIDR '{raw}' must be inside an RFC4193 private IPv6 ULA range (fc00::/7).")
    return str(net)


def validate_cidr_syntax(raw: str) -> str:
    """Validate syntax of an excluded or reported CIDR (e.g. a sensor's local-only exclusion list)."""
    return str(_normalize_network(raw))


def validate_ip_address(raw: str) -> str:
    text = (raw or "").strip()
    if not text or len(text) > 64 or "%" in text or contains_control_chars(text):
        raise ValueError(f"Invalid IP address '{raw}'.")
    try:
        addr = ipaddress.ip_address(text)
    except ValueError as exc:
        raise ValueError(f"Invalid IP address '{raw}'.") from exc
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return str(addr.ipv4_mapped)
    return str(addr)


def ip_in_cidrs(ip_str: str, cidrs: Sequence[str]) -> bool:
    """Return True if ip_str belongs to at least one CIDR in cidrs."""
    if not cidrs:
        return False
    try:
        addr = ipaddress.ip_address(validate_ip_address(ip_str))
    except ValueError:
        return False
    for raw in cidrs:
        try:
            net = _normalize_network(raw)
        except ValueError:
            continue
        if addr.version == net.version and addr in net:
            return True
    return False


def _sanitize_json_value(value: Any, *, depth: int = 0, budget: Optional[List[int]] = None) -> Any:
    if budget is None:
        budget = [MAX_EVIDENCE_NODES]
    if depth > 6 or budget[0] <= 0:
        return "[truncated]"
    budget[0] -= 1
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            raise ValueError("Evidence contains non-finite float values.")
        return value
    if isinstance(value, str):
        return sanitize_single_line(value, max_len=1000)
    if isinstance(value, list):
        out_list: List[Any] = []
        for item in value[:100]:
            if budget[0] <= 0:
                break
            out_list.append(_sanitize_json_value(item, depth=depth + 1, budget=budget))
        return out_list
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= 100 or budget[0] <= 0:
                break
            key = sanitize_single_line(str(k), max_len=128)
            if not key:
                continue
            out[key] = _sanitize_json_value(v, depth=depth + 1, budget=budget)
        return out
    return sanitize_single_line(str(value), max_len=500)


def validate_enrollment_token_format(token: str) -> str:
    cleaned = (token or "").strip()
    if not _ENROLL_TOKEN_RE.match(cleaned):
        raise ValueError("Invalid enrollment token format.")
    return cleaned


def validate_sensor_key_format(key: str) -> str:
    cleaned = (key or "").strip()
    if not _SENSOR_KEY_RE.match(cleaned):
        raise ValueError("Invalid sensor API key format.")
    return cleaned


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ── Dashboard request bodies ──────────────────────────────────────────────
class CreateSensorBody(_Strict):
    name: str = Field(min_length=2, max_length=100)

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: str) -> str:
        cleaned = v.strip()
        if len(cleaned) < 2 or len(cleaned) > 100:
            raise ValueError("Sensor name must be between 2 and 100 characters.")
        if contains_control_chars(cleaned):
            raise ValueError("Sensor name contains invalid control characters.")
        return cleaned


class UpdateSensorBody(_Strict):
    name: Optional[str] = Field(default=None, min_length=2, max_length=100)
    status: Optional[Literal["active", "paused"]] = None

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if len(cleaned) < 2 or len(cleaned) > 100:
            raise ValueError("Sensor name must be between 2 and 100 characters.")
        if contains_control_chars(cleaned):
            raise ValueError("Sensor name contains invalid control characters.")
        return cleaned

    @model_validator(mode="after")
    def _require_any(self) -> "UpdateSensorBody":
        if self.name is None and self.status is None:
            raise ValueError("At least one field (name or status) must be supplied.")
        return self


class QueueRunBody(_Strict):
    requested_cidrs: Optional[List[str]] = Field(default=None, max_length=MAX_CIDRS)
    ports: Optional[List[StrictInt]] = Field(default=None, max_length=MAX_REQUESTED_PORTS)

    @field_validator("requested_cidrs")
    @classmethod
    def _validate_cidrs(cls, v: Optional[List[str]]) -> Optional[List[str]]:
        if v is None:
            return None
        dedup: List[str] = []
        seen = set()
        for raw in v:
            norm = validate_private_cidr(raw)
            if norm not in seen:
                seen.add(norm)
                dedup.append(norm)
        return dedup

    @field_validator("ports")
    @classmethod
    def _validate_ports(cls, v: Optional[List[int]]) -> Optional[List[int]]:
        if v is None:
            return None
        out: List[int] = []
        seen = set()
        for p in v:
            if p < 1 or p > 65535:
                raise ValueError(f"Invalid TCP port '{p}'. Must be between 1 and 65535.")
            if p not in seen:
                seen.add(p)
                out.append(p)
        return out


class UpdateFindingBody(_Strict):
    status: FindingStatus
    accepted_note: Optional[str] = Field(default=None, max_length=500)

    @field_validator("accepted_note")
    @classmethod
    def _clean_note(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            return None
        if contains_control_chars(cleaned):
            raise ValueError("Accepted note contains invalid control characters.")
        return cleaned

    @model_validator(mode="after")
    def _validate_note_for_status(self) -> "UpdateFindingBody":
        if self.status != "accepted" and self.accepted_note is not None:
            self.accepted_note = None
        return self


# ── Sensor machine-auth payloads (exact match to sensor/internal/model/types.go) ─
def _coerce_list(v: Any) -> Any:
    return [] if v is None else v


def _coerce_dict(v: Any) -> Any:
    return {} if v is None else v


def _pre_truncate_str(v: Any, *, max_len: int) -> Any:
    if not isinstance(v, str):
        return v
    return sanitize_single_line(v, max_len=max_len)


class EnrollPayload(_Strict):
    token: str = Field(min_length=20, max_length=256)
    name: Optional[str] = Field(default=None, max_length=100)
    hostname: str = Field(min_length=1, max_length=255)
    os: str = Field(min_length=1, max_length=32)
    arch: str = Field(min_length=1, max_length=32)
    sensor_version: str = Field(min_length=1, max_length=64)
    allowed_cidrs: List[str] = Field(default_factory=list, max_length=MAX_CIDRS)

    @field_validator("allowed_cidrs", mode="before")
    @classmethod
    def _none_cidrs(cls, v: Any) -> Any:
        return _coerce_list(v)

    @field_validator("hostname", mode="before")
    @classmethod
    def _pre_hostname(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=255)

    @field_validator("sensor_version", mode="before")
    @classmethod
    def _pre_version(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=64)

    @field_validator("token")
    @classmethod
    def _check_token(cls, v: str) -> str:
        return validate_enrollment_token_format(v)

    @field_validator("name", mode="before")
    @classmethod
    def _check_name(cls, v: Any) -> Optional[str]:
        if v is None:
            return None
        if not isinstance(v, str):
            raise ValueError("Sensor name must be a string.")
        cleaned = sanitize_single_line(v, max_len=100)
        if not cleaned:
            return None
        if len(cleaned) < 2:
            raise ValueError("Sensor name must be at least 2 characters.")
        return cleaned

    @field_validator("os", "arch")
    @classmethod
    def _check_os_arch(cls, v: str) -> str:
        cleaned = (v or "").strip().lower()
        if not _OS_ARCH_RE.match(cleaned):
            raise ValueError(f"Invalid os/arch identifier '{v}'.")
        return cleaned

    @field_validator("allowed_cidrs")
    @classmethod
    def _check_cidrs(cls, v: List[str]) -> List[str]:
        out: List[str] = []
        seen = set()
        for raw in v:
            norm = validate_cidr_syntax(raw)
            if norm not in seen:
                seen.add(norm)
                out.append(norm)
        return out


class HeartbeatPayload(_Strict):
    hostname: str = Field(min_length=1, max_length=255)
    os: str = Field(min_length=1, max_length=32)
    arch: str = Field(min_length=1, max_length=32)
    sensor_version: str = Field(min_length=1, max_length=64)
    allowed_cidrs: List[str] = Field(default_factory=list, max_length=MAX_CIDRS)
    # None: older sensor omitted field; "": daemon explicitly idle; UUID: actively running job ID.
    active_run_id: Optional[str] = Field(default=None, max_length=64)
    # Optional runtime mode: "daemon" (default/legacy) or "cli_oneshot" (updates liveness only, never alters leases/CIDRs).
    mode: Optional[Literal["daemon", "cli_oneshot"]] = None

    @field_validator("allowed_cidrs", mode="before")
    @classmethod
    def _none_cidrs(cls, v: Any) -> Any:
        return _coerce_list(v)

    @field_validator("hostname", mode="before")
    @classmethod
    def _pre_hostname(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=255)

    @field_validator("sensor_version", mode="before")
    @classmethod
    def _pre_version(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=64)

    @field_validator("os", "arch")
    @classmethod
    def _check_os_arch(cls, v: str) -> str:
        cleaned = (v or "").strip().lower()
        if not _OS_ARCH_RE.match(cleaned):
            raise ValueError(f"Invalid os/arch identifier '{v}'.")
        return cleaned

    @field_validator("allowed_cidrs")
    @classmethod
    def _check_cidrs(cls, v: List[str]) -> List[str]:
        out: List[str] = []
        seen = set()
        for raw in v:
            norm = validate_cidr_syntax(raw)
            if norm not in seen:
                seen.add(norm)
                out.append(norm)
        return out

    @field_validator("active_run_id")
    @classmethod
    def _check_active_run_id(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if cleaned == "":
            return ""
        try:
            return str(UUID(cleaned))
        except ValueError as exc:
            raise ValueError("Invalid active_run_id UUID.") from exc


class PortResultPayload(_Strict):
    port: StrictInt = Field(ge=1, le=65535)
    protocol: Literal["tcp", "udp"] = "tcp"
    service: str = Field(default="", max_length=64)
    banner: Optional[str] = Field(default=None, max_length=512)

    @field_validator("service", mode="before")
    @classmethod
    def _clean_service(cls, v: Any) -> Any:
        if v is None:
            return ""
        return _pre_truncate_str(v, max_len=64)

    @field_validator("banner", mode="before")
    @classmethod
    def _clean_banner(cls, v: Any) -> Any:
        if v is None:
            return None
        if not isinstance(v, str):
            return v
        cleaned = sanitize_single_line(v, max_len=512)
        return cleaned or None


class HostResultPayload(_Strict):
    ip: str = Field(min_length=3, max_length=64)
    hostname: Optional[str] = Field(default=None, max_length=255)
    open_ports: List[PortResultPayload] = Field(default_factory=list, max_length=MAX_PORTS_PER_HOST)

    @field_validator("open_ports", mode="before")
    @classmethod
    def _none_ports(cls, v: Any) -> Any:
        return _coerce_list(v)

    @field_validator("ip")
    @classmethod
    def _check_ip(cls, v: str) -> str:
        return validate_ip_address(v)

    @field_validator("hostname", mode="before")
    @classmethod
    def _clean_hostname(cls, v: Any) -> Any:
        if v is None:
            return None
        if not isinstance(v, str):
            return v
        cleaned = sanitize_single_line(v, max_len=255)
        return cleaned or None


class FindingPayload(_Strict):
    check_id: str = Field(min_length=5, max_length=32)
    category: Category
    title: str = Field(min_length=2, max_length=200)
    severity: Severity
    host_ip: str = Field(min_length=3, max_length=64)
    hostname: Optional[str] = Field(default=None, max_length=255)
    port: StrictInt = Field(ge=1, le=65535)
    protocol: Literal["tcp", "udp"] = "tcp"
    description: str = Field(min_length=2, max_length=1000)
    remediation: str = Field(min_length=2, max_length=1000)
    evidence: Dict[str, Any] = Field(default_factory=dict)
    fingerprint: Optional[str] = Field(default=None, max_length=64)

    @field_validator("evidence", mode="before")
    @classmethod
    def _none_evidence(cls, v: Any) -> Any:
        return _coerce_dict(v)

    @field_validator("title", mode="before")
    @classmethod
    def _pre_title(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=200)

    @field_validator("hostname", mode="before")
    @classmethod
    def _pre_hostname(cls, v: Any) -> Any:
        if v is None:
            return None
        if not isinstance(v, str):
            return v
        cleaned = sanitize_single_line(v, max_len=255)
        return cleaned or None

    @field_validator("description", "remediation", mode="before")
    @classmethod
    def _pre_body(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=1000)

    @field_validator("check_id")
    @classmethod
    def _check_catalog_id(cls, v: str) -> str:
        cid = (v or "").strip().upper()
        if cid not in CHECK_CATALOG:
            raise ValueError(f"Unknown check_id '{v}'.")
        return cid

    @field_validator("host_ip")
    @classmethod
    def _check_ip(cls, v: str) -> str:
        return validate_ip_address(v)

    @field_validator("evidence")
    @classmethod
    def _clean_evidence(cls, v: Dict[str, Any]) -> Dict[str, Any]:
        sanitized = _sanitize_json_value(v)
        if not isinstance(sanitized, dict):
            raise ValueError("Evidence must be a JSON object.")
        encoded = json.dumps(sanitized, separators=(",", ":")).encode("utf-8")
        if len(encoded) > MAX_EVIDENCE_JSON_BYTES:
            raise ValueError("Finding evidence exceeds size limit.")
        return sanitized

    @model_validator(mode="after")
    def _align_category_and_fingerprint(self) -> "FindingPayload":
        # Enforce canonical category from server catalog so spoofed categories can't bypass filters.
        self.category = CHECK_CATALOG[self.check_id]["category"]  # type: ignore[assignment]
        fp = (self.fingerprint or "").strip().lower()
        if not _FINGERPRINT_RE.match(fp):
            raw = f"{self.check_id}|{self.host_ip}|{self.port}|{self.title}".encode("utf-8")
            fp = hashlib.sha256(raw).hexdigest()[:32]
        self.fingerprint = fp
        return self


class FindingsSummaryPayload(_Strict):
    critical: int = Field(default=0, ge=0)
    high: int = Field(default=0, ge=0)
    medium: int = Field(default=0, ge=0)
    low: int = Field(default=0, ge=0)
    info: int = Field(default=0, ge=0)
    total: int = Field(default=0, ge=0)


class ScanReportPayload(_Strict):
    client_run_id: str = Field(min_length=8, max_length=128)
    sensor_version: str = Field(min_length=1, max_length=64)
    trigger_mode: TriggerMode = "cli_oneshot"
    requested_cidrs: List[str] = Field(default_factory=list, max_length=MAX_CIDRS)
    effective_cidrs: List[str] = Field(default_factory=list, max_length=MAX_CIDRS)
    excluded_cidrs: List[str] = Field(default_factory=list, max_length=MAX_EXCLUDED_CIDRS)
    effective_ports: List[StrictInt] = Field(default_factory=list, max_length=MAX_REQUESTED_PORTS)
    started_at: datetime
    completed_at: datetime
    hosts_targeted: int = Field(default=0, ge=0, le=MAX_HOSTS_PER_RUN)
    hosts_discovered: int = Field(default=0, ge=0, le=MAX_HOSTS_PER_RUN)
    open_ports_count: int = Field(default=0, ge=0, le=MAX_OPEN_PORTS_COUNT)
    truncated: bool = False
    total_findings_before_truncation: int = Field(default=0, ge=0)
    findings_summary: FindingsSummaryPayload = Field(default_factory=FindingsSummaryPayload)
    # "two_stage": only the hosts in probed_hosts were probed on every effective port. Absent means a
    # full sweep (every pre-v0.3.0 sensor), where every targeted host was fully probed.
    discovery_mode: Literal["full", "two_stage"] = "full"
    probed_hosts: List[str] = Field(default_factory=list, max_length=MAX_HOSTS_PER_RUN)
    hosts: List[HostResultPayload] = Field(default_factory=list, max_length=MAX_HOSTS_PER_RUN)
    findings: List[FindingPayload] = Field(default_factory=list, max_length=MAX_FINDINGS_INPUT)

    @field_validator(
        "requested_cidrs", "effective_cidrs", "excluded_cidrs", "effective_ports", "probed_hosts", "hosts", "findings",
        mode="before",
    )
    @classmethod
    def _none_lists(cls, v: Any) -> Any:
        return _coerce_list(v)

    @field_validator("sensor_version", mode="before")
    @classmethod
    def _pre_version(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=64)

    @field_validator("probed_hosts")
    @classmethod
    def _check_probed_hosts(cls, v: List[str]) -> List[str]:
        return [validate_ip_address(item) for item in v]

    @field_validator("client_run_id")
    @classmethod
    def _check_run_id(cls, v: str) -> str:
        cleaned = (v or "").strip()
        if not _CLIENT_RUN_ID_RE.match(cleaned):
            raise ValueError("Invalid client_run_id.")
        return cleaned

    @field_validator("requested_cidrs", "effective_cidrs", "excluded_cidrs")
    @classmethod
    def _validate_cidr_list(cls, v: List[str]) -> List[str]:
        out: List[str] = []
        seen = set()
        for raw in v:
            norm = validate_cidr_syntax(raw)
            if norm not in seen:
                seen.add(norm)
                out.append(norm)
        return out

    @field_validator("effective_ports")
    @classmethod
    def _validate_effective_ports(cls, v: List[int]) -> List[int]:
        out: List[int] = []
        seen = set()
        for p in v:
            if p < 1 or p > 65535:
                raise ValueError(f"Invalid effective port '{p}'.")
            if p not in seen:
                seen.add(p)
                out.append(p)
        return out

    @model_validator(mode="after")
    def _check_timestamps(self) -> "ScanReportPayload":
        # Normalize naive timestamps to UTC and guard against backwards NTP steps.
        if self.started_at.tzinfo is None:
            self.started_at = self.started_at.replace(tzinfo=timezone.utc)
        if self.completed_at.tzinfo is None:
            self.completed_at = self.completed_at.replace(tzinfo=timezone.utc)
        if self.completed_at < self.started_at:
            self.completed_at = self.started_at
        return self


class RunFailurePayload(_Strict):
    error_message: str = Field(min_length=1, max_length=1000)

    @field_validator("error_message", mode="before")
    @classmethod
    def _pre_err(cls, v: Any) -> Any:
        return _pre_truncate_str(v, max_len=1000)


ProgressPhase = Literal["discovering_hosts", "probing_ports", "running_checks", "uploading"]


class RunProgressPayload(_Strict):
    phase: ProgressPhase
    percent: StrictInt = Field(ge=0, le=100)
    probes_completed: StrictInt = Field(default=0, ge=0, le=2000000)
    probes_total: StrictInt = Field(default=0, ge=0, le=2000000)
    hosts_targeted: StrictInt = Field(default=0, ge=0, le=4096)
    live_hosts: StrictInt = Field(default=0, ge=0, le=4096)
    open_ports: StrictInt = Field(default=0, ge=0, le=1048576)
    findings_so_far: StrictInt = Field(default=0, ge=0, le=10000)
    current_target: Optional[str] = Field(default=None, max_length=128)
    recent_events: List[str] = Field(default_factory=list, max_length=25)
    hosts: List[HostResultPayload] = Field(default_factory=list, max_length=100)

    @field_validator("recent_events", "hosts", mode="before")
    @classmethod
    def _none_lists(cls, v: Any) -> Any:
        return _coerce_list(v)

    @field_validator("current_target", mode="before")
    @classmethod
    def _clean_target(cls, v: Any) -> Optional[str]:
        if v is None:
            return None
        cleaned = _pre_truncate_str(v, max_len=128)
        return cleaned or None

    @field_validator("recent_events")
    @classmethod
    def _clean_events(cls, v: List[str]) -> List[str]:
        out: List[str] = []
        for item in v[-20:]:
            cleaned = sanitize_single_line(item, max_len=240)
            if cleaned:
                out.append(cleaned)
        return out


def deduplicate_and_cap_findings(
    findings: Sequence[FindingPayload],
    *,
    already_truncated: bool = False,
    reported_total_before: int = 0,
) -> Tuple[List[FindingPayload], bool, int]:
    """Deduplicate by fingerprint (keeping highest severity), cap to MAX_FINDINGS_STORED, and return truncation state."""
    by_fp: Dict[str, FindingPayload] = {}
    for item in findings:
        fp = item.fingerprint or ""
        existing = by_fp.get(fp)
        if existing is None or SEVERITY_RANK.get(item.severity, 0) > SEVERITY_RANK.get(existing.severity, 0):
            by_fp[fp] = item

    unique_list = list(by_fp.values())
    total_unique = len(unique_list)
    truncated = bool(already_truncated)
    total_before = max(reported_total_before, total_unique) if truncated else total_unique

    if total_unique > MAX_FINDINGS_STORED:
        unique_list.sort(
            key=lambda f: (-SEVERITY_RANK.get(f.severity, 0), f.check_id, f.host_ip, f.port, f.fingerprint or "")
        )
        unique_list = unique_list[:MAX_FINDINGS_STORED]
        truncated = True
        total_before = max(reported_total_before, total_unique)

    # Sort deterministically by fingerprint so Postgres upsert lock order is always consistent.
    unique_list.sort(key=lambda f: f.fingerprint or "")
    return unique_list, truncated, total_before


def compute_findings_summary(findings: Sequence[FindingPayload]) -> Dict[str, int]:
    counts = {"critical": 0, "high": 0, "medium": 0, "low": 0, "info": 0, "total": 0}
    for f in findings:
        if f.severity in counts:
            counts[f.severity] += 1
            counts["total"] += 1
    return counts


def cap_hosts_snapshot(hosts: Sequence[HostResultPayload]) -> List[Dict[str, Any]]:
    """Serialize hosts bounded well beneath PostgreSQL's 1 MiB text / 2 MiB jsonb limits."""
    serialized = [h.model_dump(exclude_none=True) for h in hosts]
    encoded = json.dumps(serialized, separators=(",", ":")).encode("utf-8")
    if len(encoded) <= MAX_HOSTS_SNAPSHOT_BYTES:
        return serialized
    # Strip banners first, then truncate trailing hosts if still oversized.
    for h in serialized:
        for p in h.get("open_ports", []):
            p.pop("banner", None)
    encoded = json.dumps(serialized, separators=(",", ":")).encode("utf-8")
    if len(encoded) <= MAX_HOSTS_SNAPSHOT_BYTES:
        return serialized
    capped: List[Dict[str, Any]] = []
    running = 2
    for h in serialized:
        item_len = len(json.dumps(h, separators=(",", ":")).encode("utf-8")) + 1
        if running + item_len > MAX_HOSTS_SNAPSHOT_BYTES:
            break
        capped.append(h)
        running += item_len
    return capped
