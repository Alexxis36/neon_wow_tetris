#!/usr/bin/env bash
set -euo pipefail

# Однокомандный деплой NEON TETRIS на свежий VPS Ubuntu + nginx.
# Запуск: sudo bash scripts/deploy.sh

REPO_URL="https://github.com/Alexxis36/neon_wow_tetris.git"
WEB_ROOT="/var/www/neon_wow_tetris"
SITE_NAME="neon_wow_tetris"

if [[ $EUID -ne 0 ]]; then
  echo "Нужны права root: sudo bash scripts/deploy.sh" >&2
  exit 1
fi

echo "==> Устанавливаем nginx, git, curl"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y nginx git curl

echo "==> Клонируем репозиторий в $WEB_ROOT"
# Файлы принадлежат www-data, поэтому git как root требует явного trusted-каталога.
git config --global --replace-all safe.directory "$WEB_ROOT" || true
if [[ -e "$WEB_ROOT" ]]; then
  if [[ -d "$WEB_ROOT/.git" ]]; then
    git -C "$WEB_ROOT" pull --ff-only
  else
    echo "$WEB_ROOT уже существует, но не git-репозиторий. Удали его вручную." >&2
    exit 1
  fi
else
  git clone "$REPO_URL" "$WEB_ROOT"
fi

# Владелец — root: nginx всё равно читает файлы по world-read, а git не ругается на права.
chown -R root:root "$WEB_ROOT"
find "$WEB_ROOT" -type d -exec chmod 755 {} +
find "$WEB_ROOT" -type f -exec chmod 644 {} +

if [[ -f "$WEB_ROOT/scripts/leaderboard.sh" ]]; then
  echo "==> Настраиваем API общего топа"
  bash "$WEB_ROOT/scripts/leaderboard.sh"
fi

if [[ -f "$WEB_ROOT/scripts/backup-setup.sh" ]]; then
  echo "==> Настраиваем бэкапы топа"
  bash "$WEB_ROOT/scripts/backup-setup.sh"
fi

IP="$(hostname -I | awk '{print $1}')"
HAS_TLS=false
if [[ -f "/etc/letsencrypt/live/$IP/fullchain.pem" ]]; then HAS_TLS=true; fi

if [[ "$HAS_TLS" == true ]]; then
  echo "==> HTTPS уже настроен, конфиг nginx не перезаписываем"
else
echo "==> Пишем конфиг nginx"
cat > "/etc/nginx/sites-available/$SITE_NAME" <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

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

    # Не отдаём скрытые файлы вроде .git
    location ~ /\.(?!well-known) {
        deny all;
    }

    gzip on;
    gzip_types text/css application/javascript text/plain application/json;
    gzip_min_length 1024;
}
EOF
fi

ln -sfn "/etc/nginx/sites-available/$SITE_NAME" "/etc/nginx/sites-enabled/$SITE_NAME"
rm -f /etc/nginx/sites-enabled/default

echo "==> Проверяем и перезапускаем nginx"
nginx -t
systemctl enable --now nginx
systemctl reload nginx

if [[ -f "$WEB_ROOT/scripts/monitor-setup.sh" ]]; then
  echo "==> Настраиваем мониторинг сервера"
  bash "$WEB_ROOT/scripts/monitor-setup.sh"
fi

if [[ -f "$WEB_ROOT/scripts/ssh-notify-setup.sh" ]]; then
  echo "==> Настраиваем уведомления об SSH-входах"
  bash "$WEB_ROOT/scripts/ssh-notify-setup.sh"
fi

echo "==> Открываем 80-й порт в ufw, если он включён"
if command -v ufw >/dev/null 2>&1; then
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
fi

echo ""
if [[ "$HAS_TLS" == true ]]; then
  echo "Готово! Игра доступна по адресу: https://$IP"
else
  echo "Готово! Игра доступна по адресу: http://$IP"
fi
echo "Если не открывается — проверь Firewall/Security Group провайдера: нужны порты 80 и 443."
