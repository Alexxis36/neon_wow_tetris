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
const DUELS_FILE = process.env.DUELS_FILE || path.join(DATA_DIR, 'duels.json');

const MAX_NAME = 16;
const MAX_ENTRIES = 50;
const MAX_BODY = 8192;
const RANGES = new Set(['all', 'today', 'week']);
const MAX_SCORE = 2_000_000;
const MAX_SESSION_AGE_MS = 2 * 60 * 60 * 1000;
const USED_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

// Дуэль: отдельные комнаты и отдельный топ, чтобы не портить общий рекорд.
// Переопределения нужны только для локальных тестов; по умолчанию раунд 2 минуты.
const DUEL_MS = Math.max(1000, Number(process.env.DUEL_MS) || 2 * 60 * 1000);
const DUEL_COUNTDOWN_MS = Math.max(0, Number(process.env.DUEL_COUNTDOWN_MS) || 3000);
const ROOM_WAIT_TTL_MS = 10 * 60 * 1000;
const ROOM_FINISH_TTL_MS = 5 * 60 * 1000;
const DUEL_BOARD_LEN = 20 * 10;
const DUEL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DUEL_ACTIVE_RE = /^[IJLOSTZ]:-?\d{1,3}:-?\d{1,3}:[0-3]$/;

let players = [];
let usedTokens = new Map(); // tokenId -> timestamp
let secret = null;
let queue = Promise.resolve();

let duelResults = [];
let duelQueue = Promise.resolve();
const rooms = new Map(); // code -> комната
const duelStreams = new Map(); // `${code}:${seat}` -> потоки SSE

const submitHits = new Map();
const sessionHits = new Map();
const duelCreateHits = new Map();
const duelPollHits = new Map();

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

// ---------- Дуэли: комнаты, снимки полей, отдельный топ ----------

function newRoomCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(DUEL_CODE_ALPHABET.length);
    for (let i = 0; i < 6; i++) code += DUEL_CODE_ALPHABET[bytes[i] % DUEL_CODE_ALPHABET.length];
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function cleanRoomCode(raw) {
  const code = String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  return code;
}

function cleanBoard(raw) {
  const text = typeof raw === 'string' ? raw.replace(/[^.IJLOSTZ]/g, '').slice(0, DUEL_BOARD_LEN) : '';
  return text.length === DUEL_BOARD_LEN ? text : '.'.repeat(DUEL_BOARD_LEN);
}

function cleanActive(raw) {
  return typeof raw === 'string' && DUEL_ACTIVE_RE.test(raw) ? raw.slice(0, 20) : '';
}

// Эффекты нужны только для отрисовки чужого поля и не влияют на результат.
// Ограничиваем размеры массивов, чтобы снимок не раздувал трафик.
function boundedNumber(raw, min, max) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : 0;
}

function cleanFx(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clearRows = raw.clear && typeof raw.clear === 'object' && Array.isArray(raw.clear.rows)
    ? raw.clear.rows.filter(r => Number.isInteger(r) && r >= 0 && r < 20).slice(0, 4)
    : [];
  const clear = clearRows.length
    ? { rows: clearRows, t: boundedNumber(raw.clear.t, 0, 1) }
    : null;
  const fallMoves = raw.fall && typeof raw.fall === 'object' && Array.isArray(raw.fall.moves)
    ? raw.fall.moves.slice(0, 40).map(m => Array.isArray(m) ? [
        boundedNumber(m[0], -2, 21),
        boundedNumber(m[1], -2, 21),
        boundedNumber(m[2], -2, 11),
        /^[IJLOSTZ]$/.test(String(m[3])) ? String(m[3]) : 'T'
      ] : null).filter(Boolean)
    : [];
  const fall = fallMoves.length
    ? { moves: fallMoves, t: boundedNumber(raw.fall.t, 0, 1) }
    : null;
  const particles = Array.isArray(raw.particles)
    ? raw.particles.slice(0, 80).map(p => Array.isArray(p) ? [
        boundedNumber(p[0], -2, 12),
        boundedNumber(p[1], -2, 22),
        /^#[0-9a-f]{6}$/i.test(String(p[2])) ? String(p[2]) : '#c04bff',
        boundedNumber(p[3], 0, 1)
      ] : null).filter(Boolean)
    : [];
  const popup = raw.popup && typeof raw.popup === 'object' ? {
    title: String(raw.popup.title || '').slice(0, 24),
    score: String(raw.popup.score || '').slice(0, 24),
    bonus: String(raw.popup.bonus || '').slice(0, 24),
    variant: String(raw.popup.variant || '').replace(/[^a-z\- ]/gi, '').slice(0, 32)
  } : null;
  return {
    shake: boundedNumber(raw.shake, 0, 0.3),
    danger: Boolean(raw.danger),
    blink: boundedNumber(raw.blink, 0.4, 1),
    ghostY: raw.ghostY == null ? null : boundedNumber(raw.ghostY, -2, 22),
    clear,
    fall,
    particles,
    popup
  };
}

function publicSeat(seat, you) {
  return {
    name: seat.name,
    score: seat.score,
    lines: seat.lines,
    level: seat.level,
    board: seat.board,
    active: seat.active,
    fx: seat.fx || null,
    connected: Date.now() - seat.lastSeen < 6000,
    ...(you ? { you: true } : {})
  };
}

function advanceRoom(room) {
  const now = Date.now();
  const before = room.status;
  if (room.status === 'countdown' && now >= room.startsAt) room.status = 'playing';
  if (room.status === 'playing' && now >= room.endsAt) {
    finishRoom(room, 'time'); // finishRoom сам сделает broadcast
  } else if (room.status !== before) {
    broadcastRoom(room);
  }
}

function roomState(room, seatIndex) {
  advanceRoom(room);
  return {
    code: room.code,
    status: room.status,
    level: room.level,
    seed: room.seed,
    startsAt: room.startsAt,
    endsAt: room.endsAt,
    now: Date.now(),
    you: seatIndex,
    players: room.seats.map((seat, i) => publicSeat(seat, i === seatIndex)),
    winner: room.winner,
    reason: room.reason || ''
  };
}

function findSeat(code, seatToken) {
  const room = rooms.get(code);
  if (!room || typeof seatToken !== 'string') return null;
  const index = room.seats.findIndex(s => s.secret === seatToken);
  if (index < 0) return null;
  room.seats[index].lastSeen = Date.now();
  return { room, index, seat: room.seats[index] };
}

// SSE: сервер сам толкает состояние комнаты, а клиент не опрашивает его
// каждые 100 мс. Обычный HTTP остаётся запасным вариантом.
function streamKey(code, seatToken) {
  return `${code}:${seatToken.slice(0, 64)}`;
}

function pushState(room, seatIndex, res) {
  try {
    res.write(`data: ${JSON.stringify(roomState(room, seatIndex))}\n\n`);
  } catch (_) {}
}

function broadcastRoom(room) {
  room.seats.forEach((seat, index) => {
    const set = duelStreams.get(streamKey(room.code, seat.secret));
    if (!set) return;
    for (const res of set) pushState(room, index, res);
  });
}

function duelTop(n = 5, range = 'all') {
  const threshold = rangeThreshold(range);
  const stats = new Map();
  for (const r of duelResults) {
    if (threshold && Date.parse(r.date) < threshold) continue;
    const key = r.name.toLocaleLowerCase('ru');
    if (!stats.has(key)) {
      stats.set(key, { name: r.name, games: 0, wins: 0, losses: 0, draws: 0, bestScore: 0 });
    }
    const s = stats.get(key);
    s.games++;
    if (r.result === 'win') s.wins++;
    else if (r.result === 'loss') s.losses++;
    else s.draws++;
    s.bestScore = Math.max(s.bestScore, r.score);
  }
  return [...stats.values()]
    .map(s => ({ ...s, winrate: s.games ? Math.round((s.wins / s.games) * 100) : 0 }))
    .sort((a, b) => b.wins - a.wins || b.bestScore - a.bestScore || b.games - a.games)
    .slice(0, n);
}

async function persistDuels() {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${DUELS_FILE}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(duelResults, null, 2));
  await fs.promises.rename(tmp, DUELS_FILE);
}

function saveDuelResults(room) {
  duelQueue = duelQueue.catch(() => {}).then(async () => {
    const date = new Date().toISOString();
    for (let i = 0; i < room.seats.length; i++) {
      const seat = room.seats[i];
      const other = room.seats[1 - i];
      duelResults.push({
        name: seat.name,
        opponent: other ? other.name : '',
        score: seat.score,
        lines: seat.lines,
        level: seat.level,
        result: room.winner === null ? 'draw' : i === room.winner ? 'win' : 'loss',
        code: room.code,
        date
      });
    }
    duelResults = duelResults.slice(-200);
    await persistDuels();
  }).catch(err => console.error('Не удалось сохранить результат дуэли:', err.message));
}

function finishRoom(room, reason) {
  if (room.status === 'finished') return;
  room.status = 'finished';
  room.finishedAt = Date.now();
  room.reason = reason;
  const [a, b] = room.seats;
  room.winner = !b || a.score === b.score ? null : a.score > b.score ? 0 : 1;
  if (!room.resultSaved && b) {
    room.resultSaved = true;
    saveDuelResults(room);
  }
  broadcastRoom(room);
}

// Фоновая метка времени: сервер заканчивает раунд, даже если оба вкладки молчат.
const roomTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    advanceRoom(room);
    if (room.status === 'waiting' && now - room.createdAt > ROOM_WAIT_TTL_MS) rooms.delete(code);
    if (room.status === 'finished' && now - room.finishedAt > ROOM_FINISH_TTL_MS) rooms.delete(code);
  }
}, 250);
roomTimer.unref();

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

function maxPlausibleDuelScore(room, level, lines) {
  const elapsedSec = Math.max(0, (Date.now() - room.startsAt) / 1000);
  const byTime = 5_000 + elapsedSec * 1_500 + level * 3_000;
  const byLines = lines > 0 ? 5_000 + lines * level * 2_500 : Infinity;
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

  try {
    const text = await fs.promises.readFile(DUELS_FILE, 'utf8');
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      duelResults = parsed
        .filter(r => r && typeof r.name === 'string' && ['win', 'loss', 'draw'].includes(r.result))
        .map(r => ({
          name: cleanName(r.name),
          opponent: cleanName(r.opponent),
          score: cleanScore(r.score),
          lines: cleanInt(r.lines, 0, 100_000, 0),
          level: cleanInt(r.level, 1, 99, 1),
          result: r.result,
          code: typeof r.code === 'string' ? r.code.slice(0, 12) : '',
          date: typeof r.date === 'string' && Number.isFinite(Date.parse(r.date)) ? r.date : new Date().toISOString()
        }))
        .slice(-200);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Не удалось прочитать duels.json:', err.message);
  }
  await persistDuels();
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

  // ---------- Дуэли ----------

  if (url.pathname === '/api/duels/top' && req.method === 'GET') {
    const range = normalizeRange(url.searchParams.get('range'));
    return sendJson(res, 200, { top: duelTop(5, range), range });
  }

  if (url.pathname === '/api/duel/create' && req.method === 'POST') {
    if (rateLimited(duelCreateHits, ip, 30, 60_000)) {
      return sendJson(res, 429, { error: 'too many rooms' });
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, 400, { error: 'bad request' });
    }
    const code = newRoomCode();
    const seat = {
      secret: crypto.randomBytes(18).toString('hex'),
      name: cleanName(body && body.name),
      score: 0, lines: 0, level: cleanInt(body && body.level, 1, 10, 1),
      board: cleanBoard(''), active: '', fx: null, lastSeen: Date.now()
    };
    const room = {
      code,
      level: seat.level,
      seed: crypto.randomBytes(4).readUInt32BE(0),
      status: 'waiting',
      createdAt: Date.now(),
      startsAt: 0,
      endsAt: 0,
      finishedAt: 0,
      seats: [seat],
      winner: null,
      reason: '',
      resultSaved: false
    };
    rooms.set(code, room);
    return sendJson(res, 200, { code, seat: seat.secret, ...roomState(room, 0) });
  }

  if (url.pathname === '/api/duel/join' && req.method === 'POST') {
    if (rateLimited(duelCreateHits, ip, 30, 60_000)) {
      return sendJson(res, 429, { error: 'too many rooms' });
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, 400, { error: 'bad request' });
    }
    const code = cleanRoomCode(body && body.code);
    const room = rooms.get(code);
    if (!room) return sendJson(res, 404, { error: 'room not found' });
    if (room.status !== 'waiting' || room.seats.length >= 2) {
      return sendJson(res, 409, { error: 'room is busy' });
    }
    const seat = {
      secret: crypto.randomBytes(18).toString('hex'),
      name: cleanName(body && body.name),
      score: 0, lines: 0, level: room.level,
      board: cleanBoard(''), active: '', fx: null, lastSeen: Date.now()
    };
    room.seats.push(seat);
    room.status = 'countdown';
    room.startsAt = Date.now() + DUEL_COUNTDOWN_MS;
    room.endsAt = room.startsAt + DUEL_MS;
    broadcastRoom(room); // создатель сразу увидит, что соперник зашёл
    return sendJson(res, 200, { code, seat: seat.secret, ...roomState(room, 1) });
  }

  // Server-Sent Events: состояние комнаты приходит само, без частых опросов.
  // X-Accel-Buffering отключает буферизацию ответа в nginx.
  if (url.pathname === '/api/duel/stream' && req.method === 'GET') {
    const code = cleanRoomCode(url.searchParams.get('code'));
    const seatToken = String(url.searchParams.get('seat') || '').slice(0, 64);
    const found = findSeat(code, seatToken);
    if (!found) return sendJson(res, 401, { error: 'invalid seat' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const key = streamKey(code, seatToken);
    let set = duelStreams.get(key);
    if (!set) { set = new Set(); duelStreams.set(key, set); }
    set.add(res);
    pushState(found.room, found.index, res);

    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) { /* соединение закрыто */ }
    }, 15_000);

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      set.delete(res);
      if (!set.size) duelStreams.delete(key);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return;
  }

  if (url.pathname === '/api/duel/state' && req.method === 'GET') {
    const code = cleanRoomCode(url.searchParams.get('code'));
    const seatToken = String(url.searchParams.get('seat') || '').slice(0, 64);
    if (rateLimited(duelPollHits, `${ip}:${code}:${seatToken}`, 100, 5000)) {
      return sendJson(res, 429, { error: 'too many requests' });
    }
    const found = findSeat(code, seatToken);
    if (!found) return sendJson(res, 401, { error: 'invalid seat' });
    if (found.room.status === 'playing' && Date.now() >= found.room.endsAt) {
      finishRoom(found.room, 'time');
    }
    const snapshot = roomState(found.room, found.index);
    return sendJson(res, 200, snapshot);
  }

  if (url.pathname === '/api/duel/update' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, 400, { error: 'bad request' });
    }
    const code = cleanRoomCode(body && body.code);
    const seatToken = String(body && body.seat || '').slice(0, 64);
    if (rateLimited(duelPollHits, `${ip}:${code}:${seatToken}`, 100, 5000)) {
      return sendJson(res, 429, { error: 'too many requests' });
    }
    const found = findSeat(code, seatToken);
    if (!found) return sendJson(res, 401, { error: 'invalid seat' });
    const { room, seat } = found;

    if (room.status === 'playing') {
      const score = cleanScore(body.score);
      const lines = cleanInt(body.lines, 0, 100_000, 0);
      const level = cleanInt(body.level, 1, 99, 1);
      // Счёт только растёт и не превышает правдоподобного для этого времени.
      if (score > seat.score && score <= maxPlausibleDuelScore(room, level, lines)) seat.score = score;
      seat.lines = Math.max(seat.lines, lines);
      seat.level = level;
      seat.board = cleanBoard(body.board);
      seat.active = cleanActive(body.active);
      seat.fx = cleanFx(body.fx);
    }
    if (Date.now() >= room.endsAt && room.status === 'playing') {
      finishRoom(room, 'time');
    } else if (room.status === 'playing') {
      broadcastRoom(room); // соперник видит поле сразу после снимка
    }
    return sendJson(res, 200, roomState(room, found.index));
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
