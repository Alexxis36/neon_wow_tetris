#!/usr/bin/env bash
set -euo pipefail

# Восстановление scores.json и duels.json из архива, созданного backup.sh.
# Перед заменой текущие файлы копируются с суффиксом before-restore.

DATA_DIR="${NEON_DATA_DIR:-/var/lib/neon-tetris}"
BACKUP_DIR="$DATA_DIR/backups"

if [[ $# -eq 0 ]]; then
  echo "Доступные бэкапы:"
  ls -1t "$BACKUP_DIR"/neon-tetris-*.tar.gz 2>/dev/null || echo "  (нет)"
  echo
  echo "Использование: sudo /usr/local/bin/neon-restore-backup <архив.tar.gz>"
  exit 0
fi

ARCHIVE="$1"
if [[ ! -f "$ARCHIVE" ]]; then
  echo "Архив не найден: $ARCHIVE" >&2
  exit 1
fi

if ! tar -tzf "$ARCHIVE" | grep -qx 'scores.json'; then
  echo "В архиве нет scores.json" >&2
  exit 1
fi

TS="$(date +%Y%m%d-%H%M%S)"
for f in scores.json duels.json; do
  if [[ -f "$DATA_DIR/$f" ]]; then
    cp -p "$DATA_DIR/$f" "$DATA_DIR/$f.before-restore-$TS"
  fi
done

systemctl stop neon-tetris-api
tar -xzf "$ARCHIVE" -C "$DATA_DIR"
chown www-data:www-data "$DATA_DIR/scores.json"
if [[ -f "$DATA_DIR/duels.json" ]]; then
  chown www-data:www-data "$DATA_DIR/duels.json"
fi
if [[ -f "$DATA_DIR/used-tokens.json" ]]; then
  chown www-data:www-data "$DATA_DIR/used-tokens.json"
fi
systemctl start neon-tetris-api
sleep 1

curl -sS http://127.0.0.1:3000/api/health; echo
echo "Восстановлено из $ARCHIVE"
for f in scores.json duels.json; do
  if [[ -f "$DATA_DIR/$f.before-restore-$TS" ]]; then
    echo "Предыдущий файл сохранён как $f.before-restore-$TS"
  fi
done
