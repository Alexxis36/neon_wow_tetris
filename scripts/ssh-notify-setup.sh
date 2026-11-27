#!/usr/bin/env bash
set -euo pipefail

# Ставит PAM-хук: успешный SSH-вход отправляет алерт в Telegram
# через тот же Cloudflare Worker, что и мониторинг.
# Запуск: sudo bash scripts/ssh-notify-setup.sh

if [[ $EUID -ne 0 ]]; then
  echo "Нужны права root: sudo bash scripts/ssh-notify-setup.sh" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="/usr/local/bin/neon-ssh-notify"
PAM_FILE="/etc/pam.d/sshd"
HOOK="session    optional    pam_exec.so type=open_session $BIN"

echo "==> Устанавливаем утилиты"
DEBIAN_FRONTEND=noninteractive apt-get install -y libpam-modules python3 curl >/dev/null

echo "==> Устанавливаем скрипт в $BIN"
install -m 755 "$SCRIPT_DIR/ssh-login-notify.sh" "$BIN"

if [[ ! -f "$PAM_FILE" ]]; then
  echo "Не найден $PAM_FILE" >&2
  exit 1
fi

if grep -Fq "$BIN" "$PAM_FILE"; then
  echo "Хук уже прописан в $PAM_FILE"
else
  echo "==> Добавляем PAM-хук в $PAM_FILE"
  cp -p "$PAM_FILE" "$PAM_FILE.before-neon-ssh-notify-$(date +%Y%m%d%H%M%S)"
  printf '\n# NEON TETRIS: уведомление об SSH-входе\n%s\n' "$HOOK" >> "$PAM_FILE"
fi

echo ""
echo "Готово. При следующем успешном SSH-входе придёт уведомление в Telegram."
echo "Отключить можно, убрав строку с $BIN из $PAM_FILE."
