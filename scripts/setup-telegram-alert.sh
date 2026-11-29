#!/usr/bin/env bash
# Turn on the relay's offline alerts (Telegram). Run ON THE VPS, once:
#
#   ssh -t pc1@103.163.216.32 'bash ~/remote-desk/scripts/setup-telegram-alert.sh'
#
# Before: in Telegram, @BotFather → /newbot → copy the token it gives.
# The script asks for the token (not echoed, never on a command line), waits
# for you to press Start in the new bot's chat to learn the chat id, writes
# ALERT_TELEGRAM_TOKEN / ALERT_TELEGRAM_CHAT into relay/.env (old one kept as
# .env.bak-alert), sends a test message and restarts the relay (sudo).
set -euo pipefail
ENV="${ENV_FILE:-$HOME/remote-desk/relay/.env}"
[ -f "$ENV" ] || { echo "Không thấy $ENV"; exit 1; }

# Telegram API call with the token kept off the command line (curl reads it from stdin).
tg() { # tg METHOD [curl args…]
  local m="$1"; shift
  printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TOK" "$m" | curl -fsS -m 20 -K - "$@"
}

read -rsp "Token bot Telegram (từ @BotFather): " TOK; echo
[[ "$TOK" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] || { echo "Token không đúng dạng 123456:ABC…"; exit 1; }
BOT=$(tg getMe | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["username"])') \
  || { echo "Telegram không nhận token này"; exit 1; }

echo "Mở Telegram, vào chat với @$BOT, bấm Start (hoặc gửi 1 tin bất kỳ). Đang chờ tối đa 5 phút…"
CHAT=""
for _ in $(seq 1 60); do
  CHAT=$(tg getUpdates | python3 -c 'import json,sys
r = json.load(sys.stdin).get("result", [])
ids = [u["message"]["chat"]["id"] for u in r if "message" in u]
print(ids[-1] if ids else "")') || CHAT=""
  [ -n "$CHAT" ] && break
  sleep 5
done
[ -n "$CHAT" ] || { echo "Không thấy tin nhắn nào gửi tới @$BOT"; exit 1; }

cp -p "$ENV" "$ENV.bak-alert"
sed -i '/^ALERT_TELEGRAM_TOKEN=/d;/^ALERT_TELEGRAM_CHAT=/d' "$ENV"
printf 'ALERT_TELEGRAM_TOKEN=%s\nALERT_TELEGRAM_CHAT=%s\n' "$TOK" "$CHAT" >> "$ENV"
chmod 600 "$ENV"
tg sendMessage -d "chat_id=$CHAT" --data-urlencode "text=✅ RemoteDesk: đã bật báo máy offline (sau 5 phút mất kết nối)" >/dev/null
echo "Đã ghi cấu hình và gửi tin thử tới @$BOT."

echo "Khởi động lại relay (mật khẩu sudo của $(whoami)):"
sudo systemctl restart remote-desk
sleep 2
systemctl is-active remote-desk
