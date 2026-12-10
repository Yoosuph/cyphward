#!/bin/sh
# Cyphward Network Sensor installer for Linux and macOS (amd64 / arm64).
#
# User install (~/.local/bin or /usr/local/bin):
#   curl -fsSL https://cyphward.com/install-sensor.sh | sh
#
# System-wide root-owned install (/usr/local/bin, required for systemd service):
#   curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh
#
# Optional environment overrides:
#   CYPHWARD_SENSOR_VERSION=v0.3.2     Pin a specific release tag (default: v0.3.2)
#   CYPHWARD_INSTALL_DIR=/path/to/bin  Custom destination directory

set -eu

REPO="Yoosuph/cyphward"
DEFAULT_VERSION="v0.3.2"
VERSION="${CYPHWARD_SENSOR_VERSION:-$DEFAULT_VERSION}"
BIN_NAME="cyphward-sensor"
NL='
'

fail() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

info() {
  printf '[cyphward] %s\n' "$1"
}

# Reject multiline values explicitly before grep (grep splits on newlines).
case "$VERSION" in
  *"$NL"*) fail "Invalid CYPHWARD_SENSOR_VERSION (must be a single line)" ;;
esac
if ! printf '%s\n' "$VERSION" | LC_ALL=C grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$'; then
  fail "Invalid CYPHWARD_SENSOR_VERSION '$VERSION' (expected e.g. v0.2.0)"
fi

OS_RAW="$(uname -s 2>/dev/null || true)"
case "$OS_RAW" in
  Linux)  OS="linux" ;;
  Darwin) OS="darwin" ;;
  *)      fail "Unsupported operating system '$OS_RAW'. Supported: Linux, macOS (use install-sensor.ps1 on Windows)." ;;
esac

ARCH_RAW="$(uname -m 2>/dev/null || true)"
case "$ARCH_RAW" in
  x86_64|amd64)  ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)             fail "Unsupported CPU architecture '$ARCH_RAW'. Supported: amd64 (x86_64), arm64 (aarch64)." ;;
esac

ASSET="${BIN_NAME}-${OS}-${ARCH}"
RELEASE_TAG="sensor-${VERSION}"
BASE_URL="https://github.com/${REPO}/releases/download/${RELEASE_TAG}"

if [ -n "${CYPHWARD_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="$CYPHWARD_INSTALL_DIR"
  case "$INSTALL_DIR" in
    *"$NL"*) fail "CYPHWARD_INSTALL_DIR contains invalid control characters" ;;
  esac
  if printf '%s' "$INSTALL_DIR" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    fail "CYPHWARD_INSTALL_DIR contains invalid control characters"
  fi
elif [ "$(id -u)" -eq 0 ]; then
  INSTALL_DIR="/usr/local/bin"
elif [ -d "/usr/local/bin" ] && [ -w "/usr/local/bin" ]; then
  INSTALL_DIR="/usr/local/bin"
else
  [ -n "${HOME:-}" ] || fail "HOME is not set; specify CYPHWARD_INSTALL_DIR explicitly."
  INSTALL_DIR="${HOME}/.local/bin"
fi

# Normalize trailing slash (except root "/") for reliable PATH matching.
if [ "$INSTALL_DIR" != "/" ]; then
  INSTALL_DIR="${INSTALL_DIR%/}"
fi

download_file() {
  url="$1"
  dest="$2"
  case "$url" in
    https://*) ;;
    *) fail "Refusing non-HTTPS download URL: $url" ;;
  esac
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 --retry-delay 1 -o "$dest" "$url"
    return
  fi
  if command -v wget >/dev/null 2>&1 && wget --help 2>&1 | grep -q -- '--max-redirect'; then
    # Manually follow at most 5 redirects so wget can never downgrade HTTPS -> HTTP.
    cur_url="$url"
    hop=0
    while [ "$hop" -lt 6 ]; do
      case "$cur_url" in
        https://*) ;;
        *) fail "Refusing non-HTTPS redirect target: $cur_url" ;;
      esac
      hdr_file="${TMP_DIR}/wget-headers.${hop}"
      if wget -q --tries=3 --max-redirect=0 --server-response -O "$dest" "$cur_url" 2>"$hdr_file"; then
        return
      fi
      loc="$(awk '/^[[:space:]]*[Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*/ { sub(/^[[:space:]]*[Ll][Oo][Cc][Aa][Tt][Ii][Oo][Nn]:[[:space:]]*/, ""); sub(/\r$/, ""); print; exit }' "$hdr_file")"
      if [ -z "$loc" ]; then
        fail "Failed to download ${cur_url}"
      fi
      cur_url="$loc"
      hop=$((hop + 1))
    done
    fail "Too many HTTPS redirects while downloading ${url}"
  fi
  fail "curl is required for TLS 1.2+ verified installation. Install curl or download manually from https://github.com/${REPO}/releases/tag/${RELEASE_TAG}"
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    fail "No SHA-256 tool found (need sha256sum, shasum, or openssl). Refusing to install unverified binary."
  fi
}

TMP_BASE="${TMPDIR:-/tmp}"
if [ "$TMP_BASE" != "/" ]; then
  TMP_BASE="${TMP_BASE%/}"
fi
TMP_DIR="$(mktemp -d "${TMP_BASE}/cyphward-sensor.XXXXXX")"
STAGE_PATH=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$STAGE_PATH" ]; then
    rm -f "$STAGE_PATH"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CHECKSUMS_FILE="${TMP_DIR}/SHA256SUMS.txt"
BIN_TMP="${TMP_DIR}/${ASSET}"

info "Platform: ${OS}/${ARCH}; install directory: ${INSTALL_DIR}"
EXISTING_VERSION=""
if [ -x "${INSTALL_DIR}/${BIN_NAME}" ] && [ ! -L "${INSTALL_DIR}/${BIN_NAME}" ]; then
  if command -v timeout >/dev/null 2>&1; then
    EXISTING_VERSION="$(timeout 5 "${INSTALL_DIR}/${BIN_NAME}" version 2>/dev/null | head -n 1 | awk '{print $2}' || true)"
  else
    EXISTING_VERSION="$("${INSTALL_DIR}/${BIN_NAME}" version 2>/dev/null | head -n 1 | awk '{print $2}' || true)"
  fi
fi
if [ -n "$EXISTING_VERSION" ]; then
  info "Found ${BIN_NAME} ${EXISTING_VERSION}; upgrading to ${VERSION#v}"
else
  info "No existing ${BIN_NAME} found; installing ${VERSION#v}"
fi
info "Downloading ${ASSET} (${RELEASE_TAG}) and SHA256SUMS.txt from github.com/${REPO}..."
download_file "${BASE_URL}/SHA256SUMS.txt" "$CHECKSUMS_FILE"
download_file "${BASE_URL}/${ASSET}" "$BIN_TMP"

EXPECTED_SHA="$(awk -v target="$ASSET" '$2 == target || $2 == "*" target { print tolower($1); exit }' "$CHECKSUMS_FILE")"
case "$EXPECTED_SHA" in
  *"$NL"*) fail "Malformed SHA256SUMS.txt entry for '${ASSET}'" ;;
esac
if ! printf '%s\n' "$EXPECTED_SHA" | LC_ALL=C grep -Eq '^[0-9a-f]{64}$'; then
  fail "Could not find a valid SHA-256 entry for '${ASSET}' in SHA256SUMS.txt"
fi

ACTUAL_SHA="$(sha256_file "$BIN_TMP")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  fail "SHA-256 checksum mismatch for ${ASSET} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})"
fi
info "Verified SHA-256: ${ACTUAL_SHA}"

mkdir -p "$INSTALL_DIR"
TARGET_BIN="${INSTALL_DIR}/${BIN_NAME}"
if [ -d "$TARGET_BIN" ]; then
  fail "Refusing to overwrite directory at ${TARGET_BIN}"
fi

# Stage via mktemp (O_CREAT|O_EXCL, 0600, symlink-safe) in destination dir, then replace atomically.
STAGE_PATH="$(mktemp "${INSTALL_DIR}/.${BIN_NAME}.tmp.XXXXXX")"
cat "$BIN_TMP" > "$STAGE_PATH"
chmod 0755 "$STAGE_PATH"
if [ "$(id -u)" -eq 0 ]; then
  chown 0:0 "$STAGE_PATH" 2>/dev/null || true
fi
mv -f "$STAGE_PATH" "$TARGET_BIN"
STAGE_PATH=""

info "Installed ${BIN_NAME} to ${TARGET_BIN}"
"$TARGET_BIN" version | head -n 1 || true

# An already-running sensor service keeps executing the old binary until it restarts. Restart it
# so an upgrade takes effect immediately; the sensor keeps its existing enrollment.
SERVICE_CONFIG="/etc/cyphward-sensor/sensor-config.yaml"
if [ "$OS" = "linux" ] && [ "$(id -u)" -eq 0 ] && [ "$TARGET_BIN" = "/usr/local/bin/${BIN_NAME}" ] \
  && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] \
  && systemctl is-active --quiet cyphward-sensor.service 2>/dev/null; then
  info "Restarting the running cyphward-sensor service so it uses the new version..."
  if systemctl restart cyphward-sensor.service && systemctl is-active --quiet cyphward-sensor.service; then
    info "Service restarted and running ${VERSION#v} with its existing enrollment."
  else
    info "WARNING: the service did not come back up. Check: sudo systemctl status cyphward-sensor --no-pager"
  fi
fi
if [ -f "$SERVICE_CONFIG" ]; then
  info "This machine already has a sensor set up (${SERVICE_CONFIG})."
  info "The dashboard setup command replaces it (old files are backed up and the old sensor is retired)."
fi

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*)
    info "Ready! Paste your setup command from https://app.cyphward.com/network-scanner"
    ;;
  *)
    printf '\n'
    info "Note: ${INSTALL_DIR} is not currently on your PATH."
    printf '  Run this now to use %s in this shell:\n' "$BIN_NAME"
    printf "    export PATH=\"%s:\$PATH\"\n" "$INSTALL_DIR"
    printf '  Or re-run with sudo to install system-wide into /usr/local/bin:\n'
    printf '    curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh\n'
    ;;
esac
