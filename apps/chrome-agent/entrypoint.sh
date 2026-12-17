#!/usr/bin/env bash
set -euo pipefail

export DISPLAY=:99

# Clean stale X11 / Chrome locks on container restart
rm -f /tmp/.X99-lock /data/chrome-profile/SingletonLock /data/chrome-profile/SingletonSocket /data/chrome-profile/SingletonCookie

Xvfb :99 -screen 0 1366x900x24 -ac +extension GLX +render -noreset &
sleep 1

fluxbox &

# Optional noVNC viewer on port 6080 (set VNC_PASSWORD in Coolify if exposed)
if [ -n "${VNC_PASSWORD:-}" ]; then
  mkdir -p /root/.vnc
  x11vnc -storepasswd "$VNC_PASSWORD" /root/.vnc/passwd
  x11vnc -display :99 -rfbauth /root/.vnc/passwd -listen 127.0.0.1 -rfbport 5900 -forever -shared -bg
else
  x11vnc -display :99 -nopw -listen 127.0.0.1 -rfbport 5900 -forever -shared -bg
fi

websockify --web=/usr/share/novnc/ 6080 127.0.0.1:5900 &

exec chromium \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --no-first-run \
  --no-default-browser-check \
  --window-size=1366,900 \
  --user-data-dir=/data/chrome-profile \
  --load-extension=/opt/extension \
  --disable-extensions-except=/opt/extension \
  about:blank
