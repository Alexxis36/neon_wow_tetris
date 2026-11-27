#!/usr/bin/env bash
# PAM open_session hook для sshd: уведомляет в Telegram об успешном SSH-входе.
# Никогда не блокирует вход: любая ошибка игнорируется.

set -uo pipefail

ENV_FILE="/etc/neon-tetris/monitor.env"
[[ -r "$ENV_FILE" ]] || exit 0

set -a
. "$ENV_FILE"
set +a

url="${TELEGRAM_RELAY_URL:-}"
secret="${TELEGRAM_RELAY_SECRET:-}"
chat="${TELEGRAM_CHAT_ID:-}"
[[ -n "$url" && -n "$secret" && -n "$chat" ]] || exit 0

user="${PAM_USER:-unknown}"
rhost="${PAM_RHOST:-unknown}"
service="${PAM_SERVICE:-sshd}"
tty="${PAM_TTY:-unknown}"
when="$(date -u '+%Y-%m-%d %H:%M:%S UTC')"
host="$(hostname)"

# SSH_CLIENT иногда доступен в окружении PAM — берём из него первый адрес.
if [[ -n "${SSH_CLIENT:-}" ]]; then
  rhost="${SSH_CLIENT%% *}"
fi

text="🔐 SSH-вход на сервер
• Пользователь: $user
• IP: $rhost
• TTY: $tty
• Сервис: $service
• Время: $when
• Сервер: $host"

payload="$(python3 -c 'import json, sys; print(json.dumps({"chat_id": sys.argv[1], "text": sys.argv[2]}, ensure_ascii=False))' "$chat" "$text")" || exit 0

curl -fsS --max-time 10 -X POST "$url" \
  -H 'Content-Type: application/json' \
  -H "X-Relay-Secret: ${secret}" \
  --data "$payload" >/dev/null 2>&1 || true

exit 0
