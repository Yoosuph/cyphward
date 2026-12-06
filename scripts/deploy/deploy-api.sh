#!/usr/bin/env bash
set -euo pipefail

TARGET_SHA="${1:-}"
ALLOW_ROLLBACK=0
if [[ "${2:-}" == "--allow-rollback" ]]; then
  ALLOW_ROLLBACK=1
fi
if [[ ! "$TARGET_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "ERROR: expected 40-char hex git SHA, got: ${TARGET_SHA}" >&2
  exit 1
fi

REPO_DIR="/home/ubuntu/api-src"
IMAGE_FILE="/etc/cyphward-api/image"
ENV_FILE="/etc/cyphward-api/env"
CONSTRAINTS_SRC="/etc/cyphward-api/constraints.txt"
STATE_DIR="/var/lib/cyphward-deploy"
STATE_FILE="${STATE_DIR}/api.sha"
LOG_DIR="/var/log/cyphward-deploy"

install -d -m 0700 -o root -g root "$STATE_DIR" "$LOG_DIR" /run/cyphward-deploy

# Pre-cutover secret separation check (must hold before any build/restart).
if [[ ! -r "$ENV_FILE" ]]; then
  echo "ERROR: ${ENV_FILE} is missing or unreadable" >&2
  exit 1
fi
LEAKED_SECRETS="$(grep -cE '^[[:space:]]*(export[[:space:]]+)?(POSTURE_SEAL_PRIVATE_KEYS|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN)=' "$ENV_FILE" || true)"
if [[ "$LEAKED_SECRETS" != "0" ]]; then
  echo "ERROR: secret separation violated in ${ENV_FILE} (matches=${LEAKED_SECRETS})" >&2
  exit 1
fi

if ! sudo -Hu ubuntu git -C "$REPO_DIR" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
  sudo -Hu ubuntu git -C "$REPO_DIR" fetch origin main
  if ! sudo -Hu ubuntu git -C "$REPO_DIR" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
    sudo -Hu ubuntu git -C "$REPO_DIR" fetch origin "$TARGET_SHA"
  fi
fi

# Monotonicity guard: refuse silent downgrade unless --allow-rollback is passed.
if [[ "$ALLOW_ROLLBACK" -ne 1 && -f "$STATE_FILE" ]]; then
  LAST_SHA="$(tr -d '[:space:]' < "$STATE_FILE")"
  if [[ "$LAST_SHA" =~ ^[0-9a-f]{40}$ && "$LAST_SHA" != "$TARGET_SHA" ]]; then
    if sudo -Hu ubuntu git -C "$REPO_DIR" cat-file -e "${LAST_SHA}^{commit}" 2>/dev/null \
      && sudo -Hu ubuntu git -C "$REPO_DIR" merge-base --is-ancestor "$TARGET_SHA" "$LAST_SHA"; then
      echo "ERROR: refusing to downgrade api from ${LAST_SHA:0:7} to older ancestor ${TARGET_SHA:0:7} (pass --allow-rollback to override)" >&2
      exit 1
    fi
  fi
fi

sudo -Hu ubuntu git -C "$REPO_DIR" checkout -B main "$TARGET_SHA"
sudo -Hu ubuntu git -C "$REPO_DIR" reset --hard "$TARGET_SHA"

SHORT_SHA="$(sudo -Hu ubuntu git -C "$REPO_DIR" rev-parse --short HEAD)"
TS="$(date -u +%Y%m%d%H%M%S)"
NEW_IMG="cyphward-api:${SHORT_SHA}-${TS}"
BUILD_LOG="${LOG_DIR}/api-${SHORT_SHA}-${TS}.log"

# Capture rollback image BEFORE building so same-SHA redeploys never clobber rollback.
PREV_IMG=""
if [[ -f "$IMAGE_FILE" ]]; then
  PREV_IMG="$(tr -d '[:space:]' < "$IMAGE_FILE")"
fi
PREV_ID=""
if [[ -n "$PREV_IMG" ]] && docker image inspect "$PREV_IMG" >/dev/null 2>&1; then
  PREV_ID="$(docker image inspect -f '{{.Id}}' "$PREV_IMG")"
  docker tag "$PREV_ID" cyphward-api:rollback
fi

# Stage a clean git archive inside a root-only directory (no .git/, no untracked files).
BUILD_DIR="$(mktemp -d /run/cyphward-deploy/api-build.XXXXXX)"
chmod 0700 "$BUILD_DIR"
cleanup() {
  rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

sudo -Hu ubuntu git -C "$REPO_DIR" archive "$TARGET_SHA" | tar -x -C "$BUILD_DIR"
if [[ -f "$CONSTRAINTS_SRC" ]]; then
  cp "$CONSTRAINTS_SRC" "${BUILD_DIR}/.deploy-constraints.txt"
  chmod 0644 "${BUILD_DIR}/.deploy-constraints.txt"
fi

echo "=== Building ${NEW_IMG} (${TARGET_SHA}) ==="
if ! docker build -f "${BUILD_DIR}/Dockerfile.api" -t "$NEW_IMG" "$BUILD_DIR" >"$BUILD_LOG" 2>&1; then
  echo "ERROR: docker build failed for ${NEW_IMG} (tail of ${BUILD_LOG}):" >&2
  tail -n 80 "$BUILD_LOG" >&2 || true
  exit 1
fi
NEW_IMG_ID="$(docker image inspect -f '{{.Id}}' "$NEW_IMG")"
echo "Built ${NEW_IMG} (${NEW_IMG_ID:0:19}), log: ${BUILD_LOG}"

echo "=== Smoke-testing ${NEW_IMG} (offline) ==="
test "$(docker run --rm --network none "$NEW_IMG" id -u)" = "10001"
docker run --rm --network none \
  -e INTERNAL_POSTURE_ENABLED=true \
  -e AUTH_JWT_SECRET=smoke-test-only \
  -e CYPHWARD_ENV=development \
  "$NEW_IMG" python -c '
from backend.app.main import app
paths = set(app.openapi()["paths"].keys())
for required in ("/health", "/api/v1/domains", "/api/v1/domains/{domain_id}/verify", "/api/v1/posture/overview"):
    assert required in paths, f"missing route: {required}"
print("API_SMOKE_OK")
'

check_api_health() {
  local expected_img_id="$1"
  local inspect_out
  inspect_out="$(docker inspect -f '{{.Image}} {{.State.Running}} {{.State.OOMKilled}}' cyphward-api 2>/dev/null || true)"
  if [[ "$inspect_out" != "${expected_img_id} true false" ]]; then
    return 1
  fi
  local body
  body="$(curl -sf --max-time 3 http://127.0.0.1:8000/health 2>/dev/null || true)"
  [[ -n "$body" ]] || return 1
  python3 -c '
import json, sys
d = json.loads(sys.argv[1])
assert d.get("status") == "healthy", d
assert d.get("database") == "connected", d
' "$body" 2>/dev/null
}

echo "=== Cutting over cyphward-api.service to ${NEW_IMG} (previous: ${PREV_IMG:-none}) ==="
printf '%s\n' "$NEW_IMG" > "${IMAGE_FILE}.tmp"
mv "${IMAGE_FILE}.tmp" "$IMAGE_FILE"

RESTART_OK=1
if ! systemctl restart cyphward-api.service; then
  RESTART_OK=0
fi

HEALTH_OK=0
if [[ "$RESTART_OK" -eq 1 ]]; then
  for _ in $(seq 1 30); do
    if check_api_health "$NEW_IMG_ID"; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
fi

if [[ "$HEALTH_OK" -ne 1 ]]; then
  echo "ERROR: ${NEW_IMG} failed health check (restart_ok=${RESTART_OK}); diagnostics:" >&2
  journalctl -u cyphward-api.service -n 50 --no-pager >&2 || true
  docker logs --tail 60 cyphward-api >&2 || true
  if [[ -n "$PREV_ID" ]] && docker image inspect cyphward-api:rollback >/dev/null 2>&1; then
    ROLLBACK_TARGET="${PREV_IMG:-cyphward-api:rollback}"
    if ! docker image inspect "$ROLLBACK_TARGET" >/dev/null 2>&1; then
      ROLLBACK_TARGET="cyphward-api:rollback"
    fi
    echo "=== Rolling back cyphward-api.service to ${ROLLBACK_TARGET} ===" >&2
    printf '%s\n' "$ROLLBACK_TARGET" > "${IMAGE_FILE}.tmp"
    mv "${IMAGE_FILE}.tmp" "$IMAGE_FILE"
    systemctl restart cyphward-api.service || true
    RB_OK=0
    for _ in $(seq 1 25); do
      if check_api_health "$PREV_ID"; then
        RB_OK=1
        break
      fi
      sleep 1
    done
    if [[ "$RB_OK" -eq 1 ]]; then
      echo "ROLLBACK_HEALTH_OK (${ROLLBACK_TARGET})" >&2
    else
      echo "ERROR: ROLLBACK_FAILED (${ROLLBACK_TARGET}) — manual intervention required!" >&2
    fi
  fi
  exit 1
fi

printf '%s\n' "$TARGET_SHA" > "${STATE_FILE}.tmp"
mv "${STATE_FILE}.tmp" "$STATE_FILE"
docker ps --filter name=^/cyphward-api$ --format '{{.Names}} {{.Image}} {{.Status}}'

mapfile -t ALL_IMGS < <(docker images cyphward-api --format '{{.Repository}}:{{.Tag}}' | grep -vE ':(rollback|<none>)$' || true)
KEEP_COUNT=0
for img in "${ALL_IMGS[@]}"; do
  if [[ "$img" == "$NEW_IMG" || "$img" == "$PREV_IMG" ]]; then
    continue
  fi
  KEEP_COUNT=$((KEEP_COUNT + 1))
  if [[ "$KEEP_COUNT" -gt 3 ]]; then
    docker rmi "$img" >/dev/null 2>&1 || true
  fi
done
docker image prune -f --filter "until=168h" >/dev/null 2>&1 || true
docker builder prune -f --filter "until=168h" >/dev/null 2>&1 || true
find "$LOG_DIR" -name 'api-*.log' -mtime +14 -delete 2>/dev/null || true

echo "DEPLOY_API_OK ${NEW_IMG}"
