'use strict';

// Минимальный API для общего топа NEON TETRIS. Без внешних зависимостей.
// Запускается systemd-сервисом и проксируется nginx по /api/.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.DATA_FILE || '/var/lib/neon-tetris/scores.json';
const MAX_NAME = 16;
const MAX_ENTRIES = 50;
const MAX_BODY = 8192;

let players = [];
let queue = Promise.resolve();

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
  return Math.min(Math.floor(n), 1e12);
}

function sortPlayers() {
  players.sort((a, b) => b.score - a.score || String(a.updatedAt).localeCompare(String(b.updatedAt)));
  players = players.slice(0, MAX_ENTRIES);
}

function top(n = 5) {
  return players.slice(0, n).map(p => ({ name: p.name, score: p.score }));
}

async function persist() {
  await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
  const tmp = `${DATA_FILE}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(players, null, 2));
  await fs.promises.rename(tmp, DATA_FILE);
}

async function init() {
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

// Все изменения сериализуем, чтобы параллельные записи не теряли рекорды.
function upsert(name, score) {
  queue = queue.catch(() => {}).then(async () => {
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
    return top(5);
  });
  return queue;
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    return sendJson(res, 400, { error: 'bad request' });
  }

  if (url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/scores' && req.method === 'GET') {
    return sendJson(res, 200, { top: top(5) });
  }

  if (url.pathname === '/api/scores' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req));
      const name = cleanName(body && body.name);
      const score = cleanScore(body && body.score);
      const list = await upsert(name, score);
      return sendJson(res, 200, { top: list });
    } catch (err) {
      console.error('Ошибка POST /api/scores:', err.message);
      return sendJson(res, 400, { error: 'bad request' });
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
