'use strict';

// Cloudflare Worker: ретранслятор алертов NEON TETRIS в Telegram.
// Нужен, если с VPS Telegram API недоступен (например, сервер в РФ).
//
// Токен бота хранится в секрете Worker TELEGRAM_BOT_TOKEN и НЕ передаётся сервером.
// Сервер присылает только общий секрет, chat_id и текст:
//
//   POST https://<worker>.<account>.workers.dev/send
//   X-Relay-Secret: <TELEGRAM_RELAY_SECRET>
//   {"chat_id":"123456789","text":"⚠️ NEON TETRIS: ..."}
//
// Секреты Worker (Settings → Variables):
//   TELEGRAM_BOT_TOKEN   — токен от @BotFather
//   TELEGRAM_RELAY_SECRET — случайная строка, та же что на сервере

const TELEGRAM_API = 'https://api.telegram.org';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method not allowed' }, 405);
    }

    const supplied = request.headers.get('X-Relay-Secret') || '';
    const expected = env.TELEGRAM_RELAY_SECRET || '';
    if (!expected || supplied !== expected) {
      return json({ ok: false, error: 'unauthorized' }, 401);
    }

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return json({ ok: false, error: 'invalid json' }, 400);
    }

    const chatId = body && body.chat_id;
    const text = typeof (body && body.text) === 'string' ? body.text.slice(0, 4000) : '';
    const token = env.TELEGRAM_BOT_TOKEN || '';

    if (!chatId || !text || !token) {
      return json({ ok: false, error: 'missing chat_id, text or token' }, 400);
    }

    try {
      const res = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: String(chatId), text })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        return json({ ok: false, error: data.description || `telegram ${res.status}` }, 502);
      }
      return json({ ok: true, message_id: data.result && data.result.message_id });
    } catch (err) {
      return json({ ok: false, error: String((err && err.message) || err) }, 502);
    }
  }
};
