#!/usr/bin/env bash
set -euo pipefail

# Устанавливает ежедневный бэкап топа и утилиту восстановления.
# Запуск: sudo bash scripts/backup-setup.sh

if [[ $EUID -ne 0 ]]; then
  echo "Нужны права root: sudo bash scripts/backup-setup.sh" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="/var/lib/neon-tetris"
BACKUP_DIR="$DATA_DIR/backups"
BIN="/usr/local/bin/neon-backup"
RESTORE="/usr/local/bin/neon-restore-backup"
SERVICE="neon-backup"

echo "==> Готовим каталог бэкапов"
mkdir -p "$DATA_DIR" "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
chown root:root "$BACKUP_DIR"

echo "==> Устанавливаем скрипты в $BIN и $RESTORE"
install -m 755 "$SCRIPT_DIR/backup.sh" "$BIN"
install -m 755 "$SCRIPT_DIR/restore-backup.sh" "$RESTORE"

echo "==> Пишем systemd-юниты"
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=NEON TETRIS leaderboard backup
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BIN
EOF

cat > "/etc/systemd/system/$SERVICE.timer" <<EOF
[Unit]
Description=NEON TETRIS leaderboard backup daily

[Timer]
OnCalendar=*-*-* 03:17:00
RandomizedDelaySec=600
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now "$SERVICE.timer"

echo "==> Первый бэкап"
"$BIN" || true

echo ""
echo "Готово. Таймер: $SERVICE.timer (ежедневно в 03:17 UTC)."
echo "Список бэкапов: sudo $RESTORE"
echo "Восстановление: sudo $RESTORE /var/lib/neon-tetris/backups/neon-tetris-YYYYMMDD-HHMMSS.tar.gz"
