'use strict';

// Минимальный API для общего топа NEON TETRIS. Без внешних зависимостей.
// Запускается systemd-сервисом и проксируется nginx по /api/.
//
// Защита от накрутки:
//   • лимит запросов с IP;
//   • одноразовый подписанный токен партии (HMAC) с серверным временем начала;
//   • проверка правдоподобия очков по времени партии, уровню и линиям;
//   • детерминированный seed 7-bag, чтобы в будущем можно было проверять реплеи.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_FILE ? path.dirname(process.env.DATA_FILE) : '/var/lib/neon-tetris';
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, 'scores.json');
const SECRET_FILE = process.env.SECRET_FILE || path.join(DATA_DIR, 'session-secret.key');
const USED_FILE = process.env.USED_FILE || path.join(DATA_DIR, 'used-tokens.json');

const MAX_NAME = 16;
const MAX_ENTRIES = 50;
const MAX_BODY = 8192;
const RANGES = new Set(['all', 'today', 'week']);
const MAX_SCORE = 2_000_000;
const MAX_SESSION_AGE_MS = 2 * 60 * 60 * 1000;
const USED_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

let players = [];
let usedTokens = new Map(); // tokenId -> timestamp
let secret = null;
let queue = Promise.resolve();

const submitHits = new Map();
const sessionHits = new Map();

// ---------- Утилиты ----------

function cleanName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME) || 'Игрок';
}

function cleanScore(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_SCORE);
}

function cleanInt(raw, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clientIp(req) {
  // nginx выставляет X-Real-IP сам и перезаписывает клиентский заголовок.
  // X-Forwarded-For может содержать подставные значения, поэтому берём последний адрес.
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return real.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) {
    const parts = forwarded.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateLimited(map, key, max, windowMs) {
  const now = Date.now();
  const hits = (map.get(key) || []).filter(t => now - t < windowMs);
  hits.push(now);
  map.set(key, hits);
  // Периодическая чистка, чтобы карта не росла вечно.
  if (map.size > 5000) {
    for (const [k, times] of map) {
      if (!times.length || now - times[times.length - 1] > windowMs) map.delete(k);
    }
  }
  return hits.length > max;
}

function sortPlayers() {
  players.sort((a, b) => b.score - a.score || String(a.updatedAt).localeCompare(String(b.updatedAt)));
  players = players.slice(0, MAX_ENTRIES);
}

function normalizeRange(raw) {
  return RANGES.has(raw) ? raw : 'all';
}

function rangeThreshold(range) {
  if (range === 'today') {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return start.getTime();
  }
  if (range === 'week') return Date.now() - 7 * 24 * 60 * 60 * 1000;
  return 0;
}

function top(n = 5, range = 'all') {
  const threshold = rangeThreshold(range);
  return players
    .filter(p => threshold === 0 || Date.parse(p.updatedAt) >= threshold)
    .slice(0, n)
    .map(p => ({ name: p.name, score: p.score }));
}

async function persist() {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${DATA_FILE}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(players, null, 2));
  await fs.promises.rename(tmp, DATA_FILE);
}

async function persistUsed() {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${USED_FILE}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify([...usedTokens.entries()].map(([id, at]) => ({ id, at }))));
  await fs.promises.rename(tmp, USED_FILE);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- Подписанные токены партии ----------

async function initSecret() {
  try {
    secret = await fs.promises.readFile(SECRET_FILE);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    secret = crypto.randomBytes(32);
    await fs.promises.writeFile(SECRET_FILE, secret, { mode: 0o600 });
  }
}

function sign(payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function makeSession() {
  const payload = Buffer.from(JSON.stringify({
    iat: Date.now(),
    seed: crypto.randomBytes(4).readUInt32BE(0),
    nonce: crypto.randomBytes(12).toString('hex')
  })).toString('base64url');
  return { token: `${payload}.${sign(payload)}` };
}

function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

  const expected = Buffer.from(sign(parts[0]));
  const actual = Buffer.from(parts[1]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }

  const now = Date.now();
  if (!Number.isFinite(payload.iat) || payload.iat > now + 60_000 || now - payload.iat > MAX_SESSION_AGE_MS) return null;
  if (!Number.isInteger(payload.seed) || payload.seed < 0 || payload.seed > 0xFFFFFFFF) return null;
  if (typeof payload.nonce !== 'string' || payload.nonce.length < 16) return null;

  return { id: parts[0], iat: payload.iat, seed: payload.seed };
}

function maxPlausibleScore(session, level, lines) {
  const elapsedSec = Math.max(0, (Date.now() - session.iat) / 1000);
  // Щедрые лимиты: обычная игра иногда даёт всплески очков от каскадов.
  const byTime = 10_000 + elapsedSec * 1_200 + level * 3_000;
  const byLines = lines > 0 ? 10_000 + lines * level * 2_500 : Infinity;
  return Math.floor(Math.min(MAX_SCORE, byTime, byLines));
}

// ---------- Топ ----------

async function init() {
  await initSecret();

  try {
    const text = await fs.promises.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      players = parsed
        .filter(p => p && typeof p.name === 'string')
        .map(p => ({
          name: cleanName(p.name),
          score: cleanScore(p.score),
          updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : ''
        }))
        .filter(p => p.score > 0);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Не удалось прочитать scores.json:', err.message);
  }
  sortPlayers();
  await persist();

  try {
    const text = await fs.promises.readFile(USED_FILE, 'utf8');
    const parsed = JSON.parse(text);
    const now = Date.now();
    if (Array.isArray(parsed)) {
      usedTokens = new Map(
        parsed
          .filter(x => x && typeof x.id === 'string' && Number.isFinite(x.at))
          .filter(x => now - x.at < USED_TOKEN_TTL_MS)
          .map(x => [x.id, x.at])
      );
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Не удалось прочитать used-tokens.json:', err.message);
  }
  await persistUsed();
}

// Все изменения сериализуем, чтобы параллельные запросы не теряли рекорды
// и не давали двум запросам использовать один и тот же токен.
function submit(name, score, tokenId, level, lines, range) {
  queue = queue.catch(() => {}).then(async () => {
    if (usedTokens.has(tokenId)) return { error: 'token already used', status: 409 };

    usedTokens.set(tokenId, Date.now());
    await persistUsed();

    const key = name.toLocaleLowerCase('ru');
    const idx = players.findIndex(p => p.name.toLocaleLowerCase('ru') === key);
    const now = new Date().toISOString();

    if (idx >= 0) {
      if (score > players[idx].score) {
        players[idx].score = score;
        players[idx].updatedAt = now;
      }
    } else {
      players.push({ name, score, updatedAt: now });
    }

    sortPlayers();
    await persist();
    return { top: top(5, range) };
  });
  return queue;
}

// ---------- HTTP ----------

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    return sendJson(res, 400, { error: 'bad request' });
  }

  const ip = clientIp(req);

  if (url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/session' && req.method === 'GET') {
    if (rateLimited(sessionHits, ip, 30, 5 * 60_000)) {
      return sendJson(res, 429, { error: 'too many sessions' });
    }
    return sendJson(res, 200, makeSession());
  }

  if (url.pathname === '/api/scores' && req.method === 'GET') {
    const range = normalizeRange(url.searchParams.get('range'));
    return sendJson(res, 200, { top: top(5, range), range });
  }

  if (url.pathname === '/api/scores' && req.method === 'POST') {
    if (rateLimited(submitHits, ip, 6, 60_000) || rateLimited(submitHits, `${ip}:hour`, 30, 60 * 60_000)) {
      return sendJson(res, 429, { error: 'too many requests' });
    }

    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      console.error('Ошибка POST /api/scores:', err.message);
      return sendJson(res, 400, { error: 'bad request' });
    }

    const name = cleanName(body && body.name);
    const score = cleanScore(body && body.score);
    const level = cleanInt(body && body.level, 1, 99);
    const lines = cleanInt(body && body.lines, 0, 100_000);
    const range = normalizeRange(body && body.range);
    const session = verifyToken(body && body.token);

    if (!session) {
      return sendJson(res, 401, { error: 'invalid session' });
    }
    if (score <= 0) {
      return sendJson(res, 400, { error: 'invalid score' });
    }
    if (score > maxPlausibleScore(session, level, lines)) {
      return sendJson(res, 422, { error: 'score too high' });
    }

    try {
      const result = await submit(name, score, session.id, level, lines, range);
      if (result.error) return sendJson(res, result.status, { error: result.error });
      return sendJson(res, 200, { top: result.top });
    } catch (err) {
      console.error('Ошибка сохранения рекорда:', err);
      return sendJson(res, 500, { error: 'internal error' });
    }
  }

  return sendJson(res, 404, { error: 'not found' });
});

init()
  .then(() => {
    server.listen(PORT, '127.0.0.1', () => {
      console.log(`Neon Tetris API слушает 127.0.0.1:${PORT}`);
    });
  })
  .catch(err => {
    console.error('Не удалось запустить API:', err);
    process.exit(1);
  });
