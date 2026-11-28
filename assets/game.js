(() => {
  'use strict';

  // Режим встроенного просмотра: страница профиля грузит игру в iframe
  // и запускает реплей через postMessage, минуя меню и имя игрока.
  const urlParams = new URLSearchParams(window.location.search);
  const embedMode = urlParams.get('embed') === '1';
  // Дуэль грузит ту же игру в iframe: своё поле управляется обычно, а снимки
  // уходят на страницу /duel.html, где рисуются оба поля и общий таймер.
  const duelMode = urlParams.get('duel') === '1';
  if (embedMode) document.body.classList.add('is-embed');
  if (duelMode) document.body.classList.add('is-duel');

  // На телефоне/планшете Basic Input — сенсорный, поэтому подсказки про
  // Enter/P бесполезны. На ноутбуке с тачскрином основной указатель мышь.
  const touchMode = typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  const hint = (desktop, touch) => touchMode ? touch : desktop;

  // ---------- Константы ----------
  const COLS = 10;
  const ROWS = 20;
  const CELL = 30;
  const LOCK_DELAY = 0.45;
  const MAX_LOCK_RESETS = 15;
  // Полное время у земли для одной фигуры — не сбрасывается поворотами/киками.
  const MAX_GROUND_LOCK_TIME = 1.5;
  // Свой автоповтор движения: сначала пауза DAS, затем частота ARR (мс).
  const DAS = 150;
  const ARR = 40;
  // Мягкое падение: чуть быстрее гравитации (~в 1,7 раза), но не резче 50 мс.
  const SOFT_DROP_FACTOR = 0.6;
  const SOFT_DROP_MIN = 50;
  // Реплеи пишутся с фиксированным шагом симуляции: тайминги не зависят от fps.
  const SIM_STEP = 1 / 60;
  const MAX_REPLAY_EVENTS = 3000;
  const REPLAY_PREFIX = 'NT1';
  const TYPES = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'];

  const COLORS = {
    I: '#00f0ff',
    J: '#3b6bff',
    L: '#ff9f1c',
    O: '#ffe600',
    S: '#39ff14',
    T: '#c04bff',
    Z: '#ff2e63'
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

  // Стены SRS. В таблицах Y направлен вверх, в игре — вниз, поэтому знак меняем.
  const KICKS = {
    '0>1': [[0,0],[-1,0],[-1,1],[0,-2],[-1,-2]],
    '1>0': [[0,0],[1,0],[1,-1],[0,2],[1,2]],
    '1>2': [[0,0],[1,0],[1,-1],[0,2],[1,2]],
    '2>1': [[0,0],[-1,0],[-1,1],[0,-2],[-1,-2]],
    '2>3': [[0,0],[1,0],[1,1],[0,-2],[1,-2]],
    '3>2': [[0,0],[-1,0],[-1,-1],[0,2],[-1,2]],
    '3>0': [[0,0],[-1,0],[-1,-1],[0,2],[-1,2]],
    '0>3': [[0,0],[1,0],[1,1],[0,-2],[1,-2]]
  };

  const KICKS_I = {
    '0>1': [[0,0],[-2,0],[1,0],[-2,-1],[1,2]],
    '1>0': [[0,0],[2,0],[-1,0],[2,1],[-1,-2]],
    '1>2': [[0,0],[-1,0],[2,0],[-1,2],[2,-1]],
    '2>1': [[0,0],[1,0],[-2,0],[1,-2],[-2,1]],
    '2>3': [[0,0],[2,0],[-1,0],[2,1],[-1,-2]],
    '3>2': [[0,0],[-2,0],[1,0],[-2,-1],[1,2]],
    '3>0': [[0,0],[1,0],[-2,0],[1,-2],[-2,1]],
    '0>3': [[0,0],[-1,0],[2,0],[-1,2],[2,-1]]
  };

  // ---------- Настройки и рекорд ----------
  const STORAGE_KEY = 'neon-tetris-v1';
  const DEFAULT_SETTINGS = {
    bestScore: 0, bestLines: 0, bestLevel: 1,
    music: 55, sfx: 75, soundOn: true, startLevel: 1, ghost: true, playerName: '',
    profiles: {}, lastReplayCode: '', replays: []
  };

  const clampInt = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };

  function cleanProfiles(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key !== 'string' || !key || key.length > 16 || !value || typeof value !== 'object') continue;
      const last = typeof value.lastPlayed === 'string' && Number.isFinite(Date.parse(value.lastPlayed))
        ? value.lastPlayed : '';
      out[key] = {
        games: clampInt(value.games, 0, Number.MAX_SAFE_INTEGER, 0),
        lines: clampInt(value.lines, 0, Number.MAX_SAFE_INTEGER, 0),
        bestCombo: clampInt(value.bestCombo, 0, Number.MAX_SAFE_INTEGER, 0),
        bestScore: clampInt(value.bestScore, 0, Number.MAX_SAFE_INTEGER, 0),
        lastPlayed: last
      };
    }
    return out;
  }

  function cleanReplays(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 5).map(item => ({
      code: typeof item && typeof item.code === 'string' && item.code.length <= 32768 ? item.code : '',
      score: clampInt(item && item.score, 0, Number.MAX_SAFE_INTEGER, 0),
      lines: clampInt(item && item.lines, 0, Number.MAX_SAFE_INTEGER, 0),
      date: item && typeof item.date === 'string' && Number.isFinite(Date.parse(item.date)) ? item.date : ''
    })).filter(item => item.code);
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const p = JSON.parse(raw);
      return {
        bestScore: clampInt(p.bestScore, 0, Number.MAX_SAFE_INTEGER, 0),
        bestLines: clampInt(p.bestLines, 0, Number.MAX_SAFE_INTEGER, 0),
        bestLevel: clampInt(p.bestLevel, 1, 99, 1),
        music: clampInt(p.music, 0, 100, 55),
        sfx: clampInt(p.sfx, 0, 100, 75),
        soundOn: p.soundOn !== false,
        startLevel: clampInt(p.startLevel, 1, 10, 1),
        ghost: p.ghost !== false,
        playerName: typeof p.playerName === 'string' ? p.playerName.slice(0, 16) : '',
        profiles: cleanProfiles(p.profiles),
        lastReplayCode: typeof p.lastReplayCode === 'string' && p.lastReplayCode.length <= 32768 ? p.lastReplayCode : '',
        replays: cleanReplays(p.replays)
      };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  const settings = loadSettings();

  function saveSettings() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (_) {}
  }

  // ---------- DOM ----------
  const boardCanvas = document.getElementById('board');
  const holdCanvas = document.getElementById('hold');
  const nextCanvas = document.getElementById('next');
  const ctx = boardCanvas.getContext('2d');
  const holdCtx = holdCanvas.getContext('2d');
  const nextCtx = nextCanvas.getContext('2d');
  const overlay = document.getElementById('overlay');
  const overlayEyebrow = document.getElementById('overlay-eyebrow');
  const overlayTitle = document.getElementById('overlay-title');
  const overlayText = document.getElementById('overlay-text');
  const overlayHint = document.getElementById('overlay-hint');
  const startBtn = document.getElementById('start-btn');
  const pauseBtn = document.getElementById('pause-btn');
  const soundBtn = document.getElementById('sound');
  const soundIcon = document.getElementById('sound-icon');
  const musicVolumeInput = document.getElementById('music-volume');
  const sfxVolumeInput = document.getElementById('sfx-volume');
  const musicVolumeValue = document.getElementById('music-volume-value');
  const sfxVolumeValue = document.getElementById('sfx-volume-value');
  const startLevelBtn = document.getElementById('start-level');
  const startLevelValue = document.getElementById('start-level-value');
  const startLevelMenu = document.getElementById('start-level-menu');
  const startLevelWrap = document.getElementById('start-level-wrap');
  const startLevelOptions = [...startLevelMenu.querySelectorAll('.select__option')];
  const ghostToggle = document.getElementById('ghost-toggle');
  const comboPopup = document.getElementById('combo-popup');
  const catCanvas = document.getElementById('cat');
  const catCtx = catCanvas.getContext('2d');
  const nameGate = document.getElementById('name-gate');
  const nameForm = document.getElementById('name-form');
  const nameInput = document.getElementById('player-name');
  const changeNameBtn = document.getElementById('change-name');
  const playerLabel = document.getElementById('player-label');
  // Профиль, топ и ввод реплея живут на отдельной странице — эти узлы
  // могут отсутствовать, поэтому все обращения к ним ниже guarded.
  const leaderboardEl = document.getElementById('leaderboard');
  const leaderboardRangeEl = document.getElementById('leaderboard-range');
  const rangeTabs = leaderboardRangeEl ? [...leaderboardRangeEl.querySelectorAll('.range-tab')] : [];
  const profileGamesEl = document.getElementById('profile-games');
  const profileLinesEl = document.getElementById('profile-lines');
  const profileComboEl = document.getElementById('profile-combo');
  const profileLastEl = document.getElementById('profile-last');
  const replayCodeInput = document.getElementById('replay-code');
  const replayWatchBtn = document.getElementById('replay-watch');
  const replayCopyBtn = document.getElementById('replay-copy');
  const replayStatusEl = document.getElementById('replay-status');
  const replayBadge = document.getElementById('replay-badge');
  if (replayBadge) replayBadge.textContent = hint(
    'РЕПЛЕЙ · ESC — ВЫХОД',
    'РЕПЛЕЙ · ТАП — ВЫХОД'
  );
  // В дуэли имя и seed задаёт страница комнаты, а не сервер реплеев.
  const duel = { active: false, name: '', snapshotAcc: 0 };

  const ui = {
    best: document.getElementById('best-score'),
    score: document.getElementById('score'),
    level: document.getElementById('level'),
    lines: document.getElementById('lines'),
    combo: document.getElementById('combo')
  };

  function syncSoundButton() {
    soundBtn.classList.toggle('is-muted', !soundOn);
    soundBtn.setAttribute('aria-label', soundOn ? 'Выключить звук' : 'Включить звук');
    soundBtn.title = soundOn ? 'Звук включён' : 'Звук выключен';
    soundIcon.textContent = soundOn ? '♪' : '✕';
  }

  function syncPauseButton() {
    const paused = state === 'paused';
    pauseBtn.textContent = paused ? '▶' : 'II';
    pauseBtn.setAttribute('aria-label', paused ? 'Продолжить игру' : 'Пауза');
    pauseBtn.title = paused ? 'Продолжить' : 'Пауза';
  }

  function renderStartLevel(value) {
    startLevelValue.textContent = String(value);
    startLevelBtn.setAttribute('aria-label', `Стартовый уровень: ${value}`);
    startLevelOptions.forEach(opt => {
      const selected = Number(opt.dataset.level) === value;
      opt.setAttribute('aria-selected', String(selected));
      opt.tabIndex = selected ? 0 : -1;
    });
  }

  function openStartLevelMenu() {
    startLevelMenu.classList.add('is-open');
    startLevelBtn.setAttribute('aria-expanded', 'true');
    (startLevelOptions.find(o => o.getAttribute('aria-selected') === 'true') || startLevelOptions[0]).focus();
  }

  function closeStartLevelMenu(focusTrigger = false) {
    startLevelMenu.classList.remove('is-open');
    startLevelBtn.setAttribute('aria-expanded', 'false');
    if (focusTrigger) startLevelBtn.focus();
  }

  function setStartLevel(raw) {
    settings.startLevel = clampInt(raw, 1, 10, 1);
    renderStartLevel(settings.startLevel);
    saveSettings();
    closeStartLevelMenu(true);
  }

  function syncGhostToggle() {
    ghostToggle.setAttribute('aria-checked', String(ghostToggle.checked));
  }

  function setupCanvas(canvas, width, height) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  setupCanvas(boardCanvas, COLS * CELL, ROWS * CELL);
  setupCanvas(holdCanvas, 160, 76);
  setupCanvas(nextCanvas, 160, 228);

  // ---------- Состояние ----------
  let board, bag, queue, current, holdType, canHold;
  let score, lines, level, combo;
  let bestScore = settings.bestScore;
  let bestLines = settings.bestLines;
  let bestLevel = settings.bestLevel;
  let runBestAtStart = bestScore;
  let newRecord = false;
  let gameTime = 0;
  let pieces = 0;
  let maxCombo = 0;
  let shake = 0;
  let b2b = false;
  let lastMoveWasRotation = false;
  let state = 'start'; // start | playing | paused | over
  let clearing = null;
  let fallAnim = null;
  let particles = [];
  let gravityTimer = 0;
  let lockTimer = 0;
  let lockResets = 0;
  let groundLockTotal = 0;
  let onlineSession = null;
  let gameRandom = Math.random;
  let starting = false;
  let simTick = 0;
  let simAcc = 0;
  let startLevelAtStart = settings.startLevel;
  let currentSeed = 0;
  let replayEvents = [];
  let recordEvents = [];
  let replayIndex = 0;
  let replayMode = false;
  let replayAgain = false;
  let currentReplayCode = '';
  let lastReplayCode = '';
  let leaderboardRange = 'all';
  let softDropping = false;
  let soundOn = settings.soundOn;
  let musicVolume = settings.music / 100;
  let sfxVolume = settings.sfx / 100;
  let showGhost = settings.ghost;
  let audioCtx = null;
  let sfxGain = null;
  let musicVolumeGain = null;
  let musicGain = null;
  let musicLayers = [];
  let lastMusicLevel = settings.startLevel;
  let musicTimer = null;
  let musicStep = 0;
  let musicNextTime = 0;
  let popupTimer = null;
  let catX = 40, catDir = 1, catWalk = 0, catPose = 0;
  let catBlink = 0, catBlinkIn = 3, catHappy = 0;
  let lastTime = performance.now();

  if (embedMode || duelMode) {
    // В iframe имя не спрашиваем: партия не идёт в общий топ.
    if (!settings.playerName) settings.playerName = 'Гость';
    nameGate.classList.add('is-hidden');
  }

  musicVolumeInput.value = settings.music;
  sfxVolumeInput.value = settings.sfx;
  musicVolumeValue.textContent = `${settings.music}%`;
  sfxVolumeValue.textContent = `${settings.sfx}%`;
  renderStartLevel(settings.startLevel);
  ghostToggle.checked = settings.ghost;
  syncGhostToggle();
  syncSoundButton();
  syncPauseButton();
  syncPlayerLabel();
  renderProfile();
  if (duelMode) {
    showOverlay('duel-wait');
    setupDuelMessaging();
  } else if (embedMode) {
    showOverlay('embed-wait');
    setupEmbedMessaging();
  } else if (settings.playerName) {
    loadLeaderboard();
  } else {
    openNameGate();
  }

  // ---------- Утилиты ----------
  // Детерминированный PRNG для 7-bag: seed приходит от сервера вместе с токеном партии.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const emptyBoard = () => Array.from({ length: ROWS }, () => Array(COLS).fill(null));
  const cloneMatrix = (m) => m.map(row => [...row]);
  const formatTime = (sec) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  };

  // ---------- Реплеи ----------
  // Записываем только действия игрока. Seed 7-bag и стартовый уровень хранятся
  // в коде, поэтому повтор даёт ту же последовательность фигур.
  const REPLAY_ACTIONS = new Set(['L', 'R', 'D', 'H', 'C', 'Z', 'O', 'S', 'U']);

  function record(action) {
    if (replayMode || state !== 'playing' || recordEvents.length >= MAX_REPLAY_EVENTS) return;
    recordEvents.push({ t: simTick + 1, a: action });
  }

  function replayChecksum(body) {
    let h = 2166136261;
    for (let i = 0; i < body.length; i++) {
      h ^= body.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(36);
  }

  function encodeReplay() {
    const parts = [];
    let prev = 0;
    for (const ev of recordEvents) {
      parts.push((ev.t - prev).toString(36), ev.a);
      prev = ev.t;
    }
    const body = `${REPLAY_PREFIX}.${(currentSeed >>> 0).toString(36)}.${startLevelAtStart.toString(36)}.${parts.join('')}`;
    return `${body}.${replayChecksum(body)}`;
  }

  function decodeReplay(raw) {
    const code = String(raw == null ? '' : raw).trim().replace(/\s+/g, '');
    const parts = code.split('.');
    if (parts.length !== 5 || parts[0] !== REPLAY_PREFIX) return null;
    const body = parts.slice(0, 4).join('.');
    if (replayChecksum(body) !== parts[4]) return null;

    const seed = parseInt(parts[1], 36);
    const startLevel = parseInt(parts[2], 36);
    if (!Number.isFinite(seed) || seed < 0 || seed > 0xFFFFFFFF) return null;
    if (!Number.isFinite(startLevel) || startLevel < 1 || startLevel > 10) return null;

    const str = parts[3];
    if (str.length > MAX_REPLAY_EVENTS * 4) return null;
    const events = [];
    let t = 0;
    for (let i = 0; i < str.length;) {
      let delta = '';
      while (i < str.length && ((str[i] >= '0' && str[i] <= '9') || (str[i] >= 'a' && str[i] <= 'z'))) {
        delta += str[i++];
      }
      if (!delta || i >= str.length || !REPLAY_ACTIONS.has(str[i])) return null;
      const step = parseInt(delta, 36);
      if (!Number.isFinite(step) || step < 0 || step > 10_000_000) return null;
      t += step;
      events.push({ t, a: str[i++] });
      if (events.length > MAX_REPLAY_EVENTS) return null;
    }
    return { seed: seed >>> 0, startLevel, events };
  }

  function applyReplayEvents() {
    if (!replayMode) return;
    while (replayIndex < replayEvents.length && replayEvents[replayIndex].t <= simTick + 1) {
      const action = replayEvents[replayIndex++].a;
      if (action === 'L') move(-1);
      else if (action === 'R') move(1);
      else if (action === 'D') stepDown(true);
      else if (action === 'H') hardDrop();
      else if (action === 'C') rotate(1);
      else if (action === 'Z') rotate(-1);
      else if (action === 'O') holdPiece();
      else if (action === 'S') { softDropping = true; gravityTimer = 0; }
      else if (action === 'U') { softDropping = false; gravityTimer = 0; }
      if (state !== 'replay') break;
    }
  }

  function rotateMatrix(m, dir) {
    const n = m.length;
    return Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => dir === 1 ? m[n - 1 - c][r] : m[c][n - 1 - r])
    );
  }

  function collide(matrix, x, y) {
    for (let r = 0; r < matrix.length; r++) {
      for (let c = 0; c < matrix[r].length; c++) {
        if (!matrix[r][c]) continue;
        const bx = x + c;
        const by = y + r;
        if (bx < 0 || bx >= COLS || by >= ROWS) return true;
        if (by >= 0 && board[by][bx] !== null) return true;
      }
    }
    return false;
  }

  function refillBag() {
    bag = [...TYPES];
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(gameRandom() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
  }

  function nextType() {
    if (!bag || bag.length === 0) refillBag();
    return bag.pop();
  }

  function fillQueue() {
    while (queue.length < 3) queue.push(nextType());
  }

  function dropInterval() {
    // Миллисекунды между шагами гравитации; с каждым уровнем падение ускоряется.
    return Math.max(70, 700 * Math.pow(0.85, level - 1));
  }

  // ---------- Звук ----------
  function ensureAudio() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        audioCtx = new AC();

        // Эффекты идут через отдельный регулятор громкости.
        sfxGain = audioCtx.createGain();
        sfxGain.gain.value = sfxVolume;
        sfxGain.connect(audioCtx.destination);

        // Музыка: ноты → затухание → громкость → мягкий фильтр → выход.
        musicGain = audioCtx.createGain();
        musicGain.gain.value = 0;
        musicVolumeGain = audioCtx.createGain();
        musicVolumeGain.gain.value = musicVolume;
        const softFilter = audioCtx.createBiquadFilter();
        softFilter.type = 'lowpass';
        softFilter.frequency.value = 1700;
        musicGain.connect(musicVolumeGain);
        musicVolumeGain.connect(softFilter);
        softFilter.connect(audioCtx.destination);

        // Пять слоёв: база всегда + четыре всё более плотных набора нот.
        // Их громкость плавно растёт с уровнем, перкуссии нет вообще.
        musicLayers = Array.from({ length: 5 }, (_, i) => {
          const g = audioCtx.createGain();
          g.gain.value = i === 0 ? 1 : 0;
          g.connect(musicGain);
          return g;
        });
        updateMusicLayers(true);
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  }

  function setGainSmooth(node, value, seconds = 0.05) {
    if (!node || !audioCtx) return;
    const now = audioCtx.currentTime;
    node.gain.cancelScheduledValues(now);
    node.gain.setValueAtTime(node.gain.value, now);
    node.gain.linearRampToValueAtTime(value, now + seconds);
  }

  function tone(freq, dur, type = 'sine', vol = 0.03, endFreq = null) {
    if (!soundOn) return;
    ensureAudio();
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), now + dur);
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(sfxGain || audioCtx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  const sfx = {
    move: () => tone(200, 0.035, 'square', 0.012),
    rotate: () => tone(430, 0.07, 'triangle', 0.02, 560),
    lock: () => tone(150, 0.09, 'sawtooth', 0.018, 85),
    hard: () => tone(110, 0.14, 'sawtooth', 0.03, 40),
    hold: () => tone(330, 0.09, 'sine', 0.022, 480),
    clear: (n) => {
      const notes = n === 4 ? [523, 659, 784, 1047] : [523, 659, 784, 1047].slice(0, n + 1);
      notes.forEach((f, i) => setTimeout(() => tone(f, 0.16, 'triangle', 0.03), i * 65));
    },
    tspin: () => [880, 1108, 1318].forEach((f, i) => setTimeout(() => tone(f, 0.13, 'triangle', 0.025), i * 55)),
    b2b: () => [659, 880, 1174, 1568].forEach((f, i) => setTimeout(() => tone(f, 0.16, 'triangle', 0.03), i * 55)),
    perfect: () => [784, 988, 1174, 1568, 2093].forEach((f, i) => setTimeout(() => tone(f, 0.2, 'sine', 0.028), i * 70)),
    over: () => [400, 320, 250, 160].forEach((f, i) => setTimeout(() => tone(f, 0.22, 'sawtooth', 0.022), i * 120)),
    // Короткое «мяу»: голос вверх, затем вниз, с мягким фильтром.
    meow: () => {
      if (!soundOn) return;
      ensureAudio();
      if (!audioCtx) return;
      const now = audioCtx.currentTime;
      const filter = audioCtx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(1500, now);
      filter.frequency.linearRampToValueAtTime(850, now + 0.34);
      const gain = audioCtx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.05, now + 0.03);
      gain.gain.setValueAtTime(0.05, now + 0.16);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.36);
      filter.connect(gain);
      gain.connect(sfxGain || audioCtx.destination);
      [1, 2].forEach((mult, i) => {
        const osc = audioCtx.createOscillator();
        const partial = audioCtx.createGain();
        osc.type = i === 0 ? 'sawtooth' : 'sine';
        osc.frequency.setValueAtTime(520 * mult, now);
        osc.frequency.exponentialRampToValueAtTime(790 * mult, now + 0.09);
        osc.frequency.exponentialRampToValueAtTime(420 * mult, now + 0.34);
        partial.gain.value = i === 0 ? 0.6 : 0.16;
        osc.connect(partial);
        partial.connect(filter);
        osc.start(now);
        osc.stop(now + 0.38);
      });
    }
  };

  // ---------- Фоновая музыка ----------
  // Мягкий арпеджио-цикл на WebAudio: без внешних файлов, заметно тише эффектов.
  // 16 тактов, последний G7 разрешается в первый Cmaj7 — петля сходится без щелчка.
  const CHORDS = [
    [60, 64, 67, 71], // 0  Cmaj7
    [57, 60, 64, 67], // 1  Am7
    [53, 57, 60, 64], // 2  Fmaj7
    [55, 59, 62, 65], // 3  G7
    [52, 55, 59, 62], // 4  Em7
    [57, 60, 64, 67], // 5  Am7
    [50, 53, 57, 60], // 6  Dm7
    [55, 59, 62, 65], // 7  G7
    [60, 64, 67, 71], // 8  Cmaj7
    [57, 60, 64, 67], // 9  Am7
    [53, 57, 60, 64], // 10 Fmaj7
    [55, 59, 62, 65], // 11 G7
    [52, 55, 59, 62], // 12 Em7
    [57, 61, 64, 67], // 13 A7
    [50, 53, 57, 60], // 14 Dm7
    [55, 59, 62, 65]  // 15 G7 → Cmaj7
  ];
  const ARPEGGIOS = [
    [0, 1, 2, 3, 2, 1, 2, 3],
    [0, 2, 1, 3, 2, 3, 1, 2],
    [0, 1, 3, 2, 1, 2, 3, 2],
    [0, 2, 3, 1, 2, 1, 3, 2]
  ];
  // Разреженная мелодия: [такт, доля, нота].
  const MELODY = [
    [0, 6, 76], [1, 2, 72], [1, 6, 74], [3, 4, 74],
    [4, 6, 79], [7, 2, 77], [8, 6, 76], [10, 4, 72],
    [11, 6, 74], [13, 2, 76], [15, 4, 77], [15, 6, 79]
  ];
  const MUSIC_STEP = 0.28;

  function fadeMusic(target, seconds) {
    if (!audioCtx || !musicGain) return;
    const now = audioCtx.currentTime;
    musicGain.gain.cancelScheduledValues(now);
    musicGain.gain.setValueAtTime(musicGain.gain.value, now);
    musicGain.gain.linearRampToValueAtTime(target, now + seconds);
  }

  function playMusicNote(midi, when, dur, type, vol, layer = 0) {
    if (!audioCtx || !musicGain || !soundOn) return;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(vol, when + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    osc.connect(gain);
    gain.connect(musicLayers[layer] || musicGain);
    osc.start(when);
    osc.stop(when + dur + 0.05);
  }

  // Плотность растёт каждые два уровня: 1–2 база, 3–4 контрапункт,
  // 5–6 длинные аккорды, 7–8 верхний блеск, 9+ дополнительные доли.
  function updateMusicLayers(immediate = false) {
    if (!audioCtx || !musicLayers.length) return;
    const clamp01 = (v) => Math.min(1, Math.max(0, v));
    const targets = [
      1,
      clamp01((level - 2) / 2),
      clamp01((level - 4) / 2),
      clamp01((level - 6) / 2),
      clamp01((level - 8) / 2)
    ];
    musicLayers.forEach((node, i) => setGainSmooth(node, targets[i], immediate ? 0.01 : 3));
  }

  function scheduleMusic() {
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    // Если вкладка была в фоне — не вываливаем накопившиеся ноты пачкой.
    if (musicNextTime < now) musicNextTime = now + 0.05;
    while (musicNextTime < now + 0.3) {
      const bar = Math.floor(musicStep / 8) % CHORDS.length;
      const chord = CHORDS[bar];
      const pattern = ARPEGGIOS[bar % ARPEGGIOS.length];
      const beat = musicStep % 8;
      const when = musicNextTime;

      // Слой 0: арпеджио с лёгким акцентом на чётные доли, бас и подклад.
      playMusicNote(chord[pattern[beat]], when, 0.46, 'triangle', beat % 2 === 0 ? 0.014 : 0.011, 0);

      if (beat === 0) {
        // Бас и длинный подклад перекрываются с соседним тактом — без пауз в петле.
        playMusicNote(chord[0] - 24, when, 2.0, 'sine', 0.017, 0);
        playMusicNote(chord[1] + 12, when, 2.4, 'sine', 0.0045, 0);
        playMusicNote(chord[3], when, 2.4, 'sine', 0.004, 0);
      }

      for (const [mBar, mBeat, midi] of MELODY) {
        if (mBar === bar && mBeat === beat) playMusicNote(midi, when, 0.75, 'sine', 0.008, 0);
      }

      // Слой 1: тихий ответ арпеджио октавой выше на нечётных долях.
      if (beat % 2 === 1) {
        playMusicNote(chord[pattern[(beat + 2) % 8]] + 12, when + MUSIC_STEP * 0.08, 0.5, 'sine', 0.006, 1);
      }

      // Слой 2: во второй половине такта вступает ещё один мягкий аккорд.
      if (beat === 4) {
        playMusicNote(chord[1], when, 2.2, 'sine', 0.0035, 2);
        playMusicNote(chord[3], when, 2.2, 'sine', 0.003, 2);
      }

      // Слой 3: редкие высокие «огоньки», всё ещё без перкуссивных атак.
      if (beat === 2 || beat === 6) {
        playMusicNote(chord[beat === 2 ? 2 : 3] + 24, when, 0.9, 'sine', 0.004, 3);
      }

      // Слой 4: половинная доля между шагами на чётных тактах.
      if (bar % 2 === 0 && beat % 2 === 0) {
        playMusicNote(chord[pattern[(beat + 1) % 8]] + 12, when + MUSIC_STEP / 2, 0.22, 'sine', 0.0028, 4);
      }

      musicNextTime += MUSIC_STEP;
      musicStep++;
    }
  }

  function musicStart() {
    if (!soundOn || (state !== 'playing' && state !== 'replay')) return;
    ensureAudio();
    if (!audioCtx) return;
    updateMusicLayers(true);
    if (musicTimer) return;
    fadeMusic(1, 1.2);
    musicStep = 0;
    musicNextTime = audioCtx.currentTime + 0.1;
    scheduleMusic();
    musicTimer = setInterval(scheduleMusic, 90);
  }

  function musicStop() {
    if (musicTimer) {
      clearInterval(musicTimer);
      musicTimer = null;
    }
    fadeMusic(0, 0.4);
  }

  // ---------- Игрок и общий топ ----------
  function cleanPlayerName(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16);
  }

  function syncPlayerLabel() {
    playerLabel.textContent = settings.playerName || '—';
  }

  function profileKey() {
    return settings.playerName ? settings.playerName.toLocaleLowerCase('ru') : '';
  }

  function getProfile() {
    const key = profileKey();
    if (!key) return null;
    if (!settings.profiles[key]) {
      settings.profiles[key] = { games: 0, lines: 0, bestCombo: 0, bestScore: 0, lastPlayed: '' };
    }
    return settings.profiles[key];
  }

  function renderProfile() {
    if (!profileGamesEl) return;
    const p = getProfile();
    profileGamesEl.textContent = p ? p.games.toLocaleString('ru-RU') : '—';
    profileLinesEl.textContent = p ? p.lines.toLocaleString('ru-RU') : '—';
    profileComboEl.textContent = p && p.bestCombo > 0 ? `x${p.bestCombo}` : '—';
    if (p && p.lastPlayed) {
      const d = new Date(p.lastPlayed);
      profileLastEl.textContent = d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
      profileLastEl.title = d.toLocaleString('ru-RU');
    } else {
      profileLastEl.textContent = '—';
      profileLastEl.removeAttribute('title');
    }
  }

  function recordProfileResult() {
    const p = getProfile();
    if (!p) return;
    p.games++;
    p.lines += lines;
    p.bestCombo = Math.max(p.bestCombo, maxCombo);
    p.bestScore = Math.max(p.bestScore, score);
    p.lastPlayed = new Date().toISOString();
    saveSettings();
    renderProfile();
  }

  function nameGateOpen() {
    return !nameGate.classList.contains('is-hidden');
  }

  function openNameGate() {
    if (state === 'playing') togglePause();
    nameInput.value = settings.playerName || '';
    nameGate.classList.remove('is-hidden');
    nameInput.focus();
    nameInput.select();
  }

  function closeNameGate() {
    nameGate.classList.add('is-hidden');
  }

  function renderLeaderboard(list) {
    leaderboardEl.replaceChildren();
    if (!Array.isArray(list) || list.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'leaderboard__empty';
      empty.textContent = 'Топ пока пуст — сыграй первую партию';
      leaderboardEl.appendChild(empty);
      return;
    }

    list.forEach((entry, index) => {
      const li = document.createElement('li');
      li.className = 'leaderboard__item';
      if (settings.playerName && typeof entry.name === 'string' &&
          entry.name.toLocaleLowerCase('ru') === settings.playerName.toLocaleLowerCase('ru')) {
        li.classList.add('is-you');
      }

      const rank = document.createElement('span');
      rank.className = 'leaderboard__rank';
      rank.textContent = `${index + 1}.`;

      const name = document.createElement('span');
      name.className = 'leaderboard__name';
      name.textContent = String(entry.name || 'Игрок');

      const scoreEl = document.createElement('span');
      scoreEl.className = 'leaderboard__score';
      const n = Number(entry.score);
      scoreEl.textContent = Number.isFinite(n) ? n.toLocaleString('ru-RU') : '0';

      li.append(rank, name, scoreEl);
      leaderboardEl.appendChild(li);
    });
  }

  async function loadLeaderboard() {
    if (!leaderboardEl) return;
    try {
      const res = await fetch(`/api/scores?range=${encodeURIComponent(leaderboardRange)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      renderLeaderboard(data.top);
    } catch (_) {
      const empty = document.createElement('li');
      empty.className = 'leaderboard__empty';
      empty.textContent = 'Не удалось загрузить топ';
      leaderboardEl.replaceChildren(empty);
    }
  }

  function setLeaderboardRange(range) {
    if (!['all', 'today', 'week'].includes(range)) return;
    leaderboardRange = range;
    rangeTabs.forEach(tab => {
      const active = tab.dataset.range === range;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-pressed', String(active));
    });
    loadLeaderboard();
  }

  if (leaderboardRangeEl) {
    leaderboardRangeEl.addEventListener('click', (e) => {
      const tab = e.target.closest('.range-tab');
      if (tab) setLeaderboardRange(tab.dataset.range);
    });
  }

  async function requestSession() {
    const res = await fetch('/api/session', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || typeof data.token !== 'string') throw new Error('bad session');
    return data;
  }

  async function submitScore() {
    if (!settings.playerName || score <= 0) return;
    const session = onlineSession;
    onlineSession = null; // токен одноразовый — больше его не используем
    if (!session) {
      loadLeaderboard();
      return;
    }
    try {
      const res = await fetch('/api/scores', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: settings.playerName,
          score,
          level,
          lines,
          range: leaderboardRange,
          token: session.token
        })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      renderLeaderboard(data.top);
    } catch (_) {
      loadLeaderboard();
    }
  }

  if (nameForm) nameForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = cleanPlayerName(nameInput.value);
    if (!name) {
      nameInput.focus();
      return;
    }
    settings.playerName = name;
    saveSettings();
    syncPlayerLabel();
    renderProfile();
    closeNameGate();
    loadLeaderboard();
    if (state === 'over' && score > 0) submitScore();
  });

  if (changeNameBtn) changeNameBtn.addEventListener('click', openNameGate);

  // ---------- Игра ----------
  function updateRecord() {
    // Реплей и дуэль не должны менять личный рекорд обычной игры.
    if (replayMode || duelMode) {
      ui.best.textContent = bestScore.toLocaleString('ru-RU');
      return;
    }
    if (score > bestScore) bestScore = score;
    if (lines > bestLines) bestLines = lines;
    if (level > bestLevel) bestLevel = level;
    if (score > runBestAtStart) newRecord = true;

    settings.bestScore = bestScore;
    settings.bestLines = bestLines;
    settings.bestLevel = bestLevel;
    ui.best.textContent = bestScore.toLocaleString('ru-RU');
  }

  function updateUI() {
    updateRecord();
    if (level !== lastMusicLevel) {
      lastMusicLevel = level;
      updateMusicLayers();
    }
    ui.score.textContent = score.toLocaleString('ru-RU');
    ui.level.textContent = level;
    ui.lines.textContent = lines;
    ui.combo.textContent = combo > 1 ? `x${combo}` : '—';
  }

  const LINE_BASE = [0, 100, 300, 500, 800];

  const TSPIN_BASE = {
    mini: [0, 200, 400, 400],
    full: [0, 800, 1200, 1600]
  };

  function comboBonusFor(rows, streak) {
    return ((streak - 1) * 100 + (rows >= 2 ? (rows - 1) * 60 : 0)) * level;
  }

  function findFullRows() {
    const rows = [];
    for (let r = 0; r < ROWS; r++) {
      if (board[r].every(cell => cell !== null)) rows.push(r);
    }
    return rows;
  }

  // T-spin: последним действием был поворот, вокруг центра T занято 3+ угла.
  // Оба «передних» угла → полный, иначе mini.
  function detectTSpin() {
    if (current.type !== 'T' || !lastMoveWasRotation) return null;
    const cx = current.x + 1;
    const cy = current.y + 1;
    const filled = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([dx, dy]) => {
      const x = cx + dx;
      const y = cy + dy;
      return x >= 0 && x < COLS && y >= 0 && y < ROWS && board[y][x] !== null;
    });
    if (filled.filter(Boolean).length < 3) return null;
    const front = [[0, 1], [1, 3], [2, 3], [0, 2]][current.rot];
    return front.every(i => filled[i]) ? 'full' : 'mini';
  }

  function showComboPopup(title, total, bonus, variant = '') {
    comboPopup.className = 'combo-popup' + (variant ? ` ${variant}` : '');
    comboPopup.innerHTML =
      `<div class="combo-popup__title">${title}</div>` +
      `<div class="combo-popup__score">+${total.toLocaleString('ru-RU')}</div>` +
      (bonus > 0 ? `<div class="combo-popup__bonus">БОНУС +${bonus.toLocaleString('ru-RU')}</div>` : '');
    comboPopup.classList.remove('is-visible');
    void comboPopup.offsetWidth; // перезапуск анимации при каждом новом комбо
    comboPopup.classList.add('is-visible');
    if (popupTimer) clearTimeout(popupTimer);
    popupTimer = setTimeout(() => comboPopup.classList.remove('is-visible'), 1500);
  }

  function hideComboPopup() {
    if (popupTimer) clearTimeout(popupTimer);
    popupTimer = null;
    comboPopup.classList.remove('is-visible');
  }

  function spawn(type, usedHold = false) {
    const matrix = cloneMatrix(SHAPES[type]);
    current = {
      type,
      matrix,
      rot: 0,
      x: Math.floor((COLS - matrix.length) / 2),
      y: 0
    };
    gravityTimer = 0;
    lockTimer = 0;
    lockResets = 0;
    groundLockTotal = 0;
    lastMoveWasRotation = false;
    canHold = !usedHold;
    if (collide(current.matrix, current.x, current.y)) gameOver();
  }

  function spawnNext() {
    spawn(queue.shift());
    fillQueue();
    drawPreview(nextCtx, nextCanvas, queue, 3);
  }

  async function startGame() {
    // iframe нужен только для просмотра реплеев и дуэлей, не для новой партии.
    if (embedMode || duelMode || nameGateOpen() || starting) return;
    starting = true;
    try {
      onlineSession = await requestSession();
    } catch (_) {
      onlineSession = null;
    } finally {
      starting = false;
    }

    currentSeed = onlineSession && Number.isFinite(onlineSession.seed)
      ? (onlineSession.seed >>> 0)
      : (Math.random() * 0x100000000) >>> 0;
    gameRandom = mulberry32(currentSeed);

    recordEvents = [];
    replayEvents = [];
    replayIndex = 0;
    replayMode = false;
    replayAgain = false;
    simTick = 0;
    simAcc = 0;
    startLevelAtStart = settings.startLevel;
    if (replayBadge) replayBadge.classList.add('is-hidden');

    board = emptyBoard();
    bag = [];
    queue = [];
    holdType = null;
    score = 0;
    lines = 0;
    level = settings.startLevel;
    lastMusicLevel = level;
    combo = 0;
    runBestAtStart = bestScore;
    newRecord = false;
    gameTime = 0;
    pieces = 0;
    maxCombo = 0;
    shake = 0;
    b2b = false;
    clearing = null;
    fallAnim = null;
    particles = [];
    releaseAllActions();
    hideComboPopup();
    fillQueue();
    spawnNext();
    drawPreview(holdCtx, holdCanvas, [], 1);
    state = 'playing';
    syncPauseButton();
    hideOverlay();
    updateUI();
    lastTime = performance.now();
    musicStart();
  }

  function gameOver() {
    state = 'over';
    syncPauseButton();
    fallAnim = null;
    releaseAllActions();
    hideComboPopup();
    musicStop();
    if (replayBadge) replayBadge.classList.add('is-hidden');

    if (duelMode) {
      // В дуэли таймер общий: заполнение поля заканчивает только твою партию,
      // а победу определит сервер по очкам на момент финиша раунда.
      duel.active = false;
      notifyDuel('topout', { score });
      showOverlay('duel-topout');
    } else if (replayMode) {
      replayMode = false;
      replayAgain = true;
      notifyParent('replay-done', { code: currentReplayCode, stats: replayStats() });
      showOverlay('replay-over');
    } else {
      currentReplayCode = encodeReplay();
      lastReplayCode = currentReplayCode;
      settings.lastReplayCode = currentReplayCode;
      settings.replays.unshift({
        code: currentReplayCode,
        score,
        lines,
        date: new Date().toISOString()
      });
      settings.replays = settings.replays.slice(0, 5);
      if (replayCopyBtn) {
        replayCopyBtn.disabled = false;
        replayCopyBtn.textContent = 'КОПИРОВАТЬ ПОСЛ.';
      }
      replayAgain = false;
      recordProfileResult();
      saveSettings();
      submitScore();
      showOverlay('over');
    }
    sfx.over();
  }

  // ---------- Просмотр реплеев ----------
  // Игра в iframe не знает про кнопки страницы профиля: все события
  // просмотра пересылаются родителю через postMessage.
  function replayStats() {
    return { score, lines, level, pieces, time: formatTime(gameTime), combo: maxCombo };
  }

  function notifyParent(type, payload = {}) {
    if (!embedMode || window.parent === window) return;
    try {
      window.parent.postMessage({ source: 'neon-tetris', type, ...payload }, window.location.origin);
    } catch (_) {}
  }

  function setupEmbedMessaging() {
    window.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin) return;
      const data = e.data;
      if (!data || data.source !== 'neon-player') return;
      if (data.type === 'replay') startReplay(data.code);
      else if (data.type === 'stop') stopReplay();
      else if (data.type === 'ping') notifyParent('ready');
    });
    notifyParent('ready');
  }

  // ---------- Дуэль: обмен со страницей комнаты ----------
  function notifyDuel(type, payload = {}) {
    if (!duelMode || window.parent === window) return;
    try {
      window.parent.postMessage({ source: 'neon-duel-game', type, ...payload }, window.location.origin);
    } catch (_) {}
  }

  function setupDuelMessaging() {
    window.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin) return;
      const data = e.data;
      if (!data || data.source !== 'neon-duel') return;
      if (data.type === 'start') startDuelGame(data);
      else if (data.type === 'stop') stopDuelGame(data);
      else if (data.type === 'ping') notifyDuel('ready');
      else if (data.type === 'key') {
        // Клавиши приходят от страницы дуэли: сам iframe скрыт и не получает фокус.
        try {
          const event = new KeyboardEvent(data.down ? 'keydown' : 'keyup', {
            code: String(data.code || ''),
            key: String(data.key || ''),
            repeat: Boolean(data.repeat),
            bubbles: true
          });
          window.dispatchEvent(event);
        } catch (_) {}
      }
    });
    notifyDuel('ready');
  }

  function startDuelGame(data) {
    const seed = Number.isFinite(data.seed) ? (data.seed >>> 0) : (Math.random() * 0x100000000) >>> 0;
    duel.name = cleanPlayerName(data.name) || settings.playerName;
    duel.active = true;
    duel.snapshotAcc = 0;
    releaseAllActions();
    musicStop();

    currentSeed = seed;
    gameRandom = mulberry32(seed);
    recordEvents = [];
    replayEvents = [];
    replayIndex = 0;
    replayMode = false;
    replayAgain = false;
    simTick = 0;
    simAcc = 0;
    startLevelAtStart = clampInt(data.level, 1, 10, 1);
    if (replayBadge) replayBadge.classList.add('is-hidden');

    board = emptyBoard();
    bag = [];
    queue = [];
    holdType = null;
    score = 0;
    lines = 0;
    level = startLevelAtStart;
    lastMusicLevel = level;
    combo = 0;
    runBestAtStart = bestScore;
    newRecord = false;
    gameTime = 0;
    pieces = 0;
    maxCombo = 0;
    shake = 0;
    b2b = false;
    clearing = null;
    fallAnim = null;
    particles = [];
    hideComboPopup();
    fillQueue();
    spawnNext();
    drawPreview(holdCtx, holdCanvas, [], 1);
    state = 'playing';
    syncPauseButton();
    hideOverlay();
    updateUI();
    lastTime = performance.now();
    musicStart();
    notifyDuel('started', { score: 0 });
  }

  function stopDuelGame(data = {}) {
    duel.active = false;
    releaseAllActions();
    hideComboPopup();
    musicStop();
    state = 'over';
    syncPauseButton();
    notifyDuel('stopped', { score });
    if (data.won !== undefined) showOverlay('duel-finished', data);
  }

  function sendDuelSnapshot() {
    if (!duel.active || state !== 'playing') return;
    const n1 = (v) => Math.round(v * 10) / 10;
    const topRow = board.findIndex(row => row.some(cell => cell !== null));
    let ghostY = null;
    if (current && showGhost) {
      ghostY = current.y;
      while (!collide(current.matrix, current.x, ghostY + 1)) ghostY++;
      if (ghostY === current.y) ghostY = null;
    }
    notifyDuel('snapshot', {
      score,
      lines,
      level,
      board: board.map(row => row.map(cell => cell || '.').join('')).join(''),
      active: current ? `${current.type}:${current.x}:${current.y}:${current.rot}` : '',
      // Визуальные эффекты те же, что рисует обычная игра: страница дуэли
      // отрисовывает их на своих canvas, поэтому стилистика не отличается.
      fx: {
        shake: n1(shake),
        danger: topRow >= 0 && topRow < 4,
        blink: lockTimer > 0 && Math.floor(lockTimer * 12) % 2 === 0 ? 0.45 : 1,
        ghostY,
        clear: clearing ? { rows: clearing.rows, t: n1(clearing.timer) } : null,
        fall: fallAnim
          ? {
              moves: fallAnim.moves.map(m => [m.fromR, m.toR, m.c, m.type]),
              t: Math.min(1, fallAnim.timer / fallAnim.duration)
            }
          : null,
        particles: particles.map(p => [n1(p.x), n1(p.y), p.color, n1(p.life)]),
        popup: comboPopup && comboPopup.classList.contains('is-visible')
          ? {
              title: comboPopup.querySelector('.combo-popup__title')?.textContent || '',
              score: comboPopup.querySelector('.combo-popup__score')?.textContent || '',
              bonus: comboPopup.querySelector('.combo-popup__bonus')?.textContent || '',
              variant: comboPopup.className.replace(/\bis-visible\b/g, '').replace('combo-popup', '').trim()
            }
          : null
      }
    });
  }

  function startReplay(code) {
    const parsed = decodeReplay(code);
    if (!parsed) {
      if (replayStatusEl) replayStatusEl.textContent = 'Неверный код реплея';
      notifyParent('replay-error', { message: 'Неверный код реплея' });
      return false;
    }
    if (nameGateOpen()) {
      if (replayStatusEl) replayStatusEl.textContent = 'Сначала введи имя';
      notifyParent('replay-error', { message: 'Сначала введи имя' });
      return false;
    }

    const cleanCode = String(code).trim().replace(/\s+/g, '');
    releaseAllActions();
    musicStop();
    if (replayCodeInput) replayCodeInput.value = cleanCode;
    currentSeed = parsed.seed;
    startLevelAtStart = parsed.startLevel;
    gameRandom = mulberry32(currentSeed);
    currentReplayCode = cleanCode;
    lastReplayCode = cleanCode;
    if (replayCopyBtn) {
      replayCopyBtn.disabled = false;
      replayCopyBtn.textContent = 'КОПИРОВАТЬ ПОСЛ.';
    }
    replayEvents = parsed.events;
    replayIndex = 0;
    replayMode = true;
    replayAgain = false;
    recordEvents = [];
    simTick = 0;
    simAcc = 0;

    board = emptyBoard();
    bag = [];
    queue = [];
    holdType = null;
    score = 0;
    lines = 0;
    level = parsed.startLevel;
    lastMusicLevel = level;
    combo = 0;
    runBestAtStart = bestScore;
    newRecord = false;
    gameTime = 0;
    pieces = 0;
    maxCombo = 0;
    shake = 0;
    b2b = false;
    clearing = null;
    fallAnim = null;
    particles = [];
    fillQueue();
    spawnNext();
    drawPreview(holdCtx, holdCanvas, [], 1);

    state = 'replay';
    pauseBtn.textContent = '■';
    pauseBtn.setAttribute('aria-label', 'Остановить реплей');
    pauseBtn.title = 'Остановить реплей';
    hideOverlay();
    if (replayBadge) replayBadge.classList.remove('is-hidden');
    if (replayStatusEl) replayStatusEl.textContent = `Реплей: ${parsed.events.length} действий`;
    notifyParent('replay-started', { code: cleanCode, events: parsed.events.length });
    updateUI();
    lastTime = performance.now();
    musicStart();
    return true;
  }

  function stopReplay() {
    if (!replayMode) return;
    replayMode = false;
    replayEvents = [];
    replayIndex = 0;
    releaseAllActions();
    musicStop();
    hideComboPopup();
    if (replayBadge) replayBadge.classList.add('is-hidden');
    if (replayStatusEl) replayStatusEl.textContent = '';
    notifyParent('replay-stopped');
    board = emptyBoard();
    bag = [];
    queue = [];
    holdType = null;
    current = null;
    score = 0;
    lines = 0;
    level = settings.startLevel;
    lastMusicLevel = level;
    combo = 0;
    gameTime = 0;
    pieces = 0;
    maxCombo = 0;
    state = 'start';
    syncPauseButton();
    showOverlay('start');
    updateUI();
    drawPreview(holdCtx, holdCanvas, [], 1);
    drawPreview(nextCtx, nextCanvas, [], 3);
  }

  async function copyText(text, btn) {
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (_) {}
    if (!ok) {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { ok = document.execCommand('copy'); } catch (_) {}
      area.remove();
    }
    const reset = btn ? (btn.dataset.reset || 'КОПИРОВАТЬ') : 'КОПИРОВАТЬ';
    if (ok && btn) {
      btn.textContent = 'СКОПИРОВАНО';
      setTimeout(() => { btn.textContent = reset; }, 1200);
    } else if (btn) {
      // Если браузер не дал доступ к буферу — хотя бы выделяем код для Ctrl+C.
      const source = [...document.querySelectorAll('input')].find(el => el.value === text && !el.disabled);
      if (source) {
        source.focus();
        source.select();
        btn.textContent = 'CTRL+C';
        setTimeout(() => { btn.textContent = reset; }, 1600);
      }
    }
    return ok;
  }

  // Считаем все удачные ходы/повороты с момента появления фигуры, а не только
  // те, что случились уже у земли. Иначе спам в воздухе не расходовал лимит,
  // и фигура могла висеть бесконечно. Счётчик сбрасывается только на новой фигуре.
  function resetLock() {
    if (lockResets < MAX_LOCK_RESETS) {
      lockTimer = 0;
      lockResets++;
    }
  }

  function isGrounded() {
    return current && collide(current.matrix, current.x, current.y + 1);
  }

  function move(dx) {
    if ((state !== 'playing' && state !== 'replay') || !current) return;
    record(dx < 0 ? 'L' : 'R');
    if (collide(current.matrix, current.x + dx, current.y)) return;
    current.x += dx;
    lastMoveWasRotation = false;
    resetLock();
    sfx.move();
  }

  function rotate(dir) {
    if ((state !== 'playing' && state !== 'replay') || !current) return;
    record(dir > 0 ? 'C' : 'Z');
    const from = current.rot;
    const to = (from + (dir === 1 ? 1 : 3)) % 4;
    const matrix = rotateMatrix(current.matrix, dir);
    const table = (current.type === 'I' ? KICKS_I : KICKS)[`${from}>${to}`] || [[0, 0]];
    for (const [dx, dyUp] of table) {
      const nx = current.x + dx;
      const ny = current.y - dyUp;
      if (!collide(matrix, nx, ny)) {
        current.matrix = matrix;
        current.rot = to;
        current.x = nx;
        current.y = ny;
        lastMoveWasRotation = true;
        resetLock();
        sfx.rotate();
        return;
      }
    }
  }

  function stepDown(manual = false) {
    if (!current) return false;
    if (manual) record('D');
    if (collide(current.matrix, current.x, current.y + 1)) return false;
    current.y++;
    lastMoveWasRotation = false;
    if (manual) score += 1;
    lockTimer = 0;
    if (manual) updateUI();
    return true;
  }

  function hardDrop() {
    if ((state !== 'playing' && state !== 'replay') || !current) return;
    record('H');
    let dist = 0;
    while (!collide(current.matrix, current.x, current.y + 1)) {
      current.y++;
      dist++;
    }
    score += dist * 2;
    updateUI();
    sfx.hard();
    // Hard drop не считается отдельным ходом: поворот перед ним сохраняется.
    lockPiece();
  }

  function holdPiece() {
    if ((state !== 'playing' && state !== 'replay') || !canHold) return;
    record('O');
    const type = current.type;
    if (holdType === null) {
      holdType = type;
      spawnNext();
      canHold = false;
    } else {
      const swap = holdType;
      holdType = type;
      spawn(swap, true);
    }
    drawPreview(holdCtx, holdCanvas, holdType ? [holdType] : [], 1);
    sfx.hold();
  }

  function lockPiece() {
    const cells = [];
    for (let r = 0; r < current.matrix.length; r++) {
      for (let c = 0; c < current.matrix[r].length; c++) {
        if (!current.matrix[r][c]) continue;
        const bx = current.x + c;
        const by = current.y + r;
        if (by < 0) return gameOver();
        board[by][bx] = current.type;
        cells.push([bx, by]);
      }
    }
    pieces++;
    sfx.lock();

    const fullRows = findFullRows();

    if (fullRows.length === 0) {
      combo = 0;
      updateUI();
      spawnNext();
      return;
    }

    combo++;
    maxCombo = Math.max(maxCombo, combo);
    catHappy = 0.9;

    const tspin = detectTSpin();
    const rows = fullRows.length;
    const difficult = rows === 4 || tspin !== null;
    const isB2B = difficult && b2b;
    if (difficult) shake = Math.max(shake, tspin ? 0.22 : 0.18);
    let base;
    let title;
    let variant = '';

    if (tspin) {
      const word = rows <= 1 ? 'SINGLE' : rows === 2 ? 'DOUBLE' : 'TRIPLE';
      base = TSPIN_BASE[tspin][Math.min(rows, 3)] * level;
      title = `${tspin === 'mini' ? 'MINI T-SPIN' : 'T-SPIN'} ${word}`;
      variant = 'is-tspin';
      sfx.tspin();
    } else {
      base = (LINE_BASE[Math.min(rows, 4)] + Math.max(0, rows - 4) * 200) * level;
      title = rows >= 4 ? 'ТЕТРИС!' : rows === 3 ? 'ТРОЙНОЕ КОМБО' : rows === 2 ? 'ДВОЙНОЕ КОМБО' : `КОМБО x${combo}`;
      variant = rows >= 4 ? 'is-big' : '';
    }

    if (isB2B) {
      base = Math.round(base * 1.5);
      title += ' B2B';
      variant += ' is-b2b';
      sfx.b2b();
    }

    const bonus = comboBonusFor(rows, combo);
    const total = base + bonus;
    b2b = difficult;

    const colors = fullRows.map(r => board[r].slice());
    clearing = { rows: fullRows, colors, timer: 0.2, score: total, chain: 0, totalRows: rows };
    if (rows >= 2 || combo >= 2 || tspin) showComboPopup(title, total, bonus, variant.trim());
    if (!tspin && !isB2B) sfx.clear(rows);
    if (bonus > 0 && !tspin && !isB2B) setTimeout(() => tone(1047, 0.18, 'sine', 0.016, 1568), 150);
  }

  function spawnRowParticles(rows, colors) {
    rows.forEach((r, i) => {
      for (let c = 0; c < COLS; c++) {
        for (let p = 0; p < 3; p++) {
          particles.push({
            x: c + 0.5,
            y: r + 0.5,
            vx: (Math.random() - 0.5) * 7,
            vy: -Math.random() * 6 - 1,
            life: 0.45 + Math.random() * 0.4,
            maxLife: 0.85,
            color: colors[i][c] || COLORS.T
          });
        }
      }
    });
  }

  function removeRows(rows) {
    for (const r of [...rows].sort((a, b) => a - b)) {
      board.splice(r, 1);
      board.unshift(Array(COLS).fill(null));
    }
  }

  // После очистки линии блоки в каждой колонке проседают вниз, сохраняя порядок.
  // Возвращаем список перемещений, чтобы отрисовать падение плавно, а не рывком.
  function applyCascadeGravity() {
    const moves = [];
    for (let c = 0; c < COLS; c++) {
      const cells = [];
      for (let r = 0; r < ROWS; r++) {
        if (board[r][c]) cells.push({ type: board[r][c], fromR: r });
      }
      for (let r = 0; r < ROWS; r++) board[r][c] = null;
      cells.forEach((cell, i) => {
        const toR = ROWS - cells.length + i;
        board[toR][c] = cell.type;
        if (toR !== cell.fromR) moves.push({ c, fromR: cell.fromR, toR, type: cell.type });
      });
    }
    return moves;
  }

  function finishClear() {
    const { rows, colors, score: stepScore, chain, totalRows } = clearing;
    spawnRowParticles(rows, colors);
    removeRows(rows);
    score += stepScore;
    lines += rows.length;
    level = settings.startLevel + Math.floor(lines / 10);
    clearing = null;

    const moves = applyCascadeGravity();
    if (moves.length) {
      fallAnim = { moves, timer: 0, duration: 0.32, chain, totalRows };
      updateUI();
      return;
    }
    finishChain(chain, totalRows, rows.length);
  }

  function finishFall() {
    const { chain, totalRows } = fallAnim;
    fallAnim = null;
    finishChain(chain, totalRows, 0);
  }

  function finishChain(chain, totalRows, fallbackRows) {
    const nextRows = findFullRows();

    if (nextRows.length) {
      const nextChain = (chain || 0) + 1;
      const multiplier = Math.min(2 ** nextChain, 16);
      const cascadeScore = LINE_BASE[Math.min(nextRows.length, 4)] * level * multiplier;
      clearing = {
        rows: nextRows,
        colors: nextRows.map(r => board[r].slice()),
        timer: 0.32,
        score: cascadeScore,
        chain: nextChain,
        totalRows: (totalRows || fallbackRows || 0) + nextRows.length
      };
      showComboPopup(`КАСКАД x${nextChain + 1}`, cascadeScore, 0, 'is-cascade is-big');
      sfx.clear(nextRows.length);
      shake = Math.max(shake, 0.12);
      updateUI();
      return;
    }

    const clearedRows = totalRows || fallbackRows || 0;
    const perfect = board.every(row => row.every(cell => cell === null));
    if (perfect) {
      const perfectScore = [0, 800, 1200, 1800, 2000][Math.min(clearedRows, 4)] * level * (clearedRows === 4 && b2b ? 1.6 : 1);
      score += perfectScore;
      shake = Math.max(shake, 0.3);
      showComboPopup('ИДЕАЛЬНАЯ ОЧИСТКА', Math.round(perfectScore), 0, 'is-perfect is-big');
      sfx.perfect();
    }

    clearing = null;
    fallAnim = null;
    updateUI();
    spawnNext();
  }

  function update(dt) {
    gameTime += dt;
    for (const p of particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 9 * dt;
      p.life -= dt;
    }
    particles = particles.filter(p => p.life > 0);

    if (clearing) {
      clearing.timer -= dt;
      if (clearing.timer <= 0) finishClear();
      return;
    }
    if (fallAnim) {
      fallAnim.timer += dt;
      if (fallAnim.timer >= fallAnim.duration) finishFall();
      return;
    }
    if (!current) return;

    // dropInterval() в мс, dt в с — переводим в секунды.
    const softInterval = Math.max(SOFT_DROP_MIN, dropInterval() * SOFT_DROP_FACTOR);
    const interval = (softDropping ? softInterval : dropInterval()) / 1000;
    gravityTimer += dt;
    let steps = 0;
    while (gravityTimer >= interval && steps < 4) {
      gravityTimer -= interval;
      steps++;
      if (!stepDown()) {
        gravityTimer = 0;
        break;
      }
    }

    if (isGrounded()) {
      lockTimer += dt;
      groundLockTotal += dt;
      // Обычный lock delay или жёсткий предел времени у земли — что раньше.
      if (lockTimer >= LOCK_DELAY || groundLockTotal >= MAX_GROUND_LOCK_TIME) lockPiece();
    } else {
      lockTimer = 0;
    }
  }

  // ---------- Отрисовка ----------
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

  function drawPreview(c, canvas, types, slots) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    const slotH = h / slots;
    const size = 20;

    types.forEach((type, i) => {
      if (!type) return;
      const m = SHAPES[type];
      let minC = 99, maxC = -1, minR = 99, maxR = -1;
      for (let r = 0; r < m.length; r++) {
        for (let col = 0; col < m[r].length; col++) {
          if (!m[r][col]) continue;
          minC = Math.min(minC, col); maxC = Math.max(maxC, col);
          minR = Math.min(minR, r); maxR = Math.max(maxR, r);
        }
      }
      const pw = (maxC - minC + 1) * size;
      const ph = (maxR - minR + 1) * size;
      const ox = (w - pw) / 2;
      const oy = i * slotH + (slotH - ph) / 2;
      for (let r = minR; r <= maxR; r++) {
        for (let col = minC; col <= maxC; col++) {
          if (m[r][col]) drawBlock(c, ox + (col - minC) * size, oy + (r - minR) * size, size, COLORS[type]);
        }
      }
      if (slots > 1 && i < slots - 1) {
        c.strokeStyle = 'rgba(140,120,255,0.12)';
        c.lineWidth = 1;
        c.beginPath();
        c.moveTo(16, (i + 1) * slotH);
        c.lineTo(w - 16, (i + 1) * slotH);
        c.stroke();
      }
    });
  }

  function drawBoard() {
    const w = COLS * CELL;
    const h = ROWS * CELL;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    if (shake > 0) {
      const mag = 5 * (shake / 0.3);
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

    const falling = fallAnim
      ? new Map(fallAnim.moves.map(m => [`${m.toR},${m.c}`, m]))
      : null;
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        if (!board[r][c]) continue;
        if (falling && falling.has(`${r},${c}`)) continue;
        drawBlock(ctx, c * CELL, r * CELL, CELL, COLORS[board[r][c]]);
      }
    }

    if (fallAnim) {
      const t = Math.min(1, fallAnim.timer / fallAnim.duration);
      const eased = 1 - Math.pow(1 - t, 3);
      ctx.save();
      ctx.globalAlpha = 0.16 * (1 - t);
      for (const m of fallAnim.moves) {
        const top = Math.min(m.fromR, m.toR) * CELL + CELL * 0.2;
        const len = Math.abs(m.toR - m.fromR) * CELL + CELL * 0.6;
        ctx.fillStyle = COLORS[m.type];
        ctx.fillRect(m.c * CELL + CELL * 0.28, top, CELL * 0.44, len);
      }
      ctx.restore();
      for (const m of fallAnim.moves) {
        const y = (m.fromR + (m.toR - m.fromR) * eased) * CELL;
        drawBlock(ctx, m.c * CELL, y, CELL, COLORS[m.type]);
      }
    }

    const topRow = board.findIndex(row => row.some(cell => cell !== null));
    if (topRow >= 0 && topRow < 4) {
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

    if (clearing) {
      const alpha = 0.15 + 0.35 * Math.abs(Math.sin(clearing.timer * 18));
      ctx.fillStyle = `rgba(255,255,255,${alpha})`;
      for (const r of clearing.rows) ctx.fillRect(0, r * CELL, w, CELL);
    }

    if (current && !clearing) {
      if (showGhost) {
        let gy = current.y;
        while (!collide(current.matrix, current.x, gy + 1)) gy++;
        if (gy !== current.y) {
          for (let r = 0; r < current.matrix.length; r++) {
            for (let c = 0; c < current.matrix[r].length; c++) {
              if (current.matrix[r][c] && gy + r >= 0) {
                drawBlock(ctx, (current.x + c) * CELL, (gy + r) * CELL, CELL, COLORS[current.type], 0.42, true);
              }
            }
          }
        }
      }
      const blinkAlpha = lockTimer > 0 && Math.floor(lockTimer * 12) % 2 === 0 ? 0.45 : 1;
      for (let r = 0; r < current.matrix.length; r++) {
        for (let c = 0; c < current.matrix[r].length; c++) {
          if (current.matrix[r][c] && current.y + r >= 0) {
            drawBlock(ctx, (current.x + c) * CELL, (current.y + r) * CELL, CELL, COLORS[current.type], blinkAlpha);
          }
        }
      }
    }

    for (const p of particles) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.shadowColor = p.color;
      ctx.shadowBlur = 8;
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x * CELL - 3, p.y * CELL - 3, 6, 6);
      ctx.restore();
    }
    ctx.restore();
  }

  // ---------- Оверлей ----------
  function overlayStatsHtml() {
    return `<div class="overlay__meta">` +
      `<span>ОЧКИ <b>${score.toLocaleString('ru-RU')}</b></span>` +
      `<span>ЛИНИИ <b>${lines}</b></span>` +
      `<span>УРОВЕНЬ <b>${level}</b></span>` +
      `<span>ФИГУРЫ <b>${pieces}</b></span>` +
      `<span>ВРЕМЯ <b>${formatTime(gameTime)}</b></span>` +
      `<span>КОМБО <b>${maxCombo >= 1 ? 'x' + maxCombo : '—'}</b></span>` +
    `</div>`;
  }

  function replayBlockHtml() {
    const code = lastReplayCode || currentReplayCode;
    if (!code) return '';
    return `<div class="overlay__replay">` +
      `<span>КОД РЕПЛЕЯ</span>` +
      `<input class="overlay__replay-code" id="overlay-replay-code" type="text" readonly value="${code}">` +
      `<button class="overlay__copy" type="button" data-copy-replay>КОПИРОВАТЬ</button>` +
    `</div>`;
  }

  function showOverlay(kind, duelResult = {}) {
    overlay.classList.remove('is-hidden');
    startBtn.disabled = kind === 'embed-wait' || kind.startsWith('duel-');
    if (kind === 'duel-wait') {
      overlayEyebrow.textContent = 'DUEL MODE';
      overlayTitle.textContent = 'ЖДУ СОПЕРНИКА';
      overlayText.innerHTML = 'Введи код комнаты на странице дуэли.<br>Поле стартует само, когда присоединится соперник.';
      startBtn.textContent = 'ОЖИДАНИЕ';
      overlayHint.textContent = 'Дуэль идёт 2 минуты · победит больше очков';
    } else if (kind === 'duel-topout') {
      overlayEyebrow.textContent = 'DUEL OVER';
      overlayTitle.textContent = 'ПОЛЕ ЗАПОЛНЕНО';
      overlayText.innerHTML = 'Ты закончил раньше времени.<br>Соперник продолжает до конца раунда.';
      startBtn.textContent = 'ОЖИДАНИЕ';
      overlayHint.textContent = 'Твои очки зафиксированы — жди конца раунда';
    } else if (kind === 'duel-finished') {
      overlayEyebrow.textContent = 'DUEL END';
      overlayTitle.textContent = duelResult.won === true ? 'ПОБЕДА!' : duelResult.won === false ? 'ПОРАЖЕНИЕ' : 'НИЧЬЯ';
      overlayText.innerHTML = `Ты: <b>${(duelResult.score ?? score).toLocaleString('ru-RU')}</b>` +
        `<br>Соперник: <b>${Number(duelResult.opponentScore || 0).toLocaleString('ru-RU')}</b>`;
      startBtn.textContent = 'РАУНД ЗАВЕРШЁН';
      overlayHint.textContent = 'Ремач — на странице дуэли';
    } else if (kind === 'embed-wait') {
      overlayEyebrow.textContent = 'REPLAY PLAYER';
      overlayTitle.textContent = 'РЕПЛЕЙ';
      overlayText.innerHTML = 'Жду код из страницы профиля...';
      startBtn.textContent = 'НАЧАТЬ ИГРУ';
      overlayHint.textContent = 'Вернись в профиль и нажми «СМОТРЕТЬ»';
    } else if (kind === 'start') {
      overlayEyebrow.textContent = 'ARCADE MODE';
      overlayTitle.textContent = 'NEON TETRIS';
      overlayText.innerHTML = 'Управляй стрелками.<br>Собирай горизонтальные линии.' +
        '<br><span class="overlay__touch">Тап — поворот · Свайп вниз — DROP · Свайп вверх — HOLD</span>' +
        `<br><span class="overlay__record">Рекорд: <b>${bestScore.toLocaleString('ru-RU')}</b></span>`;
      startBtn.textContent = 'НАЧАТЬ ИГРУ';
      overlayHint.textContent = hint(
        'Enter — старт · P — пауза',
        'Кнопка «НАЧАТЬ ИГРУ» · пауза — в углу экрана'
      );
    } else if (kind === 'paused') {
      overlayEyebrow.textContent = 'PAUSED';
      overlayTitle.textContent = 'ПАУЗА';
      overlayText.innerHTML = 'Игра на паузе.<br>Продолжай, когда будешь готов.';
      startBtn.textContent = 'ПРОДОЛЖИТЬ';
      overlayHint.textContent = hint(
        'P или Enter — продолжить',
        'Нажми «ПРОДОЛЖИТЬ»'
      );
    } else if (kind === 'replay-over') {
      overlayEyebrow.textContent = 'REPLAY END';
      overlayTitle.textContent = 'РЕПЛЕЙ ЗАВЕРШЁН';
      overlayText.innerHTML = overlayStatsHtml() +
        `<span class="overlay__record">Посмотрел: <b>${settings.playerName || '—'}</b></span>` +
        replayBlockHtml();
      startBtn.textContent = 'ПОВТОР РЕПЛЕЯ';
      overlayHint.textContent = embedMode
        ? hint('Enter — повтор · Esc — выход в профиль', 'Кнопка «ПОВТОР РЕПЛЕЯ» · выход в профиль')
        : hint('Enter — повтор · вставь другой код в блок РЕПЛЕЙ', 'Кнопка «ПОВТОР РЕПЛЕЯ» · другой код в блоке РЕПЛЕЙ');
    } else {
      overlayEyebrow.textContent = 'GAME OVER';
      overlayTitle.textContent = 'КОНЕЦ ИГРЫ';
      overlayText.innerHTML = overlayStatsHtml() +
        (newRecord ? '<span class="overlay__new">НОВЫЙ РЕКОРД!</span>' : '') +
        `<span class="overlay__record">Лучший результат: <b>${bestScore.toLocaleString('ru-RU')}</b></span>` +
        replayBlockHtml();
      startBtn.textContent = 'ЕЩЁ РАЗ';
      overlayHint.textContent = hint(
        'Enter — рестарт · реплей смотри в ПРОФИЛЕ',
        'Кнопка «ЕЩЁ РАЗ» · реплей смотри в ПРОФИЛЕ'
      );
    }
  }

  function hideOverlay() { overlay.classList.add('is-hidden'); }

  overlay.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy-replay]');
    if (btn) copyText(lastReplayCode || currentReplayCode, btn);
  });

  function restart() {
    if (duelMode) return; // старт и рематч управляется страницей дуэли
    if (state === 'paused') togglePause();
    else if (state === 'over' && replayAgain) startReplay(lastReplayCode);
    else startGame();
  }

  function togglePause() {
    if (duelMode) return; // пауза не останавливает общий серверный таймер
    if (state === 'playing') {
      state = 'paused';
      syncPauseButton();
      releaseAllActions();
      musicStop();
      showOverlay('paused');
    } else if (state === 'paused') {
      state = 'playing';
      syncPauseButton();
      hideOverlay();
      lastTime = performance.now();
      musicStart();
    }
  }

  // ---------- Ввод ----------
  const handledKeys = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space',
    'KeyX', 'KeyZ', 'KeyC', 'ShiftLeft', 'ShiftRight', 'KeyP', 'Escape', 'KeyR', 'Enter'
  ]);

  // Один источник может быть одновременно клавишей, кнопкой или свайпом —
  // поэтому держим множества, чтобы отпускание одного не сбрасывало другой.
  const heldActions = { left: new Set(), right: new Set(), down: new Set() };
  let moveRepeatDir = 0;
  let moveRepeatTimer = 0;
  let moveRepeatWaiting = true;

  function runAction(action) {
    if (state !== 'playing') return;
    switch (action) {
      case 'left': move(-1); break;
      case 'right': move(1); break;
      case 'down': stepDown(true); break;
      case 'rotate': rotate(1); break;
      case 'hardDrop': hardDrop(); break;
      case 'hold': holdPiece(); break;
    }
  }

  function holdAction(action, source) {
    if (state !== 'playing') return;
    const set = heldActions[action];
    if (!set || set.has(source)) return;
    set.add(source);

    if (action === 'left' || action === 'right') {
      moveRepeatDir = action === 'left' ? -1 : 1;
      moveRepeatTimer = 0;
      moveRepeatWaiting = true;
    }
    if (action === 'down') {
      // Иначе накопленный таймер гравитации даст второй шаг сразу после первого.
      record('S');
      softDropping = true;
      gravityTimer = 0;
    }
    runAction(action);
  }

  function releaseAction(action, source) {
    const set = heldActions[action];
    if (!set || !set.delete(source) || set.size) return;

    if (action === 'down') {
      record('U');
      softDropping = false;
      gravityTimer = 0;
    } else if (action === 'left' || action === 'right') {
      const releasedDir = action === 'left' ? -1 : 1;
      if (moveRepeatDir === releasedDir) {
        const otherDir = action === 'left' && heldActions.right.size ? 1
          : action === 'right' && heldActions.left.size ? -1
          : 0;
        moveRepeatDir = otherDir;
        moveRepeatTimer = 0;
        moveRepeatWaiting = true;
        if (otherDir) runAction(otherDir === -1 ? 'left' : 'right');
      }
    }
  }

  function releaseAllActions() {
    Object.values(heldActions).forEach(set => set.clear());
    softDropping = false;
    gravityTimer = 0;
    moveRepeatDir = 0;
    moveRepeatTimer = 0;
    moveRepeatWaiting = true;
  }

  function handleMoveRepeat(dt) {
    if (!moveRepeatDir || state !== 'playing') return;
    moveRepeatTimer += dt * 1000;

    let steps = 0;
    if (moveRepeatWaiting) {
      if (moveRepeatTimer < DAS) return;
      moveRepeatTimer -= DAS;
      moveRepeatWaiting = false;
      move(moveRepeatDir);
      steps++;
    }

    while (moveRepeatTimer >= ARR && steps < 4) {
      moveRepeatTimer -= ARR;
      steps++;
      move(moveRepeatDir);
    }
    if (steps === 4) moveRepeatTimer = 0;
  }

  window.addEventListener('keydown', (e) => {
    // Пока не введено имя, не перехватываем клавиши — иначе Enter/Space
    // случайно запускали игру вместо ввода в форму.
    if (nameGateOpen()) return;
    if (handledKeys.has(e.code)) e.preventDefault();

    if (state === 'replay') {
      if (e.code === 'Escape' || e.code === 'KeyP') stopReplay();
      return;
    }
    if (duelMode && state !== 'playing') return;

    if (state !== 'playing') {
      if (e.code === 'Enter' || e.code === 'Space') {
        if (!e.repeat) restart();
      } else if ((e.code === 'KeyP' || e.code === 'Escape') && state === 'paused') {
        togglePause();
      } else if (e.code === 'KeyR' && state !== 'start') {
        restart();
      }
      return;
    }

    switch (e.code) {
      case 'ArrowLeft': if (!e.repeat) holdAction('left', 'key'); break;
      case 'ArrowRight': if (!e.repeat) holdAction('right', 'key'); break;
      case 'ArrowDown': if (!e.repeat) holdAction('down', 'key'); break;
      case 'ArrowUp':
      case 'KeyX':
        if (!e.repeat) rotate(1);
        break;
      case 'KeyZ':
        if (!e.repeat) rotate(-1);
        break;
      case 'Space':
        if (!e.repeat) hardDrop();
        break;
      case 'KeyC':
      case 'ShiftLeft':
      case 'ShiftRight':
        if (!e.repeat) holdPiece();
        break;
      case 'KeyP':
      case 'Escape':
        if (!e.repeat) togglePause();
        break;
      case 'KeyR':
        if (!e.repeat) startGame();
        break;
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'ArrowLeft') releaseAction('left', 'key');
    else if (e.code === 'ArrowRight') releaseAction('right', 'key');
    else if (e.code === 'ArrowDown') releaseAction('down', 'key');
  });

  window.addEventListener('blur', () => {
    releaseAllActions();
    if (state === 'playing' && !duelMode) togglePause();
    // Клики по странице профиля забирают фокус у iframe — это не выход из реплея.
    else if (state === 'replay' && !embedMode) stopReplay();
  });

  // На телефоне blur часто не приходит: вкладка уходит в фон через visibilitychange.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    releaseAllActions();
    if (state === 'playing' && !duelMode) togglePause();
    else if (state === 'replay') stopReplay();
  });

  startBtn.addEventListener('click', restart);

  pauseBtn.addEventListener('click', () => {
    if (state === 'replay') stopReplay(); else togglePause();
  });

  if (replayBadge) {
    replayBadge.addEventListener('click', stopReplay);
    replayBadge.addEventListener('keydown', (e) => {
      if (e.code === 'Enter' || e.code === 'Space') {
        e.preventDefault();
        stopReplay();
      }
    });
  }

  if (replayWatchBtn && replayCodeInput) {
    replayWatchBtn.addEventListener('click', () => {
      startReplay(replayCodeInput.value);
    });

    replayCodeInput.addEventListener('keydown', (e) => {
      if (e.code === 'Enter') {
        e.preventDefault();
        startReplay(replayCodeInput.value);
      }
    });
  }

  if (replayCopyBtn) {
    replayCopyBtn.addEventListener('click', () => {
      if (lastReplayCode) copyText(lastReplayCode, replayCopyBtn);
    });
  }

  soundBtn.addEventListener('click', () => {
    soundOn = !soundOn;
    settings.soundOn = soundOn;
    syncSoundButton();
    saveSettings();
    if (soundOn) {
      ensureAudio();
      if (state === 'playing' || state === 'replay') musicStart();
      tone(660, 0.08, 'triangle', 0.02);
    } else {
      musicStop();
    }
  });

  function applyVolume(kind, rawValue) {
    const value = Number(rawValue);
    const gain = value / 100;
    if (kind === 'music') {
      musicVolume = gain;
      settings.music = value;
      setGainSmooth(musicVolumeGain, gain);
      musicVolumeValue.textContent = `${value}%`;
    } else {
      sfxVolume = gain;
      settings.sfx = value;
      setGainSmooth(sfxGain, gain);
      sfxVolumeValue.textContent = `${value}%`;
    }
    saveSettings();
  }

  musicVolumeInput.addEventListener('input', (e) => applyVolume('music', e.target.value));
  sfxVolumeInput.addEventListener('input', (e) => applyVolume('sfx', e.target.value));

  startLevelBtn.addEventListener('click', () => {
    if (startLevelMenu.classList.contains('is-open')) closeStartLevelMenu();
    else openStartLevelMenu();
  });

  startLevelBtn.addEventListener('keydown', (e) => {
    if (e.code === 'ArrowDown' || e.code === 'ArrowUp' || e.code === 'Enter' || e.code === 'Space') {
      e.preventDefault();
      openStartLevelMenu();
    }
  });

  startLevelOptions.forEach((opt, i) => {
    opt.addEventListener('click', () => setStartLevel(opt.dataset.level));
    opt.addEventListener('keydown', (e) => {
      if (e.code === 'ArrowDown' || e.code === 'ArrowUp') {
        e.preventDefault();
        const step = e.code === 'ArrowDown' ? 1 : -1;
        startLevelOptions[(i + step + startLevelOptions.length) % startLevelOptions.length].focus();
      } else if (e.code === 'Home' || e.code === 'End') {
        e.preventDefault();
        (e.code === 'Home' ? startLevelOptions[0] : startLevelOptions[startLevelOptions.length - 1]).focus();
      } else if (e.code === 'Enter' || e.code === 'Space') {
        e.preventDefault();
        setStartLevel(opt.dataset.level);
      } else if (e.code === 'Escape') {
        e.preventDefault();
        closeStartLevelMenu(true);
      } else if (e.code === 'Tab') {
        closeStartLevelMenu();
      }
    });
  });

  document.addEventListener('pointerdown', (e) => {
    if (!startLevelWrap.contains(e.target)) closeStartLevelMenu();
  });

  ghostToggle.addEventListener('change', (e) => {
    settings.ghost = e.target.checked;
    showGhost = settings.ghost;
    syncGhostToggle();
    saveSettings();
  });

  // Имя можно сменить на странице профиля в другой вкладке — подхватываем его,
  // чтобы последующее сохранение игры не перезаписало старое имя.
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY || !e.newValue) return;
    try {
      const fresh = JSON.parse(e.newValue);
      const name = cleanPlayerName(fresh.playerName);
      if (!name || name === settings.playerName) return;
      settings.playerName = name;
      syncPlayerLabel();
      renderProfile();
      loadLeaderboard();
    } catch (_) {}
  });

  window.addEventListener('pagehide', saveSettings);

  catCanvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    sfx.meow();
    catHappy = Math.max(catHappy, 0.45); // небольшой подскок в ответ
  });

  document.querySelectorAll('.touch__btn').forEach((btn, i) => {
    const action = btn.dataset.action;
    const source = `btn-${i}`;
    const isHold = action === 'left' || action === 'right' || action === 'down';

    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { if (btn.setPointerCapture) btn.setPointerCapture(e.pointerId); } catch (_) {}
      if (isHold) holdAction(action, source);
      else runAction(action);
    });

    ['pointerup', 'pointercancel', 'pointerleave'].forEach(type => {
      btn.addEventListener(type, () => {
        if (isHold) releaseAction(action, source);
      });
    });
  });

  // Жесты по полю: тап — поворот, свайп влево/вправо — движение с DAS/ARR,
  // свайп вниз — харддроп, свайп вверх — hold.
  let boardSwipe = null;

  boardCanvas.addEventListener('pointerdown', (e) => {
    if (state !== 'playing') return;
    e.preventDefault();
    try { if (boardCanvas.setPointerCapture) boardCanvas.setPointerCapture(e.pointerId); } catch (_) {}
    boardSwipe = { id: e.pointerId, x: e.clientX, y: e.clientY, dir: null, moved: false };
  });

  boardCanvas.addEventListener('pointermove', (e) => {
    if (!boardSwipe || e.pointerId !== boardSwipe.id) return;
    e.preventDefault();
    const dx = e.clientX - boardSwipe.x;
    const dy = e.clientY - boardSwipe.y;
    const threshold = Math.max(18, boardCanvas.getBoundingClientRect().width / COLS * 0.6);
    if (Math.abs(dx) < threshold && Math.abs(dy) < threshold) return;

    const dir = Math.abs(dx) > Math.abs(dy)
      ? (dx > 0 ? 'right' : 'left')
      : (dy > 0 ? 'down' : 'up');

    if (!boardSwipe.moved) {
      boardSwipe.moved = true;
      boardSwipe.dir = dir;
      if (dir === 'left' || dir === 'right') holdAction(dir, 'swipe');
      else if (dir === 'down') hardDrop();
      else holdPiece();
      return;
    }

    if ((boardSwipe.dir === 'left' || boardSwipe.dir === 'right') &&
        (dir === 'left' || dir === 'right') && dir !== boardSwipe.dir) {
      releaseAction(boardSwipe.dir, 'swipe');
      boardSwipe.dir = dir;
      holdAction(dir, 'swipe');
    }
  });

  function endBoardSwipe(e, cancelled = false) {
    if (!boardSwipe || e.pointerId !== boardSwipe.id) return;
    if (!cancelled && !boardSwipe.moved) rotate(1);
    if (boardSwipe.dir === 'left' || boardSwipe.dir === 'right') releaseAction(boardSwipe.dir, 'swipe');
    boardSwipe = null;
  }

  boardCanvas.addEventListener('pointerup', (e) => endBoardSwipe(e));
  boardCanvas.addEventListener('pointercancel', (e) => endBoardSwipe(e, true));

  // ---------- Котик-наблюдатель ----------
  const CAT_P = 3;
  const CAT_W = 20;
  const CAT_H = 13;
  const CAT_DARK = '#150e2b';
  const CAT_BODY = '#c3b1ff';
  const CAT_SHADE = '#8f76e8';
  const CAT_PINK = '#ff8ac4';

  function paintPixelGrid(c, grid, ox, oy, pixel) {
    for (let r = 0; r < grid.length; r++) {
      for (let col = 0; col < grid[r].length; col++) {
        const ch = grid[r][col];
        if (ch === '.') continue;
        c.fillStyle = ch;
        c.fillRect(ox + col * pixel, oy + r * pixel, pixel, pixel);
      }
    }
  }

  function catFrame(pose) {
    const g = Array.from({ length: CAT_H }, () => Array(CAT_W).fill('.'));
    const row = (r, c0, c1, ch) => {
      for (let c = c0; c <= c1; c++) if (g[r] && c >= 0 && c < CAT_W) g[r][c] = ch;
    };
    const box = (r0, r1, c0, c1, ch) => { for (let r = r0; r <= r1; r++) row(r, c0, c1, ch); };

    // Хвост за туловищем — две фазы помахивания.
    if (pose === 0) {
      row(10, 1, 2, CAT_DARK); row(9, 0, 2, CAT_DARK); row(8, 0, 1, CAT_DARK);
      row(10, 2, 2, CAT_BODY); row(9, 1, 2, CAT_BODY); row(8, 1, 1, CAT_BODY);
    } else {
      row(9, 1, 2, CAT_DARK); row(8, 0, 2, CAT_DARK); row(7, 0, 1, CAT_DARK);
      row(9, 2, 2, CAT_BODY); row(8, 1, 2, CAT_BODY); row(7, 1, 1, CAT_BODY);
    }

    // Уши и голова.
    row(0, 4, 6, CAT_DARK); row(1, 5, 6, CAT_DARK); row(1, 5, 5, CAT_PINK);
    row(0, 13, 15, CAT_DARK); row(1, 13, 14, CAT_DARK); row(1, 14, 14, CAT_PINK);
    row(2, 4, 15, CAT_DARK);
    row(3, 3, 16, CAT_DARK); row(4, 3, 16, CAT_DARK);
    row(5, 2, 17, CAT_DARK); row(6, 2, 17, CAT_DARK); row(7, 2, 17, CAT_DARK);
    row(8, 3, 16, CAT_DARK); row(9, 4, 15, CAT_DARK);

    box(3, 4, 4, 15, CAT_BODY);
    box(5, 7, 3, 16, CAT_BODY);
    row(8, 4, 15, CAT_BODY);
    row(9, 5, 14, CAT_SHADE);
    row(5, 5, 7, '#00f0ff'); row(5, 12, 14, '#00f0ff');
    row(7, 9, 10, CAT_PINK);

    // Лапки в зависимости от фазы шага.
    const legs = pose === 0 ? [[5, 12], [13, 14]] : [[4, 6], [11, 13]];
    for (const [c0, c1] of legs) {
      box(10, 12, c0, c1, CAT_DARK);
      box(10, 12, c0 + 1, c1 - 1, CAT_BODY);
    }
    return g;
  }

  const CAT_FRAMES = [catFrame(0), catFrame(1)];

  function drawPixelHeart(c, x, y) {
    const pattern = ['.XX..XX.', 'XXXXXXXX', 'XXXXXXXX', '.XXXXXX.', '..XXXX..', '...XX...'];
    c.fillStyle = CAT_PINK;
    c.shadowColor = CAT_PINK;
    c.shadowBlur = 6;
    pattern.forEach((line, r) => {
      [...line].forEach((ch, col) => {
        if (ch === 'X') c.fillRect(Math.round(x + col * 2), Math.round(y + r * 2), 2, 2);
      });
    });
    c.shadowBlur = 0;
  }

  function updateCat(dt) {
    const speed = state === 'playing' ? 27 : 15;
    catX += catDir * speed * dt;
    if (catX > catCanvas.width - 62) { catX = catCanvas.width - 62; catDir = -1; }
    if (catX < 6) { catX = 6; catDir = 1; }
    catWalk += dt * (state === 'playing' ? 3.4 : 2);
    catPose = ((Math.floor(catWalk * 2) % 2) + 2) % 2;

    catBlink -= dt;
    catBlinkIn -= dt;
    if (catBlinkIn <= 0 && catBlink <= 0) {
      catBlink = 0.12;
      catBlinkIn = 3 + Math.random() * 4;
    }
    catHappy = Math.max(0, catHappy - dt);
  }

  function drawCat() {
    const c = catCtx;
    const W = catCanvas.width;
    c.clearRect(0, 0, W, catCanvas.height);

    let look = 0;
    if (state === 'playing' && current) {
      const piecePos = (current.x + 1.5) / COLS;
      const catPos = (catX + 27) / W;
      look = piecePos - catPos > 0.08 ? 1 : piecePos - catPos < -0.08 ? -1 : 0;
    }

    const hop = catHappy > 0 ? Math.sin((1 - catHappy / 0.9) * Math.PI * 3) * 7 * catHappy / 0.9 : 0;
    const bob = Math.sin(catWalk * Math.PI * 2) * 1.2;
    const ox = Math.round(catX);
    const oy = Math.round(64 - CAT_H * CAT_P + bob - hop);

    // Тень под лапками.
    c.fillStyle = 'rgba(0, 240, 255, 0.14)';
    c.fillRect(ox + 8, 63 - Math.round(hop * 0.2), 42, 2);

    paintPixelGrid(c, CAT_FRAMES[catPose], ox, oy, CAT_P);

    // Зрачки смотрят туда, где сейчас фигура.
    if (catBlink > 0) {
      c.fillStyle = CAT_DARK;
      c.fillRect(ox + 5 * CAT_P, oy + 5 * CAT_P, 3 * CAT_P, CAT_P);
      c.fillRect(ox + 12 * CAT_P, oy + 5 * CAT_P, 3 * CAT_P, CAT_P);
    } else {
      const pupil = 6 + look;
      for (const base of [0, 7]) {
        const px = ox + (pupil + base) * CAT_P;
        const py = oy + 5 * CAT_P;
        c.fillStyle = CAT_DARK;
        c.fillRect(px, py, CAT_P, CAT_P);
        c.fillStyle = '#ffffff';
        c.fillRect(px + (look > 0 ? -CAT_P : CAT_P), py, CAT_P, CAT_P);
      }
    }

    if (catHappy > 0) {
      const lift = Math.round(hop * 0.5);
      drawPixelHeart(c, ox + 3, oy - 14 - lift);
      drawPixelHeart(c, ox + 30, oy - 20 - lift);
    }
  }

  // ---------- Главный цикл ----------
  function frame(time) {
    // Метка первого rAF может быть меньше performance.now() из инициализации — не даём dt стать отрицательным.
    const dt = Math.max(0, Math.min(0.05, (time - lastTime) / 1000));
    lastTime = time;
    if (shake > 0) shake = Math.max(0, shake - dt);

    if (state === 'playing' || state === 'replay') {
      simAcc = Math.min(simAcc + dt, SIM_STEP * 8);
      while (simAcc >= SIM_STEP) {
        applyReplayEvents();
        if (state === 'playing') handleMoveRepeat(SIM_STEP);
        if (state === 'playing' || state === 'replay') update(SIM_STEP);
        simTick++;
        simAcc -= SIM_STEP;
        if (state !== 'playing' && state !== 'replay') break;
      }
    } else {
      simAcc = 0;
    }

    if (duel.active && state === 'playing') {
      duel.snapshotAcc += dt;
      if (duel.snapshotAcc >= 0.033) {
        duel.snapshotAcc = 0;
        sendDuelSnapshot();
      }
    }

    if (board) drawBoard();
    updateCat(dt);
    drawCat();
    requestAnimationFrame(frame);
  }

  board = emptyBoard();
  bag = [];
  queue = [];
  holdType = null;
  score = 0; lines = 0; level = settings.startLevel; combo = 0;
  showOverlay(duelMode ? 'duel-wait' : embedMode ? 'embed-wait' : 'start');
  updateUI();
  drawPreview(holdCtx, holdCanvas, [], 1);
  drawPreview(nextCtx, nextCanvas, [], 3);
  requestAnimationFrame(frame);
})();
