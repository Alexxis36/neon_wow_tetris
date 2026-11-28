#!/usr/bin/env bash
set -euo pipefail

# Устанавливает API общего топа и дуэлей для NEON TETRIS. Нужен только на сервере.
# Запуск: sudo bash scripts/leaderboard.sh

WEB_ROOT="/var/www/neon_wow_tetris"
DATA_DIR="/var/lib/neon-tetris"
SERVICE="neon-tetris-api"

if [[ $EUID -ne 0 ]]; then
  echo "Нужны права root: sudo bash scripts/leaderboard.sh" >&2
  exit 1
fi

echo "==> Устанавливаем Node.js"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs

echo "==> Готовим каталог данных $DATA_DIR"
mkdir -p "$DATA_DIR"
chown -R www-data:www-data "$DATA_DIR"
chmod 755 "$DATA_DIR"

echo "==> Пишем systemd-сервис $SERVICE"
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=Neon Tetris leaderboard and duel API
After=network.target

[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=$WEB_ROOT
Environment=PORT=3000
Environment=DATA_FILE=$DATA_DIR/scores.json
Environment=DUELS_FILE=$DATA_DIR/duels.json
ExecStart=/usr/bin/node $WEB_ROOT/server/server.js
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "$SERVICE"
systemctl restart "$SERVICE"

echo "==> Проверяем API"
sleep 1
curl -sS http://127.0.0.1:3000/api/health || true
echo ""
curl -sS http://127.0.0.1:3000/api/scores || true
echo ""
curl -sS http://127.0.0.1:3000/api/duels/top || true
echo ""
