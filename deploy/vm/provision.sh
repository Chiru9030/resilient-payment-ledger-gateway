#!/usr/bin/env bash
set -euo pipefail

# Hardened Linux VM provisioning script for resilient-payment-ledger-gateway
APP_USER="ledgerd"
APP_DIR="/opt/resilient-payment-ledger-gateway"
DATA_DIR="/var/lib/payment-ledger"

if ! id -u "$APP_USER" >/dev/null 2>&1; then
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin "$APP_USER"
fi

npm ci
npm run build

sudo mkdir -p "$APP_DIR" "$DATA_DIR" /etc/payment-ledger
sudo cp -R package*.json dist web node_modules "$APP_DIR/"
sudo chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$DATA_DIR"

sudo tee /etc/systemd/system/payment-ledger.service >/dev/null <<EOF
[Unit]
Description=LedgerCore Payment & Double-Entry Ledger Gateway
After=network.target

[Service]
User=$APP_USER
Group=$APP_USER
WorkingDirectory=$APP_DIR
Environment=PORT=3000
Environment=SERVICE_ROLE=all
Environment=SQLITE_PATH=$DATA_DIR/ledger.db
EnvironmentFile=-/etc/payment-ledger/env
ExecStart=/usr/bin/env node $APP_DIR/dist/main.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now payment-ledger.service
