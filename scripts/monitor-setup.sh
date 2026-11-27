#!/usr/bin/env bash
set -euo pipefail

# Устанавливает мониторинг NEON TETRIS: проверки каждые 6 часов + оповещения
# при падении nginx, API топа и сервиса продления сертификата.
# Запуск: sudo bash scripts/monitor-setup.sh

if [[ $EUID -ne 0 ]]; then
  echo "Нужны права root: sudo bash scripts/monitor-setup.sh" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="/etc/neon-tetris"
ENV_FILE="$CONFIG_DIR/monitor.env"
BIN="/usr/local/bin/neon-monitor"
SERVICE="neon-monitor"

echo "==> Устанавливаем утилиты"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y curl openssl python3

echo "==> Готовим конфиг $ENV_FILE"
mkdir -p "$CONFIG_DIR"
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<EOF
# Уведомления. Если Telegram недоступен с сервера, используй Cloudflare Worker
# (файл integrations/telegram-relay-worker.js из репозитория) и заполни пару RELAY-переменных.
# TELEGRAM_CHAT_ID=123456789
#
# Вариант A — прямая отправка, если Telegram открывается с VPS:
# TELEGRAM_BOT_TOKEN=123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11
#
# Вариант B — через Cloudflare Worker (рекомендуется для РФ):
# TELEGRAM_RELAY_URL=https://<worker>.<account>.workers.dev/send
# TELEGRAM_RELAY_SECRET=случайная_строка_из_openssl_rand_hex_24
# В самом Worker выставь секреты TELEGRAM_BOT_TOKEN и TELEGRAM_RELAY_SECRET.
EOF
fi
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

echo "==> Устанавливаем скрипт проверки в $BIN"
install -m 755 "$SCRIPT_DIR/monitor.sh" "$BIN"

echo "==> Пишем systemd-юниты"
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=NEON TETRIS server health check
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
EnvironmentFile=-$ENV_FILE
ExecStart=$BIN
EOF

cat > "/etc/systemd/system/$SERVICE.timer" <<EOF
[Unit]
Description=NEON TETRIS health check every 6 hours

[Timer]
OnCalendar=*-*-* 00,06,12,18:00:00
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
EOF

# Общий триггер: если упадут несколько сервисов сразу, проверка запустится один раз.
# Через target systemd не пытается передать exit status нескольким источникам.
cat > "/etc/systemd/system/$SERVICE-failure.target" <<EOF
[Unit]
Description=NEON TETRIS health check on service failure
Wants=$SERVICE.service
EOF

# Падение любого из этих сервисов немедленно запускает проверку и алерт.
for unit in nginx neon-tetris-api certbot-renew; do
  drop_dir="/etc/systemd/system/${unit}.service.d"
  mkdir -p "$drop_dir"
  cat > "$drop_dir/monitor.conf" <<EOF
[Unit]
OnFailure=$SERVICE-failure.target
EOF
done

systemctl daemon-reload
systemctl enable --now "$SERVICE.timer"

echo "==> Первая проверка"
"$BIN" || true

echo ""
echo "Готово. Таймер: $SERVICE.timer (каждые 6 часов)."
echo "Чтобы получать алерты в Telegram, заполни $ENV_FILE и выполни:"
echo "  systemctl restart $SERVICE.service"
