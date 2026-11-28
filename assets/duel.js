(() => {
  'use strict';

  // Страница дуэли. Игровой движок живёт в скрытом iframe, а оба поля рисуются
  // здесь на canvas. Состояние комнаты приходит через SSE (с опросом на запас).
  const STORAGE_KEY = 'neon-tetris-v1';
  const COLS = 10;
  const ROWS = 20;
  // Такой же размер ячейки, как в обычной игре: блоки рисуются идентично.
  const CELL = 30;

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
  const KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp',
    'KeyX', 'KeyZ', 'Space', 'KeyC', 'ShiftLeft', 'ShiftRight']);

  const $ = (id) => document.getElementById(id);
  const el = {
    lobby: $('lobby'), room: $('room'), result: $('result'),
    name: $('duel-name'), code: $('duel-code'),
    create: $('duel-create'), join: $('duel-join'), status: $('duel-status'),
    roomCode: $('room-code'), copyLink: $('copy-link'), leave: $('leave-room'),
    timer: $('duel-timer'), phase: $('duel-phase'), frame: $('game-frame'),
    youBoard: $('you-board'), rivalBoard: $('rival-board'),
    youPopup: $('you-popup'), rivalPopup: $('rival-popup'),
    youCover: $('you-cover'), rivalCover: $('rival-cover'),
    youName: $('you-name'), youScore: $('you-score'), youLines: $('you-lines'), youLevel: $('you-level'),
    rivalName: $('rival-name'), rivalScore: $('rival-score'), rivalLines: $('rival-lines'), rivalLevel: $('rival-level'),
    controls: $('d-controls'),
    resultTitle: $('result-title'), resultText: $('result-text'),
    rematch: $('rematch'), back: $('back-to-lobby'), top: $('duel-top')
  };

  const youCtx = el.youBoard.getContext('2d');
  const rivalCtx = el.rivalBoard.getContext('2d');

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const p = raw ? JSON.parse(raw) : {};
      return typeof p.playerName === 'string' ? cleanName(p.playerName) : '';
    } catch (_) {
      return '';
    }
  }

  function cleanName(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16);
  }

  const savedName = loadSettings();
  el.name.value = savedName;

  const invite = new URLSearchParams(window.location.search).get('join');
  if (invite) {
    el.code.value = invite.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);
    el.join.querySelector('span')?.remove();
    el.join.textContent = 'ВОЙТИ В КОМНАТУ';
    setStatus('Код из приглашения уже вставлен — введи имя и нажми «ВОЙТИ В КОМНАТУ».');
  }

  let session = null;       // { code, seat, name, level, you }
  let stateCache = null;
  let stream = null;
  let streamOpen = false;
  let pollTimer = null;
  let updateTimer = null;
  let gameReady = false;
  let gameStarted = false;
  let lastSnapshot = null;
  let lastUpdateAt = 0;
  let finished = false;
  let youToppedOut = false;

  // ---------- Утилиты ----------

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
    setTimeout(() => { btn.textContent = old; }, 1600);
  }

  function stopTimers() {
    if (pollTimer) clearInterval(pollTimer);
    if (updateTimer) clearInterval(updateTimer);
    pollTimer = null;
    updateTimer = null;
    if (stream) {
      try { stream.close(); } catch (_) {}
      stream = null;
    }
    streamOpen = false;
  }

  // ---------- Отрисовка полей ----------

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

  // Отрисовка повторяет игру: те же блоки, свечение, призрак, каскады,
  // вспышку очистки, частицы и лёгкий shake. Отсюда и одинаковая стилистика.
  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    if (c.roundRect) {
      c.roundRect(x, y, w, h, r);
    } else {
      c.moveTo(x + r, y);
      c.arcTo(x + w, y, x + w, y + h, r);
      c.arcTo(x + w, y + h, x, y + h, r);
      c.arcTo(x, y + h, x, y, r);
      c.arcTo(x, y, x + w, y, r);
      c.closePath();
    }
  }

  function drawBlock(c, px, py, size, color, alpha = 1, ghost = false) {
    c.save();
    c.globalAlpha = alpha;
    if (ghost) {
      c.strokeStyle = color;
      c.lineWidth = 2;
      c.shadowColor = color;
      c.shadowBlur = 10;
      roundRect(c, px + 3, py + 3, size - 6, size - 6, 4);
      c.stroke();
      c.restore();
      return;
    }
    c.shadowColor = color;
    c.shadowBlur = 13;
    c.fillStyle = color;
    roundRect(c, px + 1, py + 1, size - 2, size - 2, 4);
    c.fill();
    c.shadowBlur = 0;
    const grad = c.createLinearGradient(px, py, px, py + size);
    grad.addColorStop(0, 'rgba(255,255,255,0.55)');
    grad.addColorStop(0.4, 'rgba(255,255,255,0.06)');
    grad.addColorStop(1, 'rgba(0,0,0,0.32)');
    c.fillStyle = grad;
    roundRect(c, px + 1, py + 1, size - 2, size - 2, 4);
    c.fill();
    c.strokeStyle = 'rgba(255,255,255,0.65)';
    c.lineWidth = 1;
    roundRect(c, px + 1.5, py + 1.5, size - 3, size - 3, 4);
    c.stroke();
    c.restore();
  }

  function drawPiece(ctx, matrix, type, px, py, alpha = 1, ghost = false) {
    for (let r = 0; r < matrix.length; r++) {
      if (py + r < 0) continue; // аркада не рисует ряд выше поля
      for (let c = 0; c < matrix[r].length; c++) {
        if (matrix[r][c]) drawBlock(ctx, (px + c) * CELL, (py + r) * CELL, CELL, COLORS[type], alpha, ghost);
      }
    }
  }

  function drawBoard(ctx, boardText, activeText, fx = {}) {
    const w = COLS * CELL;
    const h = ROWS * CELL;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    if (fx.shake > 0) {
      const mag = 5 * (fx.shake / 0.3);
      ctx.translate((Math.random() * 2 - 1) * mag, (Math.random() * 2 - 1) * mag);
    }
    ctx.fillStyle = '#06050f';
    ctx.fillRect(-8, -8, w + 16, h + 16);
    const haze = ctx.createRadialGradient(w / 2, h, 10, w / 2, h, h * 0.85);
    haze.addColorStop(0, 'rgba(157,75,255,0.14)');
    haze.addColorStop(1, 'rgba(157,75,255,0)');
    ctx.fillStyle = haze;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(120,100,255,0.09)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 1; c < COLS; c++) { ctx.moveTo(c * CELL + 0.5, 0); ctx.lineTo(c * CELL + 0.5, h); }
    for (let r = 1; r < ROWS; r++) { ctx.moveTo(0, r * CELL + 0.5); ctx.lineTo(w, r * CELL + 0.5); }
    ctx.stroke();

    const cells = typeof boardText === 'string' ? boardText : '';
    const falling = fx.fall && Array.isArray(fx.fall.moves)
      ? new Map(fx.fall.moves.map(m => [`${m[1]},${m[2]}`, m])) : null;
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const type = cells[r * COLS + c];
        if (!type || type === '.') continue;
        // Как в аркаде: блоки, участвующие в каскаде, рисуем один раз — в движении.
        if (falling && falling.has(`${r},${c}`)) continue;
        drawBlock(ctx, c * CELL, r * CELL, CELL, COLORS[type]);
      }
    }

    // Каскад: блоки плавно проседают вниз, как в обычной игре.
    if (fx.fall && Array.isArray(fx.fall.moves)) {
      const t = Math.min(1, fx.fall.t || 0);
      const eased = 1 - Math.pow(1 - t, 3);
      ctx.save();
      ctx.globalAlpha = 0.16 * (1 - t);
      for (const m of fx.fall.moves) {
        const top = Math.min(m[0], m[1]) * CELL + CELL * 0.2;
        const len = Math.abs(m[1] - m[0]) * CELL + CELL * 0.6;
        ctx.fillStyle = COLORS[m[3]];
        ctx.fillRect(m[2] * CELL + CELL * 0.28, top, CELL * 0.44, len);
      }
      ctx.restore();
      for (const m of fx.fall.moves) {
        const y = (m[0] + (m[1] - m[0]) * eased) * CELL;
        drawBlock(ctx, m[2] * CELL, y, CELL, COLORS[m[3]]);
      }
    }

    if (fx.danger) {
      const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 170);
      ctx.fillStyle = `rgba(255,46,99,${0.05 + 0.07 * pulse})`;
      ctx.fillRect(0, 0, w, 4 * CELL);
      ctx.strokeStyle = `rgba(255,46,99,${0.3 + 0.35 * pulse})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, 4 * CELL + 0.5);
      ctx.lineTo(w, 4 * CELL + 0.5);
      ctx.stroke();
    }

    if (fx.clear && Array.isArray(fx.clear.rows)) {
      const alpha = 0.15 + 0.35 * Math.abs(Math.sin((fx.clear.t || 0) * 18));
      ctx.fillStyle = `rgba(255,255,255,${alpha})`;
      for (const r of fx.clear.rows) ctx.fillRect(0, r * CELL, w, CELL);
    }

    // Отрицательные x/y допустимы: у левого края фигура обрезается canvas,
    // а не пропадает целиком.
    const m = typeof activeText === 'string'
      ? /^([IJLOSTZ]):(-?\d{1,3}):(-?\d{1,3}):([0-3])$/.exec(activeText) : null;
    if (m && !(fx.clear && fx.clear.rows)) {
      const matrix = rotateMatrix(SHAPES[m[1]], Number(m[4]));
      const px = Number(m[2]);
      const py = Number(m[3]);
      if (Number.isFinite(fx.ghostY)) drawPiece(ctx, matrix, m[1], px, fx.ghostY, 0.42, true);
      drawPiece(ctx, matrix, m[1], px, py, Number.isFinite(fx.blink) ? fx.blink : 1);
    }

    if (Array.isArray(fx.particles)) {
      for (const p of fx.particles) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, (p[3] || 0) / 0.85));
        ctx.shadowColor = p[2];
        ctx.shadowBlur = 8;
        ctx.fillStyle = p[2];
        ctx.fillRect(p[0] * CELL - 3, p[1] * CELL - 3, 6, 6);
        ctx.restore();
      }
    }
    ctx.restore();
  }

  function setCover(node, text) {
    node.textContent = text || '';
    node.classList.toggle('is-hidden', !text);
  }

  // Попапы бонусов берём прямо из игры — те же тексты и та же анимация CSS.
  function createPopupApplier(node) {
    let key = '';
    return (popup) => {
      if (!popup) {
        if (key) {
          key = '';
          node.classList.remove('is-visible');
        }
        return;
      }
      const next = `${popup.variant}|${popup.title}|${popup.score}|${popup.bonus}`;
      if (next === key) return;
      key = next;
      node.className = `combo-popup${popup.variant ? ` ${popup.variant}` : ''}`;
      node.replaceChildren();
      const title = document.createElement('div');
      title.className = 'combo-popup__title';
      title.textContent = popup.title;
      const score = document.createElement('div');
      score.className = 'combo-popup__score';
      score.textContent = popup.score;
      node.append(title, score);
      if (popup.bonus) {
        const bonus = document.createElement('div');
        bonus.className = 'combo-popup__bonus';
        bonus.textContent = popup.bonus;
        node.appendChild(bonus);
      }
      void node.offsetWidth;
      node.classList.add('is-visible');
    };
  }

  const applyYouPopup = createPopupApplier(el.youPopup);
  const applyRivalPopup = createPopupApplier(el.rivalPopup);

  // ---------- Обмен с игровым iframe ----------

  function postToGame(data) {
    try {
      el.frame.contentWindow.postMessage({ source: 'neon-duel', ...data }, window.location.origin);
    } catch (_) {}
  }

  function sendKey(code, down, repeat = false) {
    postToGame({ type: 'key', code, key: code, down, repeat });
  }

  let readyTimer = null;

  // Игровой iframe иногда успевает прислать 'ready' до того, как страница
  // дуэли повесит слушатель. Повторный ping гарантирует старт движка.
  function startReadyPing() {
    if (readyTimer) clearInterval(readyTimer);
    postToGame({ type: 'ping' });
    if (stateCache) maybeStartGame(stateCache);
    readyTimer = setInterval(() => {
      if (gameStarted) {
        clearInterval(readyTimer);
        readyTimer = null;
        return;
      }
      postToGame({ type: 'ping' });
      if (stateCache) maybeStartGame(stateCache);
    }, 250);
  }

  function reloadGame() {
    gameReady = false;
    gameStarted = false;
    startSentAt = 0;
    lastSnapshot = null;
    youToppedOut = false;
    applyYouPopup(null);
    applyRivalPopup(null);
    el.frame.src = `index.html?duel=1&r=${Date.now()}`;
    startReadyPing();
  }

  let startSentAt = 0;

  function maybeStartGame(state) {
    if (!session || gameStarted || state.status !== 'playing') return;
    // Не ждём 'ready': iframe мог прислать его до навешивания слушателя.
    // Повторяем 'start', пока движок не подтвердит запуск сообщением 'started'.
    const now = Date.now();
    if (now - startSentAt < 300) return;
    startSentAt = now;
    setCover(el.youCover, '');
    postToGame({ type: 'start', seed: state.seed, level: state.level, name: session.name });
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== window.location.origin) return;
    const data = e.data;
    if (!data || data.source !== 'neon-duel-game') return;

    if (data.type === 'ready') {
      gameReady = true;
      if (stateCache) maybeStartGame(stateCache);
    } else if (data.type === 'started') {
      gameStarted = true;
      setCover(el.youCover, '');
    } else if (data.type === 'snapshot') {
      lastSnapshot = data;
      drawBoard(youCtx, data.board, data.active, data.fx);
      applyYouPopup(data.fx && data.fx.popup);
      el.youScore.textContent = fmtNumber(data.score || 0);
      el.youLines.textContent = fmtNumber(data.lines || 0);
      el.youLevel.textContent = fmtNumber(data.level || 1);
      sendUpdate();
    } else if (data.type === 'topout') {
      youToppedOut = true;
      setCover(el.youCover, 'ПОЛЕ ЗАПОЛНЕНО');
      sendUpdate(true);
    } else if (data.type === 'stopped') {
      sendUpdate(true);
    }
  });

  el.frame.addEventListener('load', () => postToGame({ type: 'ping' }));
  startReadyPing();

  // Клавиши с клавиатуры и экранных кнопок идут в скрытый iframe.
  document.addEventListener('keydown', (e) => {
    if (!session || !gameStarted || finished || !KEYS.has(e.code)) return;
    e.preventDefault();
    sendKey(e.code, true, e.repeat);
  });
  document.addEventListener('keyup', (e) => {
    if (!session || !gameStarted || !KEYS.has(e.code)) return;
    e.preventDefault();
    sendKey(e.code, false);
  });

  el.controls.querySelectorAll('button').forEach((btn) => {
    const code = btn.dataset.code;
    const press = (down) => (e) => {
      if (e.cancelable) e.preventDefault();
      if (gameStarted && !finished) sendKey(code, down);
      btn.classList.toggle('is-pressed', down);
    };
    btn.addEventListener('pointerdown', press(true));
    btn.addEventListener('pointerup', press(false));
    btn.addEventListener('pointercancel', press(false));
    btn.addEventListener('pointerleave', (e) => {
      if (btn.classList.contains('is-pressed')) press(false)(e);
    });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });

  // ---------- Комната ----------

  async function createRoom() {
    const name = cleanName(el.name.value) || 'Игрок';
    el.name.value = name;
    setStatus('Создаём комнату...');
    try {
      const data = await api('/api/duel/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, level: 1 })
      });
      saveName(name);
      enterRoom(data, name);
    } catch (err) {
      setStatus(err.message, true);
    }
  }

  async function joinRoom() {
    const name = cleanName(el.name.value) || 'Игрок';
    el.name.value = name;
    const code = String(el.code.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 4) {
      setStatus('Введи код комнаты — например, ABC234.', true);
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
      enterRoom(data, name);
    } catch (err) {
      const msg = err.message === 'room not found' ? 'Комната не найдена — проверь код.'
        : err.message === 'room is busy' ? 'В комнате уже двое игроков.'
        : err.message;
      setStatus(msg, true);
    }
  }

  function enterRoom(data, name) {
    stopTimers();
    session = {
      code: data.code,
      seat: data.seat,
      name,
      level: Number(data.level) || 1,
      you: Number(data.you) === 1 ? 1 : 0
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
    el.youLevel.textContent = String(session.level);
    el.rivalLevel.textContent = String(session.level);
    el.timer.textContent = '2:00';
    el.phase.textContent = 'Ждём соперника';
    setCover(el.youCover, 'ОЖИДАНИЕ СТАРТА');
    setCover(el.rivalCover, 'ОЖИДАНИЕ СОПЕРНИКА');
    drawBoard(youCtx, '', '');
    drawBoard(rivalCtx, '', '');
    reloadGame();
    loadTop();
    startUpdates();
    openStream();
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

  function startUpdates() {
    updateTimer = setInterval(() => sendUpdate(false), 100);
  }

  function sendUpdate(force) {
    if (!session || !lastSnapshot || finished) return;
    const now = Date.now();
    if (!force && now - lastUpdateAt < 95) return;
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
        active: youToppedOut ? '' : (lastSnapshot.active || ''),
        fx: youToppedOut ? null : (lastSnapshot.fx || null)
      })
    }).catch(() => {});
  }

  function openStream() {
    if (!session || typeof EventSource === 'undefined') {
      pollTimer = setInterval(poll, 1000);
      return;
    }
    try {
      stream = new EventSource(`/api/duel/stream?code=${encodeURIComponent(session.code)}&seat=${encodeURIComponent(session.seat)}`);
      stream.onopen = () => {
        streamOpen = true;
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      };
      stream.onmessage = (e) => {
        try { applyState(JSON.parse(e.data)); } catch (_) {}
      };
      stream.onerror = () => {
        streamOpen = false;
        if (!pollTimer) pollTimer = setInterval(poll, 1000);
      };
    } catch (_) {
      pollTimer = setInterval(poll, 1000);
    }
  }

  async function poll() {
    if (!session || finished || streamOpen) return;
    try {
      const state = await api(`/api/duel/state?code=${encodeURIComponent(session.code)}&seat=${encodeURIComponent(session.seat)}`);
      applyState(state);
    } catch (_) {}
  }

  function showResult(state) {
    if (finished) return;
    const you = state.players[ownIndex()] || { score: 0 };
    const rival = state.players[rivalIndex()] || { score: 0 };
    const won = state.winner === null ? null : state.winner === ownIndex();
    sendUpdate(true);
    finished = true;
    stopTimers();
    if (gameStarted) postToGame({ type: 'stop', won, score: you.score, opponentScore: rival.score });

    el.resultTitle.textContent = won === true ? 'ПОБЕДА!' : won === false ? 'ПОРАЖЕНИЕ' : 'НИЧЬЯ';
    el.resultTitle.classList.toggle('is-win', won === true);
    el.resultText.textContent = `Ты: ${fmtNumber(you.score)} · Соперник: ${fmtNumber(rival.score)}`;
    el.result.classList.remove('is-hidden');
    el.phase.textContent = 'Раунд завершён';
    el.timer.textContent = '0:00';
    setCover(el.youCover, 'РАУНД ЗАВЕРШЁН');
    setCover(el.rivalCover, 'РАУНД ЗАВЕРШЁН');
    loadTop();
  }

  function applyState(state) {
    if (!session || finished) return;
    stateCache = state;
    const you = state.players[ownIndex()] || { score: 0, lines: 0, level: 1, board: '' };
    const rival = state.players[rivalIndex()];

    if (state.status === 'finished') {
      showResult(state);
      return;
    }

    if (rival) {
      el.rivalName.textContent = rival.name || 'Соперник';
      el.rivalScore.textContent = fmtNumber(rival.score);
      el.rivalLines.textContent = fmtNumber(rival.lines);
      el.rivalLevel.textContent = fmtNumber(rival.level);
      drawBoard(rivalCtx, rival.board, rival.active, rival.fx);
      applyRivalPopup(rival.fx && rival.fx.popup);
      setCover(el.rivalCover, rival.board ? '' : 'ПОДКЛЮЧЕНИЕ...');
    } else {
      el.rivalName.textContent = '—';
      drawBoard(rivalCtx, '', '');
      setCover(el.rivalCover, 'ОЖИДАНИЕ СОПЕРНИКА');
    }

    el.youScore.textContent = fmtNumber(Math.max(you.score || 0, lastSnapshot ? lastSnapshot.score || 0 : 0));

    if (state.status === 'waiting') {
      el.phase.textContent = 'Ждём соперника — отправь ему код или ссылку';
      el.timer.textContent = fmtClock(DUEL_MS_FALLBACK);
    } else if (state.status === 'countdown') {
      const sec = Math.max(0, Math.ceil((state.startsAt - state.now) / 1000));
      el.phase.textContent = `Старт через ${sec}`;
      el.timer.textContent = '2:00';
    } else if (state.status === 'playing') {
      el.phase.textContent = 'Дуэль идёт!';
      el.timer.textContent = fmtClock(state.endsAt - state.now);
      maybeStartGame(state);
    }
  }

  const DUEL_MS_FALLBACK = 120000;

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
        li.className = 'd-top__item';
        const rank = document.createElement('span');
        rank.className = 'leaderboard__rank';
        rank.textContent = `${i + 1}.`;
        const name = document.createElement('span');
        name.className = 'd-top__name';
        name.textContent = entry.name;
        const rate = document.createElement('span');
        rate.className = 'd-top__rate';
        const winrate = Number(entry.winrate) || 0;
        rate.textContent = `${winrate}%`;
        const detail = `Победы: ${entry.wins || 0} · Игры: ${entry.games || 0}`;
        li.dataset.tip = detail;
        li.tabIndex = 0;
        li.setAttribute('aria-label', `${entry.name}. Винрейт ${winrate}%. ${detail}`);
        li.append(rank, name, rate);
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
    if (e.key === 'Enter' && !el.lobby.classList.contains('is-hidden')) {
      e.preventDefault();
      if (invite) joinRoom(); else createRoom();
    }
  });
  el.copyLink.addEventListener('click', () => {
    if (session) copyText(`${window.location.origin}/duel.html?join=${encodeURIComponent(session.code)}`, el.copyLink);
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
