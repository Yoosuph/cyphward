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

REPO_DIR="/home/ubuntu/cyphward"
UNIT_FILE="/etc/systemd/system/cyphward-browser.service"
STATE_DIR="/var/lib/cyphward-deploy"
STATE_FILE="${STATE_DIR}/browser.sha"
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
      echo "ERROR: refusing to downgrade browser from ${LAST_SHA:0:7} to older ancestor ${TARGET_SHA:0:7} (pass --allow-rollback to override)" >&2
      exit 1
    fi
  fi
fi

sudo -Hu ubuntu git -C "$REPO_DIR" checkout -B main "$TARGET_SHA"
sudo -Hu ubuntu git -C "$REPO_DIR" reset --hard "$TARGET_SHA"

SHORT_SHA="$(sudo -Hu ubuntu git -C "$REPO_DIR" rev-parse --short HEAD)"
TS="$(date -u +%Y%m%d%H%M%S)"
NEW_IMG="cyphward-browser:${SHORT_SHA}-${TS}"
BUILD_LOG="${LOG_DIR}/browser-${SHORT_SHA}-${TS}.log"

PREV_ID="$(docker image inspect -f '{{.Id}}' cyphward-browser:local 2>/dev/null || true)"
if [[ -n "$PREV_ID" ]]; then
  docker tag "$PREV_ID" cyphward-browser:rollback
fi

BUILD_DIR="$(mktemp -d /run/cyphward-deploy/browser-build.XXXXXX)"
chmod 0700 "$BUILD_DIR"
CUTOVER_COMPLETE=0
SECCOMP_BACKUP=""
LIVE_SECCOMP=""
cleanup() {
  if [[ "$CUTOVER_COMPLETE" -ne 1 && -n "$SECCOMP_BACKUP" && -f "$SECCOMP_BACKUP" && -n "$LIVE_SECCOMP" ]]; then
    mv "$SECCOMP_BACKUP" "$LIVE_SECCOMP" || true
  fi
  rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

sudo -Hu ubuntu git -C "$REPO_DIR" archive "$TARGET_SHA" | tar -x -C "$BUILD_DIR"

# Resolve the effective seccomp profile path configured in systemd (including drop-ins).
UNIT_CONTENT="$(systemctl cat cyphward-browser.service 2>/dev/null || cat "$UNIT_FILE" 2>/dev/null || true)"
LIVE_SECCOMP="$(printf '%s\n' "$UNIT_CONTENT" | grep -oE 'seccomp=[^[:space:]]+' | head -n 1 | cut -d= -f2 | tr -d "\"'\\\\" || true)"
if [[ -z "$LIVE_SECCOMP" ]]; then
  LIVE_SECCOMP="${REPO_DIR}/browser_worker/deploy/chromium-seccomp.json"
fi
if [[ ! -r "$LIVE_SECCOMP" ]]; then
  echo "ERROR: live seccomp profile not readable: ${LIVE_SECCOMP}" >&2
  exit 1
fi

# Smoke-test the candidate profile without touching the live host profile until cutover.
SMOKE_SECCOMP="$LIVE_SECCOMP"
NEED_SECCOMP_SWAP=0
if [[ "$LIVE_SECCOMP" == "/etc/cyphward-browser/chromium-seccomp.json" ]] \
  && ! cmp -s "${BUILD_DIR}/browser_worker/deploy/chromium-seccomp.json" "$LIVE_SECCOMP"; then
  SMOKE_SECCOMP="${BUILD_DIR}/browser_worker/deploy/chromium-seccomp.json"
  NEED_SECCOMP_SWAP=1
fi

echo "=== Building ${NEW_IMG} (${TARGET_SHA}) ==="
if ! docker build -f "${BUILD_DIR}/Dockerfile.browser" -t "$NEW_IMG" "$BUILD_DIR" >"$BUILD_LOG" 2>&1; then
  echo "ERROR: docker build failed for ${NEW_IMG} (tail of ${BUILD_LOG}):" >&2
  tail -n 80 "$BUILD_LOG" >&2 || true
  exit 1
fi
NEW_IMG_ID="$(docker image inspect -f '{{.Id}}' "$NEW_IMG")"
echo "Built ${NEW_IMG} (${NEW_IMG_ID:0:19}), log: ${BUILD_LOG}"

echo "=== Smoke-testing ${NEW_IMG} (offline, seccomp=${SMOKE_SECCOMP}) ==="
test "$(docker run --rm --network none "$NEW_IMG" id -u)" = "10001"
docker run --rm --network none "$NEW_IMG" /usr/bin/chromium --version
docker run --rm --network none \
  --read-only --tmpfs /tmp:size=256m,mode=1777,noexec,nosuid --shm-size 256m \
  --memory 768m --memory-swap 768m --cpus 1.0 --pids-limit 256 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt "seccomp=${SMOKE_SECCOMP}" --init \
  "$NEW_IMG" python -m browser_worker.smoke

sample_browser() {
  local expected_img_id="$1"
  systemctl is-active --quiet cyphward-browser.service || return 1
  local nrestarts pid info
  nrestarts="$(systemctl show -p NRestarts --value cyphward-browser.service)"
  pid="$(systemctl show -p ExecMainPID --value cyphward-browser.service)"
  [[ "$nrestarts" == "0" && "$pid" != "0" ]] || return 1
  info="$(docker inspect -f '{{.Image}} {{.Id}} {{.State.Running}} {{.State.OOMKilled}}' cyphward-browser 2>/dev/null || true)"
  local img cid running oom
  read -r img cid running oom <<<"$info"
  [[ "$img" == "$expected_img_id" && -n "$cid" && "$running" == "true" && "$oom" == "false" ]] || return 1
  echo "${cid} ${pid}"
}

echo "=== Cutting over cyphward-browser.service to ${NEW_IMG} ==="
if [[ "$NEED_SECCOMP_SWAP" -eq 1 ]]; then
  SECCOMP_BACKUP="${LIVE_SECCOMP}.rollback"
  cp "$LIVE_SECCOMP" "$SECCOMP_BACKUP"
  install -m 0644 -o root -g root "${BUILD_DIR}/browser_worker/deploy/chromium-seccomp.json" "${LIVE_SECCOMP}.tmp"
  mv "${LIVE_SECCOMP}.tmp" "$LIVE_SECCOMP"
fi
docker tag "$NEW_IMG" cyphward-browser:local

RESTART_OK=1
if ! systemctl restart cyphward-browser.service; then
  RESTART_OK=0
fi

HEALTH_OK=0
if [[ "$RESTART_OK" -eq 1 ]]; then
  SAMPLE1=""
  for _ in $(seq 1 8); do
    sleep 2
    if SAMPLE1="$(sample_browser "$NEW_IMG_ID")"; then
      break
    fi
    SAMPLE1=""
  done
  if [[ -n "$SAMPLE1" ]]; then
    sleep 12
    SAMPLE2="$(sample_browser "$NEW_IMG_ID" || true)"
    if [[ -n "$SAMPLE2" && "$SAMPLE2" == "$SAMPLE1" ]]; then
      HEALTH_OK=1
    fi
  fi
fi

if [[ "$HEALTH_OK" -ne 1 ]]; then
  echo "ERROR: ${NEW_IMG} failed stability check (restart_ok=${RESTART_OK}); diagnostics:" >&2
  journalctl -u cyphward-browser.service -n 80 --no-pager >&2 || true
  docker logs --tail 60 cyphward-browser >&2 || true
  if [[ -n "$SECCOMP_BACKUP" && -f "$SECCOMP_BACKUP" ]]; then
    mv "$SECCOMP_BACKUP" "$LIVE_SECCOMP"
    SECCOMP_BACKUP=""
  fi
  if [[ -n "$PREV_ID" ]] && docker image inspect cyphward-browser:rollback >/dev/null 2>&1; then
    echo "=== Rolling back cyphward-browser.service to previous image ===" >&2
    docker tag cyphward-browser:rollback cyphward-browser:local
    systemctl restart cyphward-browser.service || true
    sleep 10
    if sample_browser "$PREV_ID" >/dev/null 2>&1; then
      echo "ROLLBACK_OK (cyphward-browser)" >&2
    else
      echo "ERROR: ROLLBACK_FAILED (cyphward-browser) — manual intervention required!" >&2
    fi
  fi
  exit 1
fi

CUTOVER_COMPLETE=1
rm -f "${SECCOMP_BACKUP:-}" 2>/dev/null || true
printf '%s\n' "$TARGET_SHA" > "${STATE_FILE}.tmp"
mv "${STATE_FILE}.tmp" "$STATE_FILE"
docker ps --filter name=^/cyphward-browser$ --format '{{.Names}} {{.Image}} {{.Status}}'

mapfile -t ALL_IMGS < <(docker images cyphward-browser --format '{{.Repository}}:{{.Tag}}' | grep -vE ':(local|rollback|<none>)$' || true)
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
find "$LOG_DIR" -name 'browser-*.log' -mtime +14 -delete 2>/dev/null || true

echo "DEPLOY_BROWSER_OK ${NEW_IMG}"
