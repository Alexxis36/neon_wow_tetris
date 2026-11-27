(() => {
  'use strict';

  // Страница профиля читает и меняет те же настройки, что и игра.
  // Общий топ и реплеи живут здесь, чтобы не перегружать игровой экран.
  const STORAGE_KEY = 'neon-tetris-v1';
  const $ = (id) => document.getElementById(id);

  const clampInt = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };

  function cleanProfiles(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [key, value] of Object.entries(raw)) {
      if (!key || key.length > 16 || !value || typeof value !== 'object') continue;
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
      code: item && typeof item.code === 'string' && item.code.length <= 32768 ? item.code : '',
      score: clampInt(item && item.score, 0, Number.MAX_SAFE_INTEGER, 0),
      lines: clampInt(item && item.lines, 0, Number.MAX_SAFE_INTEGER, 0),
      date: item && typeof item.date === 'string' && Number.isFinite(Date.parse(item.date)) ? item.date : ''
    })).filter(item => item.code);
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { playerName: '', profiles: {}, lastReplayCode: '', replays: [] };
      const parsed = JSON.parse(raw);
      // Сохраняем все остальные ключи игры (громкость, уровень, рекорд...),
      // иначе смена имени на этой странице стёрла бы настройки.
      const p = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      return {
        ...p,
        playerName: typeof p.playerName === 'string' ? p.playerName.slice(0, 16) : '',
        profiles: cleanProfiles(p.profiles),
        lastReplayCode: typeof p.lastReplayCode === 'string' && p.lastReplayCode.length <= 32768 ? p.lastReplayCode : '',
        replays: cleanReplays(p.replays)
      };
    } catch (_) {
      return { playerName: '', profiles: {}, lastReplayCode: '', replays: [] };
    }
  }

  const settings = loadSettings();

  // Меняем только имя: остальные ключи могут обновиться игрой в другой вкладке.
  function savePlayerName() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const fresh = raw ? JSON.parse(raw) : {};
      fresh.playerName = settings.playerName;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
    } catch (_) {}
  }

  const nameEl = $('profile-name');
  const gamesEl = $('profile-games');
  const linesEl = $('profile-lines');
  const comboEl = $('profile-combo');
  const bestEl = $('profile-best');
  const lastEl = $('profile-last');
  const nameForm = $('profile-name-form');
  const nameInput = $('profile-name-input');
  const profileStatus = $('profile-status');
  const leaderboardEl = $('leaderboard');
  const rangeEl = $('leaderboard-range');
  const rangeTabs = [...rangeEl.querySelectorAll('.range-tab')];
  const replayInput = $('replay-code');
  const watchBtn = $('replay-watch');
  const copyBtn = $('replay-copy');
  const repeatBtn = $('replay-repeat');
  const stopBtn = $('replay-stop');
  const statusEl = $('replay-status');
  const lastCodeEl = $('last-replay-code');
  const lastPreviewEl = $('last-replay-preview');
  const replaysListEl = $('replays-list');
  const placeholderEl = $('replay-placeholder');
  const resultEl = $('replay-result');
  const frame = $('replay-frame');

  let leaderboardRange = 'all';
  let lastTop = [];
  let ready = false;
  let pendingCode = '';
  let currentCode = '';

  function cleanPlayerName(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 16);
  }

  function profileKey() {
    return settings.playerName ? settings.playerName.toLocaleLowerCase('ru') : '';
  }

  function renderProfile() {
    const key = profileKey();
    const p = key ? settings.profiles[key] : null;
    nameEl.textContent = settings.playerName || '—';
    gamesEl.textContent = p ? p.games.toLocaleString('ru-RU') : '—';
    linesEl.textContent = p ? p.lines.toLocaleString('ru-RU') : '—';
    comboEl.textContent = p && p.bestCombo > 0 ? `x${p.bestCombo}` : '—';
    bestEl.textContent = p ? p.bestScore.toLocaleString('ru-RU') : '—';
    if (p && p.lastPlayed) {
      const d = new Date(p.lastPlayed);
      lastEl.textContent = d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
      lastEl.title = d.toLocaleString('ru-RU');
    } else {
      lastEl.textContent = '—';
      lastEl.removeAttribute('title');
    }
    nameInput.value = settings.playerName;
  }

  function renderReplays() {
    lastCodeEl.value = settings.lastReplayCode;
    lastPreviewEl.textContent = settings.lastReplayCode
      ? `${settings.lastReplayCode.slice(0, 26)}…` : '—';
    copyBtn.disabled = !settings.lastReplayCode;

    replaysListEl.replaceChildren();
    if (!settings.replays.length) {
      const empty = document.createElement('div');
      empty.className = 'replays-list__empty';
      empty.textContent = 'Пока нет записей — сыграй партию';
      replaysListEl.appendChild(empty);
      return;
    }
    settings.replays.forEach((item, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'replay-list__item';
      btn.title = item.code;
      const title = document.createElement('span');
      title.textContent = `${i + 1}. ${item.score.toLocaleString('ru-RU')} очк. · ${item.lines} лин.`;
      const code = document.createElement('code');
      code.textContent = `${item.code.slice(0, 16)}…`;
      btn.append(title, code);
      btn.addEventListener('click', () => playReplay(item.code));
      replaysListEl.appendChild(btn);
    });
  }

  function renderLeaderboard(list) {
    lastTop = Array.isArray(list) ? list : [];
    leaderboardEl.replaceChildren();
    if (!lastTop.length) {
      const empty = document.createElement('li');
      empty.className = 'leaderboard__empty';
      empty.textContent = 'Топ пока пуст — сыграй первую партию';
      leaderboardEl.appendChild(empty);
      return;
    }
    const me = settings.playerName.toLocaleLowerCase('ru');
    lastTop.forEach((entry, index) => {
      const li = document.createElement('li');
      li.className = 'leaderboard__item';
      const name = String(entry && entry.name || 'Игрок');
      if (me && name.toLocaleLowerCase('ru') === me) li.classList.add('is-you');
      const rank = document.createElement('span');
      rank.className = 'leaderboard__rank';
      rank.textContent = `${index + 1}.`;
      const nameEl = document.createElement('span');
      nameEl.className = 'leaderboard__name';
      nameEl.textContent = name;
      const scoreEl = document.createElement('span');
      scoreEl.className = 'leaderboard__score';
      const score = Number(entry && entry.score);
      scoreEl.textContent = Number.isFinite(score) ? score.toLocaleString('ru-RU') : '0';
      li.append(rank, nameEl, scoreEl);
      leaderboardEl.appendChild(li);
    });
  }

  async function loadLeaderboard() {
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

  rangeEl.addEventListener('click', (e) => {
    const tab = e.target.closest('.range-tab');
    if (!tab) return;
    leaderboardRange = tab.dataset.range;
    rangeTabs.forEach(btn => {
      const active = btn === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    loadLeaderboard();
  });

  nameForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = cleanPlayerName(nameInput.value);
    if (!name) {
      profileStatus.textContent = 'Введи имя';
      nameInput.focus();
      return;
    }
    settings.playerName = name;
    savePlayerName();
    renderProfile();
    renderLeaderboard(lastTop);
    profileStatus.textContent = 'Имя сохранено';
    loadLeaderboard();
  });

  async function copyText(text, btn) {
    if (!text) return;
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
    const reset = btn.dataset.reset || 'КОПИРОВАТЬ ПОСЛ.';
    if (ok) {
      btn.textContent = 'СКОПИРОВАНО';
    } else {
      lastCodeEl.removeAttribute('aria-hidden');
      lastCodeEl.focus();
      lastCodeEl.select();
      btn.textContent = 'CTRL+C';
    }
    setTimeout(() => {
      btn.textContent = reset;
      lastCodeEl.setAttribute('aria-hidden', 'true');
    }, 1500);
  }

  function postToFrame(type, payload = {}) {
    if (!frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ source: 'neon-player', type, ...payload }, window.location.origin);
    } catch (_) {}
  }

  // Iframe может прислать ready до того, как родитель повесит слушатель —
  // поэтому дополнительно опрашиваем его после загрузки.
  frame.addEventListener('load', () => postToFrame('ping'));
  postToFrame('ping');

  function playReplay(rawCode) {
    const code = String(rawCode == null ? '' : rawCode).trim().replace(/\s+/g, '');
    if (!code.startsWith('NT1.')) {
      statusEl.textContent = 'Введи код NT1...';
      return;
    }
    currentCode = code;
    replayInput.value = code;
    statusEl.textContent = 'Загрузка реплея...';
    if (ready) postToFrame('replay', { code });
    else pendingCode = code;
  }

  watchBtn.addEventListener('click', () => playReplay(replayInput.value));
  replayInput.addEventListener('keydown', (e) => {
    if (e.code === 'Enter') {
      e.preventDefault();
      playReplay(replayInput.value);
    }
  });
  repeatBtn.addEventListener('click', () => { if (currentCode) playReplay(currentCode); });
  stopBtn.addEventListener('click', () => postToFrame('stop'));
  copyBtn.addEventListener('click', () => copyText(settings.lastReplayCode, copyBtn));

  function renderReplayResult(stats) {
    resultEl.replaceChildren();
    if (!stats) return;
    const values = [
      ['ОЧКИ', stats.score],
      ['ЛИНИИ', stats.lines],
      ['УРОВЕНЬ', stats.level],
      ['ФИГУРЫ', stats.pieces],
      ['ВРЕМЯ', stats.time],
      ['КОМБО', stats.combo > 0 ? `x${stats.combo}` : '—']
    ];
    values.forEach(([label, value]) => {
      const chip = document.createElement('span');
      const caption = document.createElement('small');
      caption.textContent = label;
      const num = document.createElement('b');
      num.textContent = String(value == null ? '—' : value);
      chip.append(caption, num);
      resultEl.appendChild(chip);
    });
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== window.location.origin || e.source !== frame.contentWindow) return;
    const data = e.data;
    if (!data || data.source !== 'neon-tetris') return;

    if (data.type === 'ready') {
      ready = true;
      if (pendingCode) {
        const code = pendingCode;
        pendingCode = '';
        postToFrame('replay', { code });
      }
    } else if (data.type === 'replay-started') {
      placeholderEl.classList.add('is-hidden');
      statusEl.textContent = `Реплей: ${data.events} действий`;
      stopBtn.disabled = false;
      repeatBtn.disabled = false;
      resultEl.replaceChildren();
    } else if (data.type === 'replay-done') {
      statusEl.textContent = 'Реплей завершён';
      stopBtn.disabled = true;
      renderReplayResult(data.stats);
    } else if (data.type === 'replay-error') {
      statusEl.textContent = data.message || 'Неверный код реплея';
    } else if (data.type === 'replay-stopped') {
      statusEl.textContent = 'Просмотр остановлен';
      stopBtn.disabled = true;
      placeholderEl.classList.remove('is-hidden');
      resultEl.replaceChildren();
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    Object.assign(settings, loadSettings());
    renderProfile();
    renderReplays();
    loadLeaderboard();
  });

  renderProfile();
  renderReplays();
  loadLeaderboard();
})();
