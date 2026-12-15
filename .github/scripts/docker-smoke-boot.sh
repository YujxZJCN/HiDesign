#!/usr/bin/env bash
# Boots a built or pulled HiDesign container image and verifies:
# 1. Container remains running under the non-root `node` user
# 2. GET /api/health returns HTTP 200 {"ok":true,"status":"healthy","service":"hidesign-web"}
# 3. GET / returns HTTP 200 SSR HTML (>1000 bytes)
set -euo pipefail

IMAGE_REF="${1:-}"
SMOKE_PORT="${2:-3100}"

if [[ -z "${IMAGE_REF}" ]]; then
  echo "::error::Usage: docker-smoke-boot.sh <image-ref> [host-port]" >&2
  exit 1
fi

CONTAINER_NAME="hidesign-smoke-$$"
TEMP_DIR="$(mktemp -d)"
cleanup() {
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  rm -rf "${TEMP_DIR}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Starting runtime boot verification container for ${IMAGE_REF} on 127.0.0.1:${SMOKE_PORT}..."
docker run -d \
  --name "${CONTAINER_NAME}" \
  -p "127.0.0.1:${SMOKE_PORT}:3000" \
  "${IMAGE_REF}" >/dev/null

boot_ok="false"
for attempt in $(seq 1 30); do
  running="$(docker inspect -f '{{.State.Running}}' "${CONTAINER_NAME}" 2>/dev/null || echo 'false')"
  if [[ "${running}" != "true" ]]; then
    echo "::error::Container ${CONTAINER_NAME} (${IMAGE_REF}) exited prematurely" >&2
    docker logs "${CONTAINER_NAME}" >&2 || true
    exit 1
  fi

  if curl -fsS "http://127.0.0.1:${SMOKE_PORT}/api/health" > "${TEMP_DIR}/health.json" 2>/dev/null && \
     curl -fsS "http://127.0.0.1:${SMOKE_PORT}/" > "${TEMP_DIR}/index.html" 2>/dev/null; then
    if python3 - "${TEMP_DIR}/health.json" "${TEMP_DIR}/index.html" <<'PY'
import json
import pathlib
import sys

health = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
html = pathlib.Path(sys.argv[2]).read_text(encoding="utf-8", errors="ignore")
ok = (
    health.get("ok") is True
    and health.get("status") == "healthy"
    and health.get("service") == "hidesign-web"
    and len(html) > 1000
    and "<html" in html.lower()
)
sys.exit(0 if ok else 1)
PY
    then
      boot_ok="true"
      break
    fi
  fi
  sleep 2
done

if [[ "${boot_ok}" != "true" ]]; then
  echo "::error::Timed out waiting for ${IMAGE_REF} HTTP 200 readiness on /api/health and /" >&2
  docker logs "${CONTAINER_NAME}" >&2 || true
  exit 1
fi

CONTAINER_USER="$(docker exec "${CONTAINER_NAME}" id -un | tr -d '[:space:]')"
if [[ "${CONTAINER_USER}" != "node" ]]; then
  echo "::error::Expected container runtime user 'node', got '${CONTAINER_USER}'" >&2
  exit 1
fi

echo "Runtime boot verified for ${IMAGE_REF}: HTTP 200 on /api/health and /, user=${CONTAINER_USER}"
