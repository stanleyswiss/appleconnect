#!/usr/bin/env bash
# AppleConnect installer (bare-metal / systemd). Idempotent: re-running keeps an
# existing .env. Usage:
#   ./scripts/install.sh             # install deps + create .env interactively
#   ./scripts/install.sh --systemd   # also install & start a systemd service
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
echo "▶ AppleConnect install in $ROOT"

# ── prerequisites ────────────────────────────────────────────────────────────
command -v node >/dev/null || { echo "✗ Node.js not found (need >=18). Install it first."; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || { echo "✗ Node >=18 required (found $(node -v))."; exit 1; }
command -v openssl >/dev/null || { echo "✗ openssl not found (needed to generate the API token)."; exit 1; }

echo "▶ Installing dependencies…"
npm install --omit=dev --no-audit --no-fund

mkdir -p secrets data
chmod 700 secrets

# ── .env ─────────────────────────────────────────────────────────────────────
if [ -f .env ]; then
  echo "▶ .env already exists — leaving it untouched."
else
  echo "▶ Creating .env — answer a few questions (Enter to accept defaults)."
  read -rp "  ASC Issuer ID: " ISSUER
  read -rp "  ASC Key ID: " KEYID
  read -rp "  Path to your AuthKey_${KEYID:-XXXX}.p8: " P8SRC
  read -rp "  Vendor Number (blank to skip sales data for now): " VENDOR
  read -rp "  History floor YYYY-MM [2025-01]: " FLOOR; FLOOR="${FLOOR:-2025-01}"
  read -rp "  Contact email for web push [admin@example.com]: " EMAIL; EMAIL="${EMAIL:-admin@example.com}"

  # copy the key into secrets/ if a readable file was given
  P8PATH="$ROOT/secrets/AuthKey_${KEYID}.p8"
  if [ -n "${P8SRC:-}" ] && [ -f "$P8SRC" ]; then
    cp "$P8SRC" "$P8PATH"; chmod 600 "$P8PATH"
    echo "  ✓ key copied to secrets/"
  else
    echo "  ! No readable .p8 given — drop it at $P8PATH before starting."
  fi

  API_TOKEN="$(openssl rand -hex 24)"
  echo "▶ Generating VAPID keys for web push…"
  VAPID="$(node -e "import('web-push').then(w=>{const k=w.default.generateVAPIDKeys();console.log(k.publicKey+'|'+k.privateKey)})")"
  VPUB="${VAPID%%|*}"; VPRIV="${VAPID##*|}"

  cat > .env <<EOF
PORT=3010
HOST=127.0.0.1
ASC_ISSUER_ID=$ISSUER
ASC_KEY_ID=$KEYID
ASC_P8_PATH=$P8PATH
ASC_VENDOR_NUMBER=$VENDOR
ASC_HISTORY_FLOOR=$FLOOR
API_TOKEN=$API_TOKEN
VAPID_PUBLIC_KEY=$VPUB
VAPID_PRIVATE_KEY=$VPRIV
VAPID_SUBJECT=mailto:$EMAIL
NODE_ENV=production
EOF
  chmod 600 .env
  echo "  ✓ .env created. Your dashboard/API token:"
  echo "      $API_TOKEN"
fi

# ── optional systemd ─────────────────────────────────────────────────────────
if [ "${1:-}" = "--systemd" ]; then
  SVC_USER="$(id -un)"
  NODE_BIN="$(command -v node)"
  echo "▶ Installing systemd service (user=$SVC_USER)…"
  sudo tee /etc/systemd/system/appleconnect.service >/dev/null <<EOF
[Unit]
Description=AppleConnect — App Store Connect dashboard
After=network.target

[Service]
Type=simple
User=$SVC_USER
WorkingDirectory=$ROOT
EnvironmentFile=$ROOT/.env
ExecStart=$NODE_BIN server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  sudo systemctl enable --now appleconnect.service
  echo "  ✓ service started: systemctl status appleconnect"
else
  echo "▶ Done. Start it with:  npm start    (or re-run with --systemd to install a service)"
fi

echo "▶ App will listen on http://127.0.0.1:3010 — put it behind a reverse proxy for HTTPS (see deploy/)."
