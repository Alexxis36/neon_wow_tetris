(() => {
  'use strict';

  // Страница дуэли: создаёт/открывает комнату, рисует поле соперника по снимкам
  // из iframe и опрашивает сервер. Таймер и победитель — на сервере.
  const STORAGE_KEY = 'neon-tetris-v1';
  const COLS = 10;
  const ROWS = 20;
  const CELL = 12;

  const COLORS = {
    I: '#00f0ff', J: '#3b6bff', L: '#ff9f1c', O: '#ffe600',
    S: '#39ff14', T: '#c04bff', Z: '#ff2e63'
  };
  const SHAPES = {
    I: [[0,0,0,0],[1,1,1,1],[0,0,0,0],[0,0,0,0]],
    J: [[1,0,0],[1,1,1],[0,0,0]],
    L: [[0,0,1],[1,1,1],[0,0,0]],
    O: [[1,1],[1,1]],
    S: [[0,1,1],[1,1,0],[0,0,0]],
    T: [[0,1,0],[1,1,1],[0,0,0]],
    Z: [[1,1,0],[0,1,1],[0,0,0]]
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    lobby: $('lobby'), room: $('room'), result: $('result'),
    name: $('duel-name'), level: $('duel-level'), code: $('duel-code'),
    create: $('duel-create'), join: $('duel-join'), status: $('duel-status'),
    roomCode: $('room-code'), copyCode: $('copy-code'), copyLink: $('copy-link'),
    leave: $('leave-room'), timer: $('duel-timer'), phase: $('duel-phase'),
    frame: $('game-frame'), rivalBoard: $('rival-board'),
    youName: $('you-name'), youScore: $('you-score'), youLines: $('you-lines'), youLevel: $('you-level'),
    rivalName: $('rival-name'), rivalScore: $('rival-score'), rivalLines: $('rival-lines'), rivalLevel: $('rival-level'),
    resultEyebrow: $('result-eyebrow'), resultTitle: $('result-title'), resultText: $('result-text'),
    rematch: $('rematch'), back: $('back-to-lobby'), top: $('duel-top')
  };

  const ctx = el.rivalBoard.getContext('2d');

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const p = raw ? JSON.parse(raw) : {};
      return {
        name: typeof p.playerName === 'string' ? p.playerName.slice(0, 16) : '',
        level: Number.isFinite(Number(p.startLevel)) ? Math.min(10, Math.max(1, Number(p.startLevel))) : 1
      };
    } catch (_) {
      return { name: '', level: 1 };
    }
  }

  const settings = loadSettings();
  el.name.value = settings.name;
  el.level.value = String(settings.level);

  const invite = new URLSearchParams(window.location.search).get('join');
  if (invite) {
    el.code.value = invite.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);
    setStatus('Код подставлен — введи имя и присоединяйся.');
  }

  let session = null;       // { code, seat, name, level, you }
  let stateCache = null;
  let pollTimer = null;
  let updateTimer = null;
  let gameReady = false;
  let gameStarted = false;
  let lastSnapshot = null;
  let lastUpdateAt = 0;
  let finished = false;

  // ---------- Утилиты ----------

  function cleanName(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16);
  }

  function setStatus(text, isError = false) {
    el.status.textContent = text || '';
    el.status.classList.toggle('is-error', Boolean(isError));
  }

  const fmtNumber = (n) => Number.isFinite(Number(n)) ? Number(n).toLocaleString('ru-RU') : '0';

  function fmtClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function saveName(name) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const fresh = raw ? JSON.parse(raw) : {};
      fresh.playerName = name;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
    } catch (_) {}
  }

  async function api(path, options = {}) {
    const res = await fetch(path, { cache: 'no-store', ...options });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function copyText(text, btn) {
    const old = btn.textContent;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
      else {
        const tmp = document.createElement('textarea');
        tmp.value = text;
        tmp.style.position = 'fixed';
        tmp.style.opacity = '0';
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand('copy');
        tmp.remove();
      }
      btn.textContent = 'СКОПИРОВАНО';
    } catch (_) {
      btn.textContent = 'НЕ УДАЛОСЬ';
    }
    setTimeout(() => { btn.textContent = old; }, 1400);
  }

  function stopTimers() {
    if (pollTimer) clearInterval(pollTimer);
    if (updateTimer) clearInterval(updateTimer);
    pollTimer = null;
    updateTimer = null;
  }

  // ---------- Рендер поля соперника ----------

  function rotateMatrix(m, times) {
    let out = m;
    for (let t = 0; t < times; t++) {
      const n = out.length;
      out = Array.from({ length: n }, (_, r) =>
        Array.from({ length: n }, (_, c) => out[n - 1 - c][r])
      );
    }
    return out;
  }

  function drawCell(r, c, type, alpha = 1) {
    const x = c * CELL;
    const y = r * CELL;
    const color = COLORS[type];
    if (!color) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.shadowColor = color;
    ctx.shadowBlur = 8;
    ctx.fillStyle = color;
    ctx.fillRect(x + 1, y + 1, CELL - 2, CELL - 2);
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.fillRect(x + 2, y + 2, CELL - 4, 2);
    ctx.restore();
  }

  function drawRival(boardText, activeText) {
    ctx.clearRect(0, 0, COLS * CELL, ROWS * CELL);
    ctx.fillStyle = '#06050f';
    ctx.fillRect(0, 0, COLS * CELL, ROWS * CELL);
    ctx.strokeStyle = 'rgba(120,100,255,0.14)';
    ctx.lineWidth = 0.5;
    for (let c = 1; c < COLS; c++) {
      ctx.beginPath(); ctx.moveTo(c * CELL + 0.5, 0); ctx.lineTo(c * CELL + 0.5, ROWS * CELL); ctx.stroke();
    }
    for (let r = 1; r < ROWS; r++) {
      ctx.beginPath(); ctx.moveTo(0, r * CELL + 0.5); ctx.lineTo(COLS * CELL, r * CELL + 0.5); ctx.stroke();
    }

    const cells = typeof boardText === 'string' ? boardText : '';
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const type = cells[r * COLS + c];
        if (type && type !== '.') drawCell(r, c, type);
      }
    }

    const m = typeof activeText === 'string'
      ? /^([IJLOSTZ]):(\d{1,2}):(\d{1,2}):([0-3])$/.exec(activeText) : null;
    if (!m) return;
    const matrix = rotateMatrix(SHAPES[m[1]], Number(m[4]));
    const px = Number(m[2]);
    const py = Number(m[3]);
    for (let r = 0; r < matrix.length; r++) {
      for (let c = 0; c < matrix[r].length; c++) {
        if (!matrix[r][c]) continue;
        const x = px + c;
        const y = py + r;
        if (x >= 0 && x < COLS && y >= 0 && y < ROWS) drawCell(y, x, m[1], 0.9);
      }
    }
  }

  // ---------- Обмен с игровым iframe ----------

  function postToGame(data) {
    try {
      el.frame.contentWindow.postMessage({ source: 'neon-duel', ...data }, window.location.origin);
    } catch (_) {}
  }

  function reloadGame() {
    gameReady = false;
    gameStarted = false;
    lastSnapshot = null;
    el.frame.src = `index.html?duel=1&r=${Date.now()}`;
  }

  function maybeStartGame(state) {
    if (!session || gameStarted || !gameReady || state.status !== 'playing') return;
    gameStarted = true;
    postToGame({ type: 'start', seed: state.seed, level: state.level, name: session.name });
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== window.location.origin) return;
    const data = e.data;
    if (!data || data.source !== 'neon-duel-game') return;

    if (data.type === 'ready') {
      gameReady = true;
      if (stateCache) maybeStartGame(stateCache);
    } else if (data.type === 'snapshot') {
      lastSnapshot = data;
      el.youScore.textContent = fmtNumber(Math.max(session ? session.serverScore || 0 : 0, data.score || 0));
      el.youLines.textContent = fmtNumber(data.lines || 0);
      el.youLevel.textContent = fmtNumber(data.level || 1);
      sendUpdate();
    } else if (data.type === 'topout') {
      setStatus('Поле заполнено — твои очки зафиксированы.');
      sendUpdate(true);
    }
  });

  el.frame.addEventListener('load', () => postToGame({ type: 'ping' }));
  postToGame({ type: 'ping' });

  // ---------- Комната ----------

  async function createRoom() {
    const name = cleanName(el.name.value);
    if (!name) {
      setStatus('Введи имя — оно будет видно сопернику.', true);
      el.name.focus();
      return;
    }
    setStatus('Создаём комнату...');
    try {
      const level = Math.min(10, Math.max(1, Number(el.level.value) || 1));
      const data = await api('/api/duel/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, level })
      });
      saveName(name);
      enterRoom(data, name, level);
    } catch (err) {
      setStatus(err.message, true);
    }
  }

  async function joinRoom() {
    const name = cleanName(el.name.value);
    const code = String(el.code.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!name) {
      setStatus('Введи имя — оно будет видно сопернику.', true);
      el.name.focus();
      return;
    }
    if (code.length < 4) {
      setStatus('Введи код комнаты (например, ABC234).', true);
      el.code.focus();
      return;
    }
    setStatus('Подключаемся...');
    try {
      const data = await api('/api/duel/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, code })
      });
      saveName(name);
      enterRoom(data, name, data.level || 1);
    } catch (err) {
      setStatus(err.message === 'room not found' ? 'Комната не найдена. Проверь код.' : err.message, true);
    }
  }

  function enterRoom(data, name, level) {
    stopTimers();
    session = {
      code: data.code,
      seat: data.seat,
      name,
      level,
      you: Number(data.you) === 1 ? 1 : 0,
      serverScore: 0
    };
    stateCache = null;
    finished = false;
    setStatus('');
    el.lobby.classList.add('is-hidden');
    el.room.classList.remove('is-hidden');
    el.result.classList.add('is-hidden');
    el.roomCode.textContent = data.code;
    el.youName.textContent = name;
    el.rivalName.textContent = '—';
    el.youScore.textContent = '0';
    el.rivalScore.textContent = '0';
    el.youLines.textContent = '0';
    el.rivalLines.textContent = '0';
    el.youLevel.textContent = String(level);
    el.rivalLevel.textContent = String(level);
    el.timer.textContent = '2:00';
    el.phase.textContent = 'Ожидание соперника...';
    drawRival('', '');
    reloadGame();
    loadTop();
    poll();
    pollTimer = setInterval(poll, 100);
    updateTimer = setInterval(() => sendUpdate(false), 500);
  }

  function leaveRoom() {
    if (session && gameStarted) postToGame({ type: 'stop' });
    stopTimers();
    session = null;
    stateCache = null;
    finished = false;
    el.room.classList.add('is-hidden');
    el.lobby.classList.remove('is-hidden');
    el.result.classList.add('is-hidden');
    setStatus('');
    reloadGame();
  }

  function ownIndex() { return session ? session.you : 0; }
  function rivalIndex() { return 1 - ownIndex(); }

  function sendUpdate(force) {
    if (!session || !lastSnapshot || finished) return;
    const now = Date.now();
    if (!force && now - lastUpdateAt < 450) return;
    lastUpdateAt = now;
    api('/api/duel/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: session.code,
        seat: session.seat,
        score: lastSnapshot.score || 0,
        lines: lastSnapshot.lines || 0,
        level: lastSnapshot.level || 1,
        board: lastSnapshot.board || '',
        active: lastSnapshot.active || ''
      })
    }).catch(() => {});
  }

  function showResult(state) {
    if (finished) return;
    const you = state.players[ownIndex()] || { score: 0 };
    const rival = state.players[rivalIndex()] || { score: 0 };
    const won = state.winner === null ? null : state.winner === ownIndex();
    // Финальный снимок должен уйти до остановки опросов.
    sendUpdate(true);
    finished = true;
    stopTimers();
    if (gameStarted) {
      postToGame({ type: 'stop', won, score: you.score, opponentScore: rival.score });
    }

    el.resultEyebrow.textContent = 'DUEL END';
    el.resultTitle.textContent = won === true ? 'ПОБЕДА!' : won === false ? 'ПОРАЖЕНИЕ' : 'НИЧЬЯ';
    el.resultText.textContent = `Ты: ${fmtNumber(you.score)} · Соперник: ${fmtNumber(rival.score)}`;
    el.result.classList.remove('is-hidden');
    el.phase.textContent = 'Раунд завершён';
    el.timer.textContent = '0:00';
    loadTop();
  }

  function applyState(state) {
    if (!session || finished) return;
    stateCache = state;
    const you = state.players[ownIndex()] || { score: 0, lines: 0, level: 1, board: '' };
    const rival = state.players[rivalIndex()];
    session.serverScore = you.score || 0;

    if (state.status === 'finished') {
      showResult(state);
      return;
    }

    if (rival) {
      el.rivalName.textContent = rival.name || 'Соперник';
      el.rivalScore.textContent = fmtNumber(rival.score);
      el.rivalLines.textContent = fmtNumber(rival.lines);
      el.rivalLevel.textContent = fmtNumber(rival.level);
      drawRival(rival.board, rival.active);
    } else {
      el.rivalName.textContent = 'Ожидаем игрока';
      drawRival('', '');
    }

    el.youScore.textContent = fmtNumber(Math.max(you.score || 0, lastSnapshot ? lastSnapshot.score || 0 : 0));

    if (state.status === 'waiting') {
      el.phase.textContent = 'Ждём соперника — отправь ему код или ссылку';
      el.timer.textContent = '2:00';
    } else if (state.status === 'countdown') {
      const sec = Math.max(0, Math.ceil((state.startsAt - state.now) / 1000));
      el.phase.textContent = `Старт через ${sec} с`;
      el.timer.textContent = '2:00';
    } else if (state.status === 'playing') {
      el.phase.textContent = 'Дуэль идёт!';
      el.timer.textContent = fmtClock(state.endsAt - state.now);
      maybeStartGame(state);
    }
  }

  async function poll() {
    if (!session || finished) return;
    try {
      const state = await api(`/api/duel/state?code=${encodeURIComponent(session.code)}&seat=${encodeURIComponent(session.seat)}`);
      applyState(state);
    } catch (err) {
      setStatus(`Потеряна связь: ${err.message}`, true);
    }
  }

  async function loadTop() {
    try {
      const data = await api('/api/duels/top?range=all');
      el.top.replaceChildren();
      if (!data.top || !data.top.length) {
        const li = document.createElement('li');
        li.className = 'leaderboard__empty';
        li.textContent = 'Дуэли ещё не сыграны';
        el.top.appendChild(li);
        return;
      }
      data.top.forEach((entry, i) => {
        const li = document.createElement('li');
        li.className = 'duel-rating__item';
        const rank = document.createElement('span');
        rank.className = 'leaderboard__rank';
        rank.textContent = `${i + 1}.`;
        const name = document.createElement('span');
        name.className = 'duel-rating__name';
        name.textContent = entry.name;
        const wins = document.createElement('span');
        wins.className = 'duel-rating__wins';
        wins.textContent = `${entry.wins}П / ${entry.games}И`;
        li.append(rank, name, wins);
        el.top.appendChild(li);
      });
    } catch (_) {
      el.top.innerHTML = '<li class="leaderboard__empty">Не удалось загрузить топ дуэлей</li>';
    }
  }

  // ---------- Кнопки ----------

  el.create.addEventListener('click', createRoom);
  el.join.addEventListener('click', joinRoom);

  el.code.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); joinRoom(); }
  });
  el.name.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !el.lobby.classList.contains('is-hidden')) { e.preventDefault(); createRoom(); }
  });

  el.copyCode.addEventListener('click', () => {
    if (session) copyText(session.code, el.copyCode);
  });
  el.copyLink.addEventListener('click', () => {
    if (session) {
      const link = `${window.location.origin}/duel.html?join=${encodeURIComponent(session.code)}`;
      copyText(link, el.copyLink);
    }
  });
  el.leave.addEventListener('click', leaveRoom);
  el.back.addEventListener('click', leaveRoom);
  el.rematch.addEventListener('click', () => {
    if (!session) return leaveRoom();
    const name = cleanName(el.name.value) || session.name;
    el.name.value = name;
    el.code.value = '';
    createRoom();
  });

  loadTop();
})();
