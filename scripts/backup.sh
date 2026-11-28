#!/usr/bin/env bash
set -euo pipefail

# Ежедневный бэкап общего топа и результатов дуэлей NEON TETRIS.
# Архив содержит scores.json, duels.json и used-tokens.json (если есть).
# Секретный ключ сессий НЕ попадает в бэкап намеренно.

DATA_DIR="${NEON_DATA_DIR:-/var/lib/neon-tetris}"
BACKUP_DIR="$DATA_DIR/backups"
SCORES="$DATA_DIR/scores.json"
USED="$DATA_DIR/used-tokens.json"
DUELS="$DATA_DIR/duels.json"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-30}"
TS="$(date +%Y%m%d-%H%M%S)"
ARCHIVE="$BACKUP_DIR/neon-tetris-$TS.tar.gz"

if [[ ! -f "$SCORES" ]]; then
  echo "Не найден $SCORES — нечего бэкапить" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
if [[ "$(id -u)" -eq 0 ]]; then
  chown root:root "$BACKUP_DIR"
fi

files=(scores.json)
if [[ -f "$DUELS" ]]; then
  files+=(duels.json)
fi
if [[ -f "$USED" ]]; then
  files+=(used-tokens.json)
fi

tmp="$(mktemp "$BACKUP_DIR/.neon-tetris-XXXXXX.tar.gz")"
trap 'rm -f "$tmp"' EXIT
tar -czf "$tmp" -C "$DATA_DIR" "${files[@]}"
chmod 600 "$tmp"
mv "$tmp" "$ARCHIVE"
trap - EXIT

# Удаляем архивы старше KEEP_DAYS дней.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'neon-tetris-*.tar.gz' -mtime "+$KEEP_DAYS" -delete

size="$(du -h "$ARCHIVE" | cut -f1)"
echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC') Бэкап создан: $ARCHIVE ($size)"
