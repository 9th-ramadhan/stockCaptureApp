#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
SCREEN_WIDTH="${SCREEN_WIDTH:-1366}"
SCREEN_HEIGHT="${SCREEN_HEIGHT:-768}"
PROFILE_DIR="/data/chrome-profile"
START_URL="${START_URL:-https://stockbit.com}"

mkdir -p "$PROFILE_DIR"
# Bersihkan lock file sisa shutdown mendadak agar Chromium tidak gagal start
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonCookie" "$PROFILE_DIR/SingletonSocket"

Xvfb "$DISPLAY" -screen 0 "${SCREEN_WIDTH}x${SCREEN_HEIGHT}x24" -ac -nolisten tcp &
XVFB_PID=$!

# Tunggu Xvfb siap menerima koneksi X11
for _ in $(seq 1 30); do
  if [ -e "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
    break
  fi
  sleep 0.2
done

fluxbox >/dev/null 2>&1 &
FLUXBOX_PID=$!

VNC_PASS_FILE="/tmp/x11vnc.pass"
VNC_AUTH_ARGS=(-nopw)
if [ -n "${VNC_PASSWORD:-}" ]; then
  printf "%s\n%s\ny\n" "$VNC_PASSWORD" "$VNC_PASSWORD" | x11vnc -storepasswd "$VNC_PASS_FILE" >/dev/null 2>&1
  chmod 600 "$VNC_PASS_FILE"
  VNC_AUTH_ARGS=(-rfbauth "$VNC_PASS_FILE")
fi
unset VNC_PASSWORD

x11vnc -display "$DISPLAY" -forever -shared -rfbport 5900 -listen 127.0.0.1 "${VNC_AUTH_ARGS[@]}" -quiet &
X11VNC_PID=$!

websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 >/dev/null 2>&1 &
WEBSOCKIFY_PID=$!

nginx -g "daemon off;" &
NGINX_PID=$!

/usr/bin/chromium \
  --no-sandbox \
  --disable-setuid-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9223 \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  --start-maximized \
  --window-size="${SCREEN_WIDTH},${SCREEN_HEIGHT}" \
  --disable-blink-features=AutomationControlled \
  "$START_URL" &
CHROME_PID=$!

cleanup() {
  kill -TERM "$CHROME_PID" "$NGINX_PID" "$WEBSOCKIFY_PID" "$X11VNC_PID" "$FLUXBOX_PID" "$XVFB_PID" 2>/dev/null || true
  rm -f "$VNC_PASS_FILE"
  wait "$CHROME_PID" 2>/dev/null || true
}
trap cleanup TERM INT

wait "$CHROME_PID"
