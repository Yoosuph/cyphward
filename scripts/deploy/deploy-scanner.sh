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

REPO_DIR="/opt/cyphward-scanner"
STATE_DIR="/var/lib/cyphward-deploy"
STATE_FILE="${STATE_DIR}/scanner.sha"
LOG_DIR="/var/log/cyphward-deploy"

install -d -m 0700 -o root -g root "$STATE_DIR" "$LOG_DIR" /run/cyphward-deploy

if ! sudo -Hu ubuntu git -C "$REPO_DIR" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
  sudo -Hu ubuntu git -C "$REPO_DIR" fetch origin main
  if ! sudo -Hu ubuntu git -C "$REPO_DIR" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null; then
    sudo -Hu ubuntu git -C "$REPO_DIR" fetch origin "$TARGET_SHA"
  fi
fi

if [[ "$ALLOW_ROLLBACK" -ne 1 && -f "$STATE_FILE" ]]; then
  LAST_SHA="$(tr -d '[:space:]' < "$STATE_FILE")"
  if [[ "$LAST_SHA" =~ ^[0-9a-f]{40}$ && "$LAST_SHA" != "$TARGET_SHA" ]]; then
    if sudo -Hu ubuntu git -C "$REPO_DIR" cat-file -e "${LAST_SHA}^{commit}" 2>/dev/null \
      && sudo -Hu ubuntu git -C "$REPO_DIR" merge-base --is-ancestor "$TARGET_SHA" "$LAST_SHA"; then
      echo "ERROR: refusing to downgrade scanner from ${LAST_SHA:0:7} to older ancestor ${TARGET_SHA:0:7} (pass --allow-rollback to override)" >&2
      exit 1
    fi
  fi
fi

sudo -Hu ubuntu git -C "$REPO_DIR" checkout -B main "$TARGET_SHA"
sudo -Hu ubuntu git -C "$REPO_DIR" reset --hard "$TARGET_SHA"

SHORT_SHA="$(sudo -Hu ubuntu git -C "$REPO_DIR" rev-parse --short HEAD)"
TS="$(date -u +%Y%m%d%H%M%S)"
NEW_IMG="cyphward-scanner:${SHORT_SHA}-${TS}"
BUILD_LOG="${LOG_DIR}/scanner-${SHORT_SHA}-${TS}.log"

PREV_ID="$(docker image inspect -f '{{.Id}}' cyphward-scanner:latest 2>/dev/null || true)"
if [[ -n "$PREV_ID" ]]; then
  docker tag "$PREV_ID" cyphward-scanner:rollback
fi

BUILD_DIR="$(mktemp -d /run/cyphward-deploy/scanner-build.XXXXXX)"
chmod 0700 "$BUILD_DIR"
cleanup() {
  rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

sudo -Hu ubuntu git -C "$REPO_DIR" archive "$TARGET_SHA" | tar -x -C "$BUILD_DIR"

echo "=== Building ${NEW_IMG} (${TARGET_SHA}) ==="
if ! docker build -f "${BUILD_DIR}/Dockerfile.scanner" -t "$NEW_IMG" "$BUILD_DIR" >"$BUILD_LOG" 2>&1; then
  echo "ERROR: docker build failed for ${NEW_IMG} (tail of ${BUILD_LOG}):" >&2
  tail -n 80 "$BUILD_LOG" >&2 || true
  exit 1
fi
NEW_IMG_ID="$(docker image inspect -f '{{.Id}}' "$NEW_IMG")"
echo "Built ${NEW_IMG} (${NEW_IMG_ID:0:19}), log: ${BUILD_LOG}"

echo "=== Smoke-testing ${NEW_IMG} (offline) ==="
test "$(docker run --rm --network none "$NEW_IMG" id -u)" = "10001"
docker run --rm --network none "$NEW_IMG" python -c "from backend.app.scanner.nuclei_runner import nuclei_policy; p = nuclei_policy(); assert p['available'] and p['remaining_that_submit_credentials_or_forms'] == 0, p; print('SCANNER_SMOKE_OK', p['templates_version'])"
docker run --rm --network none "$NEW_IMG" sh -c "nuclei -version && naabu -version && subfinder -version && httpx -version" >/dev/null

sample_scanner() {
  local expected_img_id="$1"
  systemctl is-active --quiet cyphward-scanner.service || return 1
  local nrestarts pid info
  nrestarts="$(systemctl show -p NRestarts --value cyphward-scanner.service)"
  pid="$(systemctl show -p ExecMainPID --value cyphward-scanner.service)"
  [[ "$nrestarts" == "0" && "$pid" != "0" ]] || return 1
  info="$(docker inspect -f '{{.Image}} {{.Id}} {{.State.Running}} {{.State.OOMKilled}}' cyphward-scanner 2>/dev/null || true)"
  local img cid running oom
  read -r img cid running oom <<<"$info"
  [[ "$img" == "$expected_img_id" && -n "$cid" && "$running" == "true" && "$oom" == "false" ]] || return 1
  echo "${cid} ${pid}"
}

echo "=== Cutting over cyphward-scanner.service to ${NEW_IMG} ==="
docker tag "$NEW_IMG" cyphward-scanner:latest

RESTART_OK=1
if ! systemctl restart cyphward-scanner.service; then
  RESTART_OK=0
fi

HEALTH_OK=0
if [[ "$RESTART_OK" -eq 1 ]]; then
  SAMPLE1=""
  for _ in $(seq 1 10); do
    sleep 2
    if SAMPLE1="$(sample_scanner "$NEW_IMG_ID")" \
      && [ "$(docker logs cyphward-scanner 2>&1 | grep -c polling || true)" -ge 1 ]; then
      break
    fi
    SAMPLE1=""
  done
  if [[ -n "$SAMPLE1" ]]; then
    sleep 12
    SAMPLE2="$(sample_scanner "$NEW_IMG_ID" || true)"
    if [[ -n "$SAMPLE2" && "$SAMPLE2" == "$SAMPLE1" ]]; then
      HEALTH_OK=1
    fi
  fi
fi

if [[ "$HEALTH_OK" -ne 1 ]]; then
  echo "ERROR: ${NEW_IMG} failed soak/polling verification (restart_ok=${RESTART_OK}); diagnostics:" >&2
  journalctl -u cyphward-scanner.service -n 80 --no-pager >&2 || true
  docker logs --tail 60 cyphward-scanner >&2 || true
  if [[ -n "$PREV_ID" ]] && docker image inspect cyphward-scanner:rollback >/dev/null 2>&1; then
    echo "=== Rolling back cyphward-scanner.service to previous image ===" >&2
    docker tag cyphward-scanner:rollback cyphward-scanner:latest
    systemctl restart cyphward-scanner.service || true
    sleep 10
    if sample_scanner "$PREV_ID" >/dev/null 2>&1; then
      echo "ROLLBACK_OK (cyphward-scanner)" >&2
    else
      echo "ERROR: ROLLBACK_FAILED (cyphward-scanner) — manual intervention required!" >&2
    fi
  fi
  exit 1
fi

printf '%s\n' "$TARGET_SHA" > "${STATE_FILE}.tmp"
mv "${STATE_FILE}.tmp" "$STATE_FILE"
docker ps --filter name=^/cyphward-scanner$ --format '{{.Names}} {{.Image}} {{.Status}}'

mapfile -t ALL_IMGS < <(docker images cyphward-scanner --format '{{.Repository}}:{{.Tag}}' | grep -vE ':(latest|rollback|<none>)$' || true)
KEEP_COUNT=0
for img in "${ALL_IMGS[@]}"; do
  if [[ "$img" == "$NEW_IMG" ]]; then
    continue
  fi
  KEEP_COUNT=$((KEEP_COUNT + 1))
  if [[ "$KEEP_COUNT" -gt 3 ]]; then
    docker rmi "$img" >/dev/null 2>&1 || true
  fi
done
docker image prune -f --filter "until=168h" >/dev/null 2>&1 || true
docker builder prune -f --filter "until=168h" >/dev/null 2>&1 || true
find "$LOG_DIR" -name 'scanner-*.log' -mtime +14 -delete 2>/dev/null || true

echo "DEPLOY_SCANNER_OK ${NEW_IMG}"
