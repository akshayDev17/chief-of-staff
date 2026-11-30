#!/usr/bin/env bash
# The image's smoke test: the real image on an internal Docker network with
# no internet, beside a stand-in for the five names (fake_cos.py, with a
# network alias for each) and a driver that plays the shell (drive.py). Then
# the image's Chrome, launched with a session, must send no WebRTC UDP of its
# own (webrtc_probe.py). Touches no account and spends nothing.
#
#   smoke/run.sh <image> <expected tag>
set -euo pipefail

image="$1"
tag="$2"
here="$(cd "$(dirname "$0")" && pwd)"
# The image's own Python base, for the stand-in and the driver: standard
# library only, nothing installed.
python_image="$(sed -n 's/^FROM \(python:[^ ]*\).*/\1/p' "$here/../Dockerfile" | tail -1)"
id="cos-smoke-$$"
net="$id-net"

cleanup() {
  docker rm -f "$id-agent" "$id-cos" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create --internal "$net" >/dev/null
aliases=()
for name in sessions.cos hub.cos vault.cos models.cos files.cos; do aliases+=(--network-alias "$name"); done
docker run -d --name "$id-cos" --network "$net" "${aliases[@]}" --platform linux/amd64 \
  -v "$here/fake_cos.py:/smoke/fake_cos.py:ro" "$python_image" python /smoke/fake_cos.py >/dev/null
docker run -d --name "$id-agent" --network "$net" --network-alias agent --platform linux/amd64 "$image" >/dev/null

# SMOKE_OUT, when set, is a directory the driver writes the browser check's
# first remote-view frame into.
out=()
if [ -n "${SMOKE_OUT:-}" ]; then out=(-v "$SMOKE_OUT:/out"); fi
if ! docker run --rm --network "$net" --platform linux/amd64 -v "$here/drive.py:/smoke/drive.py:ro" ${out[@]+"${out[@]}"} "$python_image" python /smoke/drive.py "$tag"; then
  echo "--- the image's log"
  docker inspect --format 'state: {{.State.Status}}, exit code {{.State.ExitCode}}, out of memory {{.State.OOMKilled}}' "$id-agent" 2>&1 || true
  docker logs "$id-agent" 2>&1 | tail -200
  exit 1
fi

# The image's Chrome policy (Dockerfile), checked in the image's own Chrome.
docker run --rm --network "$net" --platform linux/amd64 -e PYTHONPATH=/app \
  -v "$here/webrtc_probe.py:/smoke/webrtc_probe.py:ro" "$image" python /smoke/webrtc_probe.py
