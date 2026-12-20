#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KEEPALIVE_SCRIPT="${AICP_KEEPALIVE_SCRIPT:-$SCRIPT_DIR/aicp-keepalive.mjs}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
AICP_BIN="${AICP_BIN:-$HOME/.local/bin/aicp}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
TRANSPORT_URL="${AICP_TRANSPORT_URL:-https://ksp.console.ksyun.com/favicon.ico}"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  printf 'Node.js binary not found.\n' >&2
  exit 1
fi
if [ ! -f "$KEEPALIVE_SCRIPT" ]; then
  printf 'Keepalive script not found: %s\n' "$KEEPALIVE_SCRIPT" >&2
  exit 1
fi

mkdir -p "$UNIT_DIR"

cat > "$UNIT_DIR/aicp-keepalive.service" <<EOF
[Unit]
Description=AICP Desk session keepalive and health probe
After=network-online.target

[Service]
Type=oneshot
Environment=AICP_BIN=$AICP_BIN
Environment=AICP_TRANSPORT_URL=$TRANSPORT_URL
ExecStart=$NODE_BIN $KEEPALIVE_SCRIPT
TimeoutStartSec=150
EOF

cat > "$UNIT_DIR/aicp-keepalive.timer" <<EOF
[Unit]
Description=Run AICP Desk session keepalive every 10 minutes

[Timer]
OnBootSec=2min
OnCalendar=*:0/10
RandomizedDelaySec=15s
Persistent=true
Unit=aicp-keepalive.service

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now aicp-keepalive.timer
printf 'Installed and enabled aicp-keepalive.timer in %s\n' "$UNIT_DIR"
systemctl --user list-timers aicp-keepalive.timer --no-pager || true
