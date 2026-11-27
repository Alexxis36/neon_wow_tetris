#!/usr/bin/env bash
set -uo pipefail

# Проверка здоровья NEON TETRIS: сайт, API, сервисы и срок сертификата.
# Запускается systemd-таймером каждые 6 часов и по OnFailure сервисов.
# Результат пишется в journal; при наличии Telegram-токена уходит уведомление.

CONFIG_FILE="/etc/neon-tetris/monitor.env"
STATE_DIR="/var/lib/neon-tetris"
STATE_FILE="$STATE_DIR/monitor.state"
CERT_WARN_DAYS=2
REPEAT_ALERT_SEC=86400

if [[ -r "$CONFIG_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
fi

mkdir -p "$STATE_DIR"

IP="$(hostname -I | awk '{print $1}')"
if [[ -z "$IP" ]]; then
  echo "Не удалось определить IP сервера" >&2
  exit 1
fi

NOW="$(date +%s)"
HOST="$(hostname)"
problems=()
CERT="/etc/letsencrypt/live/$IP/cert.pem"

if [[ -f "$CERT" ]]; then
  BASE="https://$IP"
else
  BASE="http://$IP"
fi

add_problem() { problems+=("$1"); }

# --- Сайт ---
code="$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 10 "$BASE/" 2>/dev/null || true)"
if [[ "$code" != "200" ]]; then
  add_problem "Сайт отвечает $code (ожидался 200)"
fi

# --- API топа ---
api_body="$(curl -fsS --max-time 10 "$BASE/api/health" 2>/dev/null || true)"
if [[ "$api_body" != *'"ok":true'* ]]; then
  add_problem "API топа недоступен или вернул: ${api_body:-пусто}"
fi

# --- Сервисы ---
for unit in nginx neon-tetris-api certbot-renew.timer; do
  if ! systemctl is-active --quiet "$unit" 2>/dev/null; then
    add_problem "$unit не активен"
  fi
done

# --- Срок действия сертификата ---
if [[ ! -f "$CERT" ]]; then
  add_problem "Сертификат не найден: $CERT"
else
  end_date="$(openssl x509 -enddate -noout -in "$CERT" 2>/dev/null | cut -d= -f2-)"
  if [[ -z "$end_date" ]]; then
    add_problem "Не удалось прочитать дату окончания сертификата"
  else
    end_epoch="$(date -u -d "$end_date" +%s 2>/dev/null || echo 0)"
    days_left=$(( (end_epoch - NOW + 86399) / 86400 ))
    if (( days_left < CERT_WARN_DAYS )); then
      add_problem "Сертификат истекает через $days_left дн. ($end_date)"
    fi
  fi
fi

# --- Свежесть бэкапа топа ---
BACKUP_DIR="$STATE_DIR/backups"
latest="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'neon-tetris-*.tar.gz' -printf '%T@\n' 2>/dev/null | sort -n | tail -n 1)"
if [[ -z "$latest" ]]; then
  add_problem "Бэкап топа не найден"
else
  backup_age_hours=$(( (NOW - ${latest%.*}) / 3600 ))
  if (( backup_age_hours > 48 )); then
    add_problem "Последний бэкап топа был $backup_age_hours ч назад"
  fi
fi

# --- Формирование состояния ---
if (( ${#problems[@]} == 0 )); then
  signature="OK"
  message="✅ NEON TETRIS ($HOST, $IP): всё работает"
else
  signature="$(printf '%s\n' "${problems[@]}" | sort | tr '\n' '|')"
  printf -v message '⚠️ NEON TETRIS (%s, %s):\n' "$HOST" "$IP"
  for p in "${problems[@]}"; do
    printf -v line '• %s\n' "$p"
    message+="$line"
  done
fi

last_signature=""
last_time=0
if [[ -f "$STATE_FILE" ]]; then
  last_signature="$(sed -n '1p' "$STATE_FILE")"
  last_time="$(sed -n '2p' "$STATE_FILE")"
fi
last_time="${last_time:-0}"

should_send=false
if [[ "$signature" != "$last_signature" ]]; then
  should_send=true
elif [[ "$signature" != "OK" ]] && (( NOW - last_time >= REPEAT_ALERT_SEC )); then
  should_send=true
fi

printf '%s\n%s\n' "$signature" "$NOW" > "$STATE_FILE"

echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC') $message"

if [[ "$should_send" != true ]]; then
  exit 0
fi

send_telegram() {
  local chat="${TELEGRAM_CHAT_ID:-}"
  local token="${TELEGRAM_BOT_TOKEN:-}"
  local relay="${TELEGRAM_RELAY_URL:-}"
  local secret="${TELEGRAM_RELAY_SECRET:-}"
  local response payload

  if [[ -z "$chat" ]]; then
    return 0
  fi

  payload="$(python3 -c 'import json, sys; print(json.dumps({"chat_id": sys.argv[1], "text": sys.argv[2]}, ensure_ascii=False))' "$chat" "$message")"

  # Cloudflare Worker: токен бота лежит в Worker, сервер шлёт только секрет и текст.
  if [[ -n "$relay" && -n "$secret" ]]; then
    if ! response="$(curl -fsS --max-time 15 -X POST "$relay" \
        -H 'Content-Type: application/json' \
        -H "X-Relay-Secret: ${secret}" \
        --data "$payload" 2>/dev/null)" || [[ "$response" != *'"ok":true'* ]]; then
      echo "Не удалось отправить сообщение через Cloudflare relay" >&2
    fi
    return 0
  fi

  # Прямая отправка, если Telegram доступен с сервера.
  if [[ -n "$token" ]]; then
    if ! response="$(curl -fsS --max-time 15 -X POST "https://api.telegram.org/bot${token}/sendMessage" \
        -H 'Content-Type: application/json' \
        --data "$payload" 2>/dev/null)" || [[ "$response" != *'"ok":true'* ]]; then
      echo "Не удалось отправить сообщение в Telegram" >&2
    fi
  fi
}

send_telegram
