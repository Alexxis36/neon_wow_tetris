#!/usr/bin/env bash
set -euo pipefail

# HTTPS для NEON TETRIS прямо по IP через Let's Encrypt.
# С 2026 года Let's Encrypt выдаёт IP-сертификаты (только профиль shortlived, 6 дней).
# Запуск: sudo bash scripts/https.sh

WEB_ROOT="/var/www/neon_wow_tetris"
SITE_NAME="neon_wow_tetris"
CERTBOT_DIR="/opt/certbot"
CERTBOT_BIN="$CERTBOT_DIR/bin/certbot"

if [[ $EUID -ne 0 ]]; then
  echo "Нужны права root: sudo bash scripts/https.sh" >&2
  exit 1
fi

IP="$(hostname -I | awk '{print $1}')"
if [[ -z "$IP" ]]; then
  echo "Не удалось определить IP-адрес сервера." >&2
  exit 1
fi

echo "==> Устанавливаем Certbot 5.4+ (нужен для --ip-address)"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y python3 python3-venv nginx curl
python3 -m venv "$CERTBOT_DIR"
"$CERTBOT_DIR/bin/pip" install --upgrade pip certbot
ln -sfn "$CERTBOT_BIN" /usr/local/bin/certbot
certbot --version

echo "==> Готовим webroot для HTTP-01 challenge"
mkdir -p "$WEB_ROOT/.well-known/acme-challenge"
chown -R root:root "$WEB_ROOT/.well-known"
find "$WEB_ROOT/.well-known" -type d -exec chmod 755 {} +
find "$WEB_ROOT/.well-known" -type f -exec chmod 644 {} +

if [[ -f "$WEB_ROOT/scripts/leaderboard.sh" ]]; then
  echo "==> Настраиваем API общего топа"
  bash "$WEB_ROOT/scripts/leaderboard.sh"
fi

# Временно оставляем только HTTP и явно отдаём папку challenge.
cat > "/etc/nginx/sites-available/$SITE_NAME" <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    root $WEB_ROOT;
    index index.html;

    location ^~ /.well-known/acme-challenge/ {
        root $WEB_ROOT;
        allow all;
        try_files \$uri =404;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    }

    location / {
        try_files \$uri \$uri/ /index.html;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }

    gzip on;
    gzip_types text/css application/javascript text/plain application/json;
    gzip_min_length 1024;
}
EOF

ln -sfn "/etc/nginx/sites-available/$SITE_NAME" "/etc/nginx/sites-enabled/$SITE_NAME"
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable --now nginx
systemctl reload nginx

echo "==> Получаем сертификат для IP $IP"
if [[ ! -f "/etc/letsencrypt/live/$IP/fullchain.pem" ]]; then
  certbot certonly --non-interactive --agree-tos \
    --register-unsafely-without-email \
    --webroot --webroot-path "$WEB_ROOT" \
    --preferred-profile shortlived \
    --ip-address "$IP" \
    --cert-name "$IP" \
    --deploy-hook "systemctl reload nginx"
else
  echo "Сертификат уже есть, получать заново не нужно."
fi

echo "==> Настраиваем автопродление каждые 12 часов"
cat > /etc/systemd/system/certbot-renew.service <<EOF
[Unit]
Description=Renew Let's Encrypt certificates
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$CERTBOT_BIN renew --quiet --non-interactive
EOF

cat > /etc/systemd/system/certbot-renew.timer <<EOF
[Unit]
Description=Twice-daily renewal of Let's Encrypt certificates

[Timer]
OnCalendar=*-*-* 00,12:00:00
RandomizedDelaySec=3600
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now certbot-renew.timer

echo "==> Пишем HTTPS-конфиг nginx"
cat > "/etc/nginx/sites-available/$SITE_NAME" <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    root $WEB_ROOT;

    location ^~ /.well-known/acme-challenge/ {
        root $WEB_ROOT;
        allow all;
        try_files \$uri =404;
    }

    location / {
        return 301 https://\$host\$request_uri;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }
}

server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    server_name _;

    ssl_certificate     /etc/letsencrypt/live/$IP/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$IP/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    root $WEB_ROOT;
    index index.html;

    location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    }

    location / {
        try_files \$uri \$uri/ /index.html;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }

    gzip on;
    gzip_types text/css application/javascript text/plain application/json;
    gzip_min_length 1024;
}
EOF

nginx -t
systemctl reload nginx

if [[ -f "$WEB_ROOT/scripts/backup-setup.sh" ]]; then
  echo "==> Настраиваем бэкапы топа"
  bash "$WEB_ROOT/scripts/backup-setup.sh"
fi

if [[ -f "$WEB_ROOT/scripts/monitor-setup.sh" ]]; then
  echo "==> Настраиваем мониторинг сервера"
  bash "$WEB_ROOT/scripts/monitor-setup.sh"
fi

if [[ -f "$WEB_ROOT/scripts/ssh-notify-setup.sh" ]]; then
  echo "==> Настраиваем уведомления об SSH-входах"
  bash "$WEB_ROOT/scripts/ssh-notify-setup.sh"
fi

echo "==> Открываем 443-й порт в ufw, если он включён"
if command -v ufw >/dev/null 2>&1; then
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
fi

echo ""
echo "Готово! Игра доступна по адресу: https://$IP"
echo "Сертификат короткоживущий (6 дней), но systemd-таймер обновляет его дважды в день."
curl -sS -I "https://$IP" | head -n 6 || true
