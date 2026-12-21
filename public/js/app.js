// Scrabble Hold'em — player client.
//
// The server owns all game state. Whenever this page (re)connects, wakes up or
// suspects its connection, it asks for a snapshot (`session`) and redraws the
// right screen from it, so a phone that slept, switched apps or reloaded
// always lands back in the game where everyone else is.
/* global io, Scoring, Sound */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = (text) => esc(text).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>');
  const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.max(0, Math.floor(s % 60))).padStart(2, '0')}`;
  const fmtPts = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Browsers refuse (and log) vibration before the user has touched the page.
  const haptic = (pattern = 8) => {
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    try { navigator.vibrate?.(pattern); } catch { /* unsupported */ }
  };

  const STORAGE_KEY = 'scrabbleHoldem_session_v2';
  const NAME_KEY = 'scrabbleHoldem_name';

  function loadSession() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || null; } catch { return null; }
  }
  function saveSession(s) {
    state.session = s;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch { /* private mode */ }
  }
  function clearSession() {
    state.session = null;
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* private mode */ }
  }
  function rememberName(name) {
    try { localStorage.setItem(NAME_KEY, name); } catch { /* private mode */ }
  }
  function savedName() {
    try {
      return localStorage.getItem(NAME_KEY)
        || JSON.parse(localStorage.getItem('scrabbleHoldem_session') || 'null')?.name // pre-redesign key
        || '';
    } catch { return ''; }
  }

  function urlCode() {
    const m = location.pathname.match(/^\/play\/([A-Za-z0-9]{4})\/?$/);
    if (m) return m[1].toUpperCase();
    const q = new URLSearchParams(location.search).get('code');
    return q && /^[A-Za-z0-9]{4}$/.test(q) ? q.toUpperCase() : null;
  }
  function setUrl(code) {
    const path = code ? `/play/${code}` : '/play';
    if (location.pathname !== path || location.search) history.replaceState(null, '', path);
  }

  const displayName = (p) => (p?.isBot ? String(p.name).replace(/^🤖\s*/, '') : p?.name || '');
  function avatar(p, extra = '') {
    const initial = p.isBot ? '🤖' : (Array.from(String(p.name || '?').trim())[0] || '?').toUpperCase();
    return `<span class="avatar ${extra}" style="--av: var(--av-${(p.colorIndex ?? 0) % 12})" aria-hidden="true">${esc(initial)}</span>`;
  }
  // "Waiting for the host to …", or an explanation if the host has dropped out.
  function hostWaitHTML(action) {
    const h = state.lobby?.players.find(p => p.visibleId === state.lobby.hostId);
    const name = `<b>${esc(displayName(h))}</b>`;
    if (h && h.connection !== 'online') return `${name} dropped out. If they're not back soon, the controls pass to someone else.`;
    return `Waiting for ${name} to ${action}…`;
  }
  // A bonus's colour, with dark text on the light ones.
  function modStyle(mod) {
    const color = /^#[0-9a-f]{6}$/i.test(mod?.color) ? mod.color : '#d4af37';
    const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    return `--mod:${color};--mod-ink:${r * 0.299 + g * 0.587 + b * 0.114 > 130 ? '#1c1503' : '#fff'}`;
  }
  const medal = (place) => ({ 1: '🥇', 2: '🥈', 3: '🥉' }[place] || (place ? String(place) : '–'));

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const state = {
    session: loadSession(), // { lobbyCode, visibleId, token, name }
    you: null,
    lobby: null, // { code, status, settings, hostId, players }
    phase: null,
    screen: 'boot',
    round: null,
    selection: [], // tile ids in word order
    tileOrder: null, // { community, player }: die indexes in the order shown
    rerollMode: false,
    submitting: false,
    retry: null, // { tileIds } submitted while the connection was down
    results: null,
    openDefs: new Set(),
    final: null,
    confettiFor: null,
    timer: { remaining: 0, total: 0, at: 0, roundId: null },
    dict: null,
    botLevels: null,
    homeMode: 'create',
    pendingJoin: null,
  };

  const isHost = () => !!state.you && state.lobby?.hostId === state.you.visibleId;
  const hostPlayer = () => state.lobby?.players.find(p => p.visibleId === state.lobby.hostId);
  const me = () => state.lobby?.players.find(p => p.visibleId === state.you?.visibleId);

  // ---------------------------------------------------------------------------
  // Screens, toasts, sheets
  // ---------------------------------------------------------------------------
  const SCREENS = ['boot', 'home', 'lobby', 'round', 'results', 'final'];
  function show(name) {
    if (state.screen !== name) {
      for (const s of SCREENS) $(`screen-${s}`).hidden = s !== name;
      state.screen = name;
      document.body.dataset.screen = name;
      const scroller = $(`screen-${name}`).querySelector('.scroll');
      if (scroller) scroller.scrollTop = 0;
      closeSheets();
      stopReveal();
      $('toasts').replaceChildren(); // they were about the previous screen
    }
    updateWakeLock();
    if (name === 'round') startTimerLoop();
  }

  function toast(message, type = '') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    $('toasts').appendChild(el);
    const all = $('toasts').children;
    if (all.length > 3) all[0].remove();
    setTimeout(() => el.classList.add('out'), 2600);
    setTimeout(() => el.remove(), 3000);
  }

  let openSheet = null;
  let returnFocus = null;
  function openSheetNamed(name) {
    closeSheets();
    if (name === 'menu') renderMenu();
    if (name === 'bots') renderBotLevels();
    if (name === 'rename') $('renameInput').value = state.you?.name || '';
    const sheet = $(`sheet-${name}`);
    if (!sheet) return;
    $('sheetBackdrop').hidden = false;
    sheet.hidden = false;
    requestAnimationFrame(() => {
      $('sheetBackdrop').classList.add('open');
      sheet.classList.add('open');
    });
    openSheet = sheet;
    returnFocus = document.activeElement;
    document.querySelectorAll('.screen').forEach(el => { el.inert = true; });
    (sheet.querySelector('input') || sheet).focus({ preventScroll: true });
  }
  function closeSheets() {
    if (!openSheet) return;
    const sheet = openSheet;
    openSheet = null;
    settleConfirm(false);
    document.querySelectorAll('.screen').forEach(el => { el.inert = false; });
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    sheet.classList.remove('open');
    $('sheetBackdrop').classList.remove('open');
    setTimeout(() => {
      if (openSheet !== sheet) sheet.hidden = true;
      if (!openSheet) $('sheetBackdrop').hidden = true;
    }, 220);
  }
  // Ask before doing something that can't be undone. Resolves true or false.
  let answerConfirm = null;
  function askConfirm(title, body, yes) {
    openSheetNamed('confirm');
    $('confirmTitle').textContent = title;
    $('confirmBody').textContent = body;
    $('confirmYes').textContent = yes;
    return new Promise((resolve) => { answerConfirm = resolve; });
  }
  function settleConfirm(answer) {
    const resolve = answerConfirm;
    answerConfirm = null;
    resolve?.(answer);
  }
  $('confirmYes').addEventListener('click', () => { settleConfirm(true); closeSheets(); });
  $('confirmNo').addEventListener('click', closeSheets);

  document.addEventListener('click', (e) => {
    const opener = e.target.closest('[data-open]');
    if (opener) {
      e.preventDefault();
      openSheetNamed(opener.dataset.open);
    }
  });
  $('sheetBackdrop').addEventListener('click', closeSheets);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

  // ---------------------------------------------------------------------------
  // Connection
  // ---------------------------------------------------------------------------
  const socket = io({
    transports: ['websocket', 'polling'],
    reconnectionDelay: 500,
    reconnectionDelayMax: 4000,
    timeout: 15000,
  });

  let everConnected = false;
  let disconnectedAt = null;
  let bannerTimer = null;

  function setConnection(online) {
    if (online) {
      clearTimeout(bannerTimer);
      disconnectedAt = null;
      $('connBanner').hidden = true;
      $('connAction').hidden = true;
      return;
    }
    // Already counting this outage; failed retries mustn't restart the clock.
    if (disconnectedAt) return;
    disconnectedAt = Date.now();
    // Brief blips fix themselves before anyone notices; only say something if
    // it lasts. Offer a reload if it drags on.
    bannerTimer = setTimeout(() => {
      $('connText').textContent = 'Reconnecting…';
      $('connBanner').hidden = !state.session;
      bannerTimer = setTimeout(() => {
        $('connText').textContent = 'Still reconnecting…';
        $('connAction').hidden = false;
      }, 12000);
    }, 1200);
  }
  $('connAction').addEventListener('click', () => location.reload());

  // Rejoin our seat if this tab has one for the lobby in the URL. Not once the
  // game has been opened somewhere else: then only "Play here" takes it back.
  let replaced = false;
  let previousSocket = null;
  function rejoin() {
    if (replaced) return true;
    const code = urlCode();
    const s = state.session;
    if (s && s.token && (!code || code === s.lobbyCode)) {
      state.rejoinViaLink = !!code;
      socket.emit('lobby:join', { code: s.lobbyCode, existingId: s.visibleId, token: s.token, rejoinOnly: true, background: document.hidden, previousSocket });
      return true;
    }
    return false;
  }

  socket.on('connect', () => {
    everConnected = true;
    setConnection(true);
    if (leaving) sendLeave();
    if (seatRequest) sendSeatRequest();
    else if (!rejoin() && state.screen === 'boot') enterHome();
    previousSocket = socket.id;
  });

  socket.on('disconnect', () => setConnection(false));
  socket.on('connect_error', () => {
    if (!everConnected && state.screen === 'boot') {
      $('bootText').textContent = 'Waking up the server… this can take up to a minute.';
    } else {
      setConnection(false);
    }
  });

  // A connection can look alive after the phone slept while the server has
  // long since dropped it. Ask something; no answer means it's dead.
  let checking = false;
  function checkConnection() {
    if (checking || replaced) return;
    if (!socket.connected) {
      socket.connect();
      return;
    }
    checking = true;
    // In a game the answer is a fresh snapshot, which redraws the screen.
    socket.timeout(1500).emit(state.lobby ? 'lobby:sync' : 'conn:check', {}, (err) => {
      checking = false;
      if (err) reconnect();
    });
  }
  function reconnect() {
    if (socket.connected) {
      setConnection(false);
      socket.disconnect();
    }
    socket.connect();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkConnection();
      updateWakeLock();
    }
  });
  window.addEventListener('online', checkConnection);
  window.addEventListener('pageshow', (e) => { if (e.persisted) checkConnection(); });
  window.addEventListener('focus', checkConnection);

  function request(event, data = {}, timeout = 6000) {
    return new Promise((resolve) => {
      if (!socket.connected) {
        checkConnection();
        resolve({ ok: false, offline: true, message: 'Not connected. Reconnecting…' });
        return;
      }
      socket.timeout(timeout).emit(event, data, (err, res) => {
        if (err) {
          checkConnection();
          resolve({ ok: false, offline: true, message: 'No answer from the server. Try again in a moment.' });
        } else {
          resolve(res || { ok: true });
        }
      });
    });
  }

  // Keep the screen on while in a game, so the phone doesn't sleep (and drop
  // the connection) between rounds.
  let wakeLock = null;
  async function updateWakeLock() {
    const want = !!state.session && document.visibilityState === 'visible' && ['lobby', 'round', 'results', 'final'].includes(state.screen);
    if (want && !wakeLock && 'wakeLock' in navigator) {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } catch { /* not allowed right now */ }
    } else if (!want && wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Server events
  // ---------------------------------------------------------------------------
  socket.on('session', applySnapshot);

  socket.on('session:replaced', () => {
    replaced = true;
    $('takeover').hidden = false;
  });
  $('takeoverBtn').addEventListener('click', () => {
    replaced = false;
    $('takeover').hidden = true;
    if (!socket.connected) socket.connect();
    else rejoin();
  });

  socket.on('session:lost', () => {
    if (!rejoin()) enterHome();
  });

  socket.on('lobby:error', (err) => {
    seatRequest = null;
    const wasAuto = !state.pendingJoin;
    state.pendingJoin = null;
    setBusy(false);
    if (err.code === 'NOT_FOUND') {
      const knownBoot = state.bootId || (state.session?.lobbyCode === err.lobbyCode && state.session.bootId);
      if (state.session && state.session.lobbyCode === err.lobbyCode) clearSession();
      setUrl(null);
      // Only explain if they were in (or linked to) that game just now, not
      // when opening the app days after their last game.
      const explain = wasAuto && (state.rejoinViaLink || state.lobby);
      const restarted = knownBoot && err.bootId && knownBoot !== err.bootId;
      enterHome(!explain ? null : restarted
        ? `The game server was just updated or restarted, which ends games in progress. Sorry about that! Start a new game below.`
        : `Game ${err.lobbyCode} has ended. Start a new one below.`);
      if (!wasAuto) showFormError(`No game with code ${err.lobbyCode}. Check the code and try again.`);
      return;
    }
    if (err.code === 'SEAT_GONE') {
      clearSession();
      enterHome('You were away for a while and lost your seat. Join again below.', err.lobbyCode);
      return;
    }
    if (err.code === 'SEAT_MOVED') {
      clearSession();
      enterHome(err.message, err.lobbyCode);
      return;
    }
    enterHome(null, err.lobbyCode);
    showFormError(err.message || 'Could not join that game.');
  });

  socket.on('lobby:kicked', () => {
    clearSession();
    setUrl(null);
    enterHome('The host removed you from the game.');
  });

  socket.on('lobby:notice', ({ message, type }) => toast(message, type || ''));

  socket.on('lobby:playersUpdated', (data) => {
    if (!state.lobby) return;
    Object.assign(state.lobby, { players: data.players, settings: data.settings, status: data.status, hostId: data.hostId });
    setAutoNext(data.autoNextMs);
    if (state.you) state.you.isHost = data.hostId === state.you.visibleId;
    if (state.screen === 'lobby') renderLobby();
    if (state.screen === 'round') {
      renderRoundPlayers();
      renderWord();
    }
    if (state.screen === 'results') renderResultsFooter();
    if (state.screen === 'final') renderFinalFooter();
  });

  socket.on('lobby:settingsUpdated', (settings) => {
    if (!state.lobby) return;
    state.lobby.settings = settings;
    if (state.screen === 'lobby') renderSettings();
  });

  socket.on('game:starting', ({ countdownMs, totalRounds }) => {
    if (state.lobby) state.lobby.status = 'playing';
    showCountdown(countdownMs, totalRounds);
  });

  socket.on('game:newRound', (round) => enterRound(round, true));

  socket.on('game:timer', ({ roundId, remaining, total }) => {
    if (state.round && roundId === state.round.roundId) setTimer(remaining, total);
  });

  socket.on('game:timerHalved', ({ roundId, remaining, total, playerName }) => {
    if (!state.round || roundId !== state.round.roundId) return;
    setTimer(remaining, total);
    const isMe = playerName === state.you?.name;
    note(`⚡ Time halved · ${isMe ? 'you\'re in' : `${playerName} is in`}`);
    const t = $('timer');
    t.classList.remove('halved');
    void t.offsetWidth;
    t.classList.add('halved');
    if (!isMe) {
      Sound.play('halved');
      haptic([12, 40, 12]);
    }
  });

  socket.on('game:roundResults', (results) => enterResults(results, true));

  socket.on('game:funFact', ({ roundId, status, text }) => {
    if (!state.results || state.results.roundId !== roundId) return;
    state.results.funFact = { status, text };
    if (status === 'failed') state.results.image = { status: 'none' };
    renderFunFact();
  });

  socket.on('game:funFactImage', ({ roundId, status, url, prompt }) => {
    if (!state.results || state.results.roundId !== roundId) return;
    state.results.image = { status, url, prompt };
    renderFunFact();
  });

  socket.on('game:wordDefinitions', ({ roundId, definitions }) => {
    if (!state.results || state.results.roundId !== roundId) return;
    state.results.definitions = definitions;
    renderResultList();
  });

  socket.on('game:finalResults', (final) => enterFinal(final));

  function applySnapshot(snap) {
    if (!snap || !snap.you || !snap.lobby) return;
    if (leaving?.existingId === snap.you.visibleId) return; // a late answer from a game we've left
    seatRequest = null;
    replaced = false;
    state.pendingJoin = null;
    setBusy(false);
    $('takeover').hidden = true;
    state.you = snap.you;
    state.lobby = snap.lobby;
    state.bootId = snap.bootId;
    state.phase = snap.phase;
    setAutoNext(snap.autoNextMs);
    saveSession({ lobbyCode: snap.lobby.code, visibleId: snap.you.visibleId, token: snap.you.token, name: snap.you.name, bootId: snap.bootId });
    setUrl(snap.lobby.code);
    loadDictionary();

    if (snap.phase !== 'countdown') hideCountdown();
    switch (snap.phase) {
      case 'waiting':
        state.round = null;
        state.results = null;
        state.final = null;
        renderLobby();
        show('lobby');
        break;
      case 'countdown':
        renderLobby();
        show('lobby');
        showCountdown(snap.countdownMs, snap.lobby.settings.totalRounds);
        break;
      case 'round':
        enterRound(snap.round, false);
        break;
      case 'results':
        enterResults(snap.results, false);
        break;
      case 'final':
        enterFinal(snap.final);
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Dictionary (instant "is this a word?" while building; the server decides)
  // ---------------------------------------------------------------------------
  let dictPromise = null;
  function loadDictionary() {
    if (dictPromise) return dictPromise;
    dictPromise = fetch('/api/dictionary')
      .then(r => (r.ok ? r.text() : Promise.reject(new Error(r.status))))
      .then(text => {
        const set = new Set();
        for (const line of text.split('\n')) {
          const w = line.trim();
          if (w.length >= 2) set.add(w.toUpperCase());
        }
        state.dict = set;
        if (state.screen === 'round') renderWord();
      })
      .catch(() => {
        // Try again shortly; until then the server checks words on submit.
        state.dictFailed = true;
        if (state.screen === 'round') renderWord();
        setTimeout(() => { dictPromise = null; loadDictionary(); }, 8000);
      });
    return dictPromise;
  }

  // ---------------------------------------------------------------------------
  // Home: create or join
  // ---------------------------------------------------------------------------
  function setBusy(busy) {
    document.querySelectorAll('#createBtn, #joinBtn, #joinLinkBtn, .claim-btn').forEach(b => { b.disabled = busy; });
  }
  function showFormError(message) {
    $('homeError').textContent = message;
    $('homeError').hidden = !message;
  }

  async function enterHome(notice = null, code = urlCode()) {
    state.you = null;
    state.lobby = null;
    state.round = null;
    state.results = null;
    state.final = null;
    hideCountdown();
    showFormError('');
    $('nameInput').value = $('nameInput').value || savedName();
    $('homeNotice').hidden = !notice;
    $('homeNotice').textContent = notice || '';

    state.homeMode = code ? 'join' : 'create';
    $('homeCreate').hidden = !!code;
    $('homeJoin').hidden = !code;
    $('joinPreview').hidden = true;
    show('home');

    if (code) {
      state.joinCode = code;
      $('joinPreview').hidden = false;
      $('joinPreview').innerHTML = `<div class="eyebrow">Joining game</div><div class="preview-code">${esc(code)}</div><p class="muted">Looking it up…</p>`;
      try {
        const info = await (await fetch(`/api/lobby/${encodeURIComponent(code)}`)).json();
        if (state.homeMode !== 'join' || state.joinCode !== code) return;
        if (!info.exists) {
          $('joinPreview').innerHTML = `<div class="eyebrow">Game ${esc(code)}</div><p>This game doesn't exist anymore. Ask for a new link, or start your own.</p>`;
          $('homeJoin').hidden = true;
          $('homeCreate').hidden = false;
          state.homeMode = 'create';
          return;
        }
        const where = info.status === 'waiting' ? 'Waiting in the lobby'
          : info.status === 'playing' ? `In progress · round ${info.roundNumber || 1} of ${info.totalRounds}. You can jump in.`
            : 'Just finished';
        $('joinPreview').innerHTML = `
          <div class="eyebrow">You're invited</div>
          <div class="preview-title">${esc(info.hostName || 'A friend')}'s game</div>
          <div class="preview-meta"><span class="preview-code">${esc(code)}</span><span>${plural(info.playerCount, 'player')}</span></div>
          <p class="muted small">${esc(where)}</p>
          ${info.awayPlayers?.length ? `
            <div class="claim">
              <div class="claim-label">Already playing? Pick up where you left off:</div>
              ${info.awayPlayers.map(p => `<button type="button" class="claim-btn" data-claim="${esc(p.visibleId)}">${avatar(p, 'avatar-sm')}<span>I'm ${esc(p.name)}</span></button>`).join('')}
            </div>` : ''}`;
      } catch {
        if (state.joinCode === code) $('joinPreview').innerHTML = `<div class="eyebrow">Joining game</div><div class="preview-code">${esc(code)}</div>`;
      }
    } else if (state.session?.lobbyCode) {
      // A game this browser was in: offer to go back to it.
      const s = state.session;
      try {
        const info = await (await fetch(`/api/lobby/${s.lobbyCode}`)).json();
        if (state.screen !== 'home' || state.homeMode !== 'create') return;
        if (info.exists) {
          $('joinPreview').hidden = false;
          $('joinPreview').innerHTML = `
            <div class="eyebrow">Your game</div>
            <div class="preview-meta"><span class="preview-code">${esc(s.lobbyCode)}</span><span>${plural(info.playerCount, 'player')}</span></div>
            <button class="btn btn-primary btn-block" id="backToGame">Back to game</button>`;
          $('backToGame').addEventListener('click', () => {
            setUrl(s.lobbyCode);
            showBoot('Rejoining…');
            if (!socket.connected) socket.connect(); else rejoin();
          });
        } else {
          clearSession();
        }
      } catch { /* ignore */ }
    }
  }

  function showBoot(text) {
    $('bootText').textContent = text;
    show('boot');
  }

  // Left blank, you play as the suggestion shown in the box.
  const NAME_A = ['Wobbly', 'Jolly', 'Sneaky', 'Fuzzy', 'Zesty', 'Lucky', 'Mighty', 'Sleepy', 'Dizzy', 'Swift', 'Cosmic', 'Bouncy', 'Witty', 'Quirky', 'Plucky', 'Jazzy'];
  const NAME_B = ['Otter', 'Toucan', 'Badger', 'Moose', 'Gecko', 'Panda', 'Walrus', 'Lemur', 'Puffin', 'Yak', 'Ferret', 'Koala', 'Newt', 'Quokka', 'Heron', 'Bison'];
  const pickFrom = (list) => list[Math.floor(Math.random() * list.length)];
  const suggestName = () => { $('nameInput').placeholder = `${pickFrom(NAME_A)} ${pickFrom(NAME_B)}`; };
  suggestName();
  $('nameDice').addEventListener('click', () => {
    suggestName();
    $('nameInput').value = '';
    haptic(6);
  });

  function readName() {
    const typed = $('nameInput').value.trim();
    if (typed) rememberName(typed);
    return typed || $('nameInput').placeholder;
  }

  // Create, join or pick up a seat. The answer is a snapshot or an error; until
  // one arrives this is kept and sent again after a reconnect, so tapping Join
  // on a connection that has just died still gets you in.
  let seatRequest = null;
  const joinKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  function requestSeat(event, data) {
    showFormError('');
    setBusy(true);
    state.pendingJoin = event === 'lobby:create' ? 'create' : data.code;
    seatRequest = { event, data: { ...data, joinKey }, tries: 0 };
    if (socket.connected) sendSeatRequest();
    else socket.connect();
  }
  function sendSeatRequest() {
    const req = seatRequest;
    if (++req.tries > 4) {
      seatRequest = null;
      setBusy(false);
      showFormError("Can't reach the server. Check your connection and try again.");
      return;
    }
    if (req.tries > 1) showFormError('Reconnecting…');
    socket.timeout(4000).emit(req.event, req.data, (err) => {
      if (err && seatRequest === req) reconnect(); // sent again on connect
    });
  }

  function joinGame(code) {
    const name = readName();
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      showFormError('Game codes are 4 letters.');
      $('codeInput').focus();
      return;
    }
    const s = state.session;
    const seat = s && s.lobbyCode === code && s.token ? { existingId: s.visibleId, token: s.token } : {};
    requestSeat('lobby:join', { code, name, ...seat });
  }

  $('homeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.homeMode === 'join') {
      joinGame(state.joinCode);
      return;
    }
    // Enter in the code box joins; otherwise this is "create".
    if (document.activeElement === $('codeInput') && $('codeInput').value.trim()) {
      joinGame($('codeInput').value.trim().toUpperCase());
      return;
    }
    requestSeat('lobby:create', { name: readName() });
  });
  $('joinPreview').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-claim]');
    if (!btn) return;
    requestSeat('lobby:join', { code: state.joinCode, claimId: btn.dataset.claim });
  });
  $('joinBtn').addEventListener('click', () => joinGame($('codeInput').value.trim().toUpperCase()));
  $('codeInput').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  });
  $('notThisGame').addEventListener('click', () => {
    setUrl(null);
    enterHome();
  });

  // ---------------------------------------------------------------------------
  // Lobby (waiting room)
  // ---------------------------------------------------------------------------
  function getRecommendedTimerSeconds(humans) {
    if (humans <= 1) return 75;
    return Math.max(75, Math.min(1800, Math.round((20 * Math.pow(humans, 1.9)) / 15) * 15));
  }
  function getMaxTimer(humans) {
    return Math.min(3600, Math.round((getRecommendedTimerSeconds(humans) * 2) / 15) * 15);
  }
  const timerStep = (s) => (s < 300 ? 15 : s <= 600 ? 30 : 60);
  const humanCount = () => state.lobby.players.filter(p => !p.isBot).length;

  function renderLobby() {
    const lobby = state.lobby;
    if (!lobby) return;
    const host = isHost();
    const you = me();
    $('lobbyYouName').textContent = you ? you.name : '';
    $('lobbyYouSub').textContent = host ? 'You are the host' : `Host: ${displayName(hostPlayer())}`;

    $('inviteCode').textContent = lobby.code;
    const qrSrc = `/api/qr/${lobby.code}.svg?fg=0c2019&bg=fbf3e0`;
    if ($('inviteQr').dataset.src !== qrSrc) {
      $('inviteQr').dataset.src = qrSrc;
      $('inviteQr').innerHTML = `<img src="${qrSrc}" alt="QR code to join game ${esc(lobby.code)}" width="112" height="112">`;
    }

    $('playerCount').textContent = lobby.players.length;
    $('lobbyPlayers').innerHTML = lobby.players.map(p => {
      const isMe = p.visibleId === state.you.visibleId;
      const bits = [];
      if (p.isHost) bits.push('Host');
      if (p.isBot) bits.push(`Bot · ${esc(p.botLevelName || `Level ${p.botLevel}`)} ${levelMeter(p.botLevel)}`);
      if (p.connection === 'reconnecting') bits.push('<span class="warn">reconnecting…</span>');
      if (p.connection === 'offline') bits.push('<span class="off">offline</span>');
      if (!bits.length) bits.push('Player');
      const canRemove = host && !isMe;
      return `
        <li class="player-row ${p.connection !== 'online' ? 'is-away' : ''}">
          ${avatar(p)}
          <div class="player-info">
            <div class="player-name">${esc(displayName(p))}${isMe ? ' <span class="you">(you)</span>' : ''}${p.isHost ? ' <span class="crown" title="Host">👑</span>' : ''}</div>
            <div class="player-sub">${bits.join(' · ')}</div>
          </div>
          ${isMe ? '<button class="icon-btn icon-btn-sm" data-open="rename" aria-label="Change your name">✎</button>' : ''}
          ${canRemove ? `<button class="icon-btn icon-btn-sm" data-remove="${esc(p.visibleId)}" aria-label="Remove ${esc(displayName(p))}">✕</button>` : ''}
        </li>`;
    }).join('');

    $('addBotBtn').hidden = !host;
    renderSettings();

    $('startBtn').hidden = !host;
    $('startBtn').textContent = lobby.players.length > 1 ? `Start with ${lobby.players.length} players` : 'Start solo game';
    $('lobbyWait').hidden = host;
    $('lobbyWait').innerHTML = hostWaitHTML('start the game');
  }

  $('renameForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('renameInput').value.trim();
    closeSheets();
    if (!name || name === state.you?.name) return;
    const res = await request('lobby:rename', { name });
    if (!res.ok) { toast(res.message || 'Could not change your name', 'error'); return; }
    if (state.you) state.you.name = res.name;
    if (state.session) saveSession({ ...state.session, name: res.name });
    rememberName(res.name);
  });

  function levelMeter(level) {
    return `<span class="meter level-${level}" aria-label="Strength ${level} of 5">${[1, 2, 3, 4, 5].map(i => `<i class="${i <= level ? 'on' : ''}"></i>`).join('')}</span>`;
  }

  function renderSettings() {
    const s = state.lobby.settings;
    const host = isHost();
    const humans = humanCount();
    $('roundsValue').textContent = s.totalRounds;
    $('timerValue').textContent = fmtTime(s.timerDuration);
    const rec = getRecommendedTimerSeconds(humans);
    $('timerHint').textContent = s.timerMode === 'auto'
      ? `Auto for ${plural(humans, 'player')}`
      : host ? `Suggested ${fmtTime(rec)}` : '';
    $('timerAuto').checked = s.timerMode === 'auto';
    $('timerAuto').disabled = !host;
    document.querySelector('.setting-auto').hidden = !host;
    $('settingsCard').classList.toggle('is-readonly', !host);
    $('settingsTag').textContent = host ? '' : 'Set by the host';
    document.querySelectorAll('.step').forEach(b => { b.disabled = !host; });
  }

  document.addEventListener('click', async (e) => {
    const step = e.target.closest('.step');
    if (step && isHost()) {
      const s = state.lobby.settings;
      const dir = Number(step.dataset.dir);
      haptic(6);
      if (step.dataset.setting === 'rounds') {
        const totalRounds = Math.min(20, Math.max(3, s.totalRounds + dir));
        s.totalRounds = totalRounds;
        renderSettings();
        request('lobby:updateSettings', { totalRounds });
      } else {
        const max = getMaxTimer(humanCount());
        const current = s.timerDuration;
        const next = Math.min(max, Math.max(30, current + dir * timerStep(dir > 0 ? current : current - 1)));
        s.timerDuration = next;
        s.timerMode = 'custom';
        renderSettings();
        request('lobby:updateSettings', { timerDuration: next });
      }
      return;
    }
    const remove = e.target.closest('[data-remove]');
    if (remove && isHost()) {
      const p = state.lobby.players.find(x => x.visibleId === remove.dataset.remove);
      if (!p) return;
      if (!p.isBot && !await askConfirm(`Remove ${p.name}?`, 'They can still come back with the invite link.', 'Remove')) return;
      const res = await request('lobby:kick', { playerId: p.visibleId });
      if (!res.ok && res.message) toast(res.message, 'error');
    }
  });

  $('timerAuto').addEventListener('change', (e) => {
    if (!isHost()) return;
    if (e.target.checked) request('lobby:updateSettings', { timerMode: 'auto' });
    else request('lobby:updateSettings', { timerDuration: state.lobby.settings.timerDuration });
  });

  async function renderBotLevels() {
    if (!state.botLevels) {
      $('botLevels').innerHTML = '<div class="muted">Loading…</div>';
      try {
        state.botLevels = await (await fetch('/api/bot-levels')).json();
      } catch {
        state.botLevels = [1, 2, 3, 4, 5].map(level => ({ level, name: `Level ${level}`, emoji: '🤖' }));
      }
    }
    $('botLevels').innerHTML = state.botLevels.map(l => `
      <button class="bot-level level-${l.level}" data-level="${l.level}">
        <span class="bot-emoji">${esc(l.emoji || '🤖')}</span>
        <span class="bot-name">${esc(l.name)}</span>
        ${levelMeter(l.level)}
      </button>`).join('');
  }
  $('botLevels').addEventListener('click', async (e) => {
    const btn = e.target.closest('.bot-level');
    if (!btn) return;
    haptic(8);
    const res = await request('lobby:addBot', { level: Number(btn.dataset.level) });
    if (!res.ok) toast(res.message || 'Could not add a bot', 'error');
    closeSheets();
  });

  $('startBtn').addEventListener('click', async () => {
    $('startBtn').disabled = true;
    const res = await request('game:start');
    $('startBtn').disabled = false;
    if (!res.ok && res.message) toast(res.message, 'error');
  });

  async function shareInvite() {
    const code = state.lobby?.code;
    if (!code) return;
    const url = `${location.origin}/play/${code}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: "Scrabble Hold'em", text: `Join my Scrabble Hold'em game (code ${code})`, url });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Invite link copied');
    } catch {
      prompt('Copy this link:', url);
    }
  }
  $('shareBtn').addEventListener('click', shareInvite);

  // ---------------------------------------------------------------------------
  // Countdown
  // ---------------------------------------------------------------------------
  let countdownTimers = [];
  function showCountdown(ms, totalRounds) {
    hideCountdown();
    closeSheets();
    const el = $('countdown');
    el.hidden = false;
    $('countdownSub').textContent = totalRounds ? `${totalRounds} rounds · get ready` : 'Get ready';
    const steps = ['3', '2', '1', 'Go!'];
    const per = 800;
    const startAt = Math.max(0, steps.length * per - (ms ?? steps.length * per));
    steps.forEach((label, i) => {
      const at = i * per - startAt;
      if (at < -per) return;
      countdownTimers.push(setTimeout(() => {
        const num = $('countdownNum');
        num.textContent = label;
        num.classList.remove('pop');
        void num.offsetWidth;
        num.classList.add('pop');
        haptic(i === steps.length - 1 ? 30 : 10);
        Sound.play(i === steps.length - 1 ? 'go' : 'count');
      }, Math.max(0, at)));
    });
    // Safety net if the first round never arrives (e.g. connection dropped).
    countdownTimers.push(setTimeout(() => { hideCountdown(); checkConnection(); }, (ms ?? 3500) + 4000));
  }
  function hideCountdown() {
    countdownTimers.forEach(clearTimeout);
    countdownTimers = [];
    $('countdown').hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Round
  // ---------------------------------------------------------------------------
  // Tile buttons are kept for the whole round and moved around, never redrawn:
  // a tap can't land on a button that is just being replaced, press animations
  // finish, and tiles can slide between the rack and the word.
  const rackEls = new Map(); // tile id -> its button in a rack
  const trayEls = new Map(); // tile id -> its button in the word being spelled

  function enterRound(round, fresh) {
    if (!round) return;
    hideCountdown();
    const sameRound = state.round?.roundId === round.roundId;
    state.round = round;
    state.results = null;
    state.phase = 'round';
    if (!sameRound) {
      state.selection = [...(round.submission?.tileIds || round.draft || [])];
      state.tileOrder = { community: round.communityDice.map((_, i) => i), player: round.dice.map((_, i) => i) };
      state.rerollMode = false;
      state.submitting = false;
      state.retry = null;
      clearNote();
      $('timer').classList.remove('halved'); // or it would play again
    }
    const valid = new Set(allTileIds());
    state.selection = state.selection.filter(id => valid.has(id));
    // What the server has for us; if it missed something, renderWord resends it.
    lastDraft = `${round.roundId}:${(round.draft || []).join(',')}`;
    setTimer(round.timerRemaining, round.timerTotal);
    show('round');
    renderRound();
    if (fresh && !sameRound) {
      const wait = showRoundCard(round);
      dealIn(wait);
      Sound.play('deal', wait / 1000);
      haptic(15);
    }
    // Submit was pressed just as the connection dropped: send it again.
    if (state.retry) {
      const { tileIds } = state.retry;
      state.retry = null;
      if (round.submission?.tileIds.join() !== tileIds.join()) submitWord(tileIds);
      else renderWord();
    }
  }

  function allTileIds() {
    const r = state.round;
    return [...r.communityDice.map((_, i) => `community-${i}`), ...r.dice.map((_, i) => `player-${i}`)];
  }

  function dieFor(id) {
    const [source, index] = id.split('-');
    return (source === 'community' ? state.round.communityDice : state.round.dice)[Number(index)];
  }

  function selectedTiles() {
    return Scoring.tilesFromIds(state.selection, state.round.communityDice, state.round.dice, state.round.modifier) || [];
  }

  function makeTile(id, small = false) {
    const { modifier } = state.round;
    const die = dieFor(id);
    const letter = String(die.letter);
    const hasBonus = !!modifier && id === `community-${modifier.dieIndex}`;
    const el = document.createElement('button');
    el.type = 'button';
    el.dataset.tile = id;
    el.className = ['tile', small && 'tile-sm', id.startsWith('player') && 'tile-own', hasBonus && 'tile-mod', letter.length > 1 && 'tile-qu'].filter(Boolean).join(' ');
    if (hasBonus) el.style.cssText = modStyle(modifier);
    el.setAttribute('aria-label', small ? `Remove ${letter}` : `${letter}, ${plural(die.points, 'point')}${hasBonus ? ', bonus letter' : ''}`);
    el.innerHTML = `<span class="tile-letter">${esc(letter)}</span><span class="tile-pts">${die.points}</span>
      ${hasBonus && !small ? `<span class="tile-flag">${esc(Scoring.modifierBadge(modifier))}</span>` : ''}`;
    return el;
  }

  // Run `change`, then slide every tile in `els` from where it was to where it
  // is now. `origin(id)` gives a starting point for tiles that weren't there.
  function slideTiles(els, change, origin = () => null) {
    const still = reducedMotion();
    const before = new Map();
    if (!still) {
      for (const [id, el] of els) {
        if (el === drag?.el) continue;
        before.set(id, el.getBoundingClientRect());
        el.getAnimations().forEach(a => a.cancel());
      }
    }
    change();
    if (still) return;
    for (const [id, el] of els) {
      if (el === drag?.el) continue;
      slideFrom(el, before.get(id) || origin(id));
    }
  }
  function slideFrom(el, from) {
    if (!from || !from.width || reducedMotion()) return;
    const to = el.getBoundingClientRect();
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    el.animate([
      { transform: `translate(${dx}px, ${dy}px) scale(${from.width / to.width})`, transformOrigin: '0 0', zIndex: 3 },
      { transform: 'none', transformOrigin: '0 0', zIndex: 3 },
    ], { duration: 170, easing: 'cubic-bezier(0.2, 0.85, 0.3, 1)' });
  }

  function renderRound() {
    const r = state.round;
    if (!$('roundLabel').classList.contains('is-note')) $('roundLabel').textContent = `Round ${r.roundNumber} of ${r.totalRounds}`;
    renderRoundPlayers();

    const mod = r.modifier;
    const modLetter = mod ? r.communityDice[mod.dieIndex]?.letter : '';
    const desc = Scoring.describeModifier(mod, modLetter);
    $('modifier').style.cssText = modStyle(mod);
    $('modifierBadge').textContent = Scoring.modifierBadge(mod);
    $('modifierCond').textContent = desc ? `${desc.condition}` : '';
    // "+4 points" is what the badge already says; "A scores ×3" adds something.
    $('modifierEffect').textContent = desc && mod.multiplier > 1 ? desc.effect : '';

    // Only rebuild tiles whose letters changed, so a snapshot arriving
    // mid-word (after a reconnect, say) doesn't disturb anything.
    const key = JSON.stringify([r.roundId, r.communityDice, r.dice]);
    if (key !== rackKey) {
      rackKey = key;
      rackEls.clear();
      trayEls.forEach(el => el.remove());
      trayEls.clear();
      for (const [source, rack] of [['community', $('communityRack')], ['player', $('ownRack')]]) {
        rack.replaceChildren(...state.tileOrder[source].map(i => {
          const el = makeTile(`${source}-${i}`);
          rackEls.set(`${source}-${i}`, el);
          return el;
        }));
      }
    }
    renderWord();
  }
  let rackKey = null;

  // A beat between rounds, so nobody is still reading results when it starts.
  // Taps go straight through it. Returns how long the deal should wait.
  function showRoundCard(round) {
    if (round.roundNumber === 1 || reducedMotion()) return 0; // round 1 has the 3-2-1
    const last = round.roundNumber === round.totalRounds;
    const el = $('roundCard');
    el.textContent = last ? 'Final round' : `Round ${round.roundNumber}`;
    el.hidden = false;
    el.getAnimations().forEach(a => a.cancel());
    el.animate([
      { opacity: 0, transform: 'scale(0.8)' },
      { opacity: 1, transform: 'none', offset: 0.22, easing: 'linear' },
      { opacity: 1, transform: 'scale(1.03)', offset: 0.75, easing: 'ease-in' },
      { opacity: 0, transform: 'scale(1.15)' },
    ], { duration: 850, easing: 'ease-out' }).onfinish = () => { el.hidden = true; };
    return 600;
  }

  function dealIn(wait = 0) {
    if (reducedMotion()) return;
    let i = 0;
    for (const [id, el] of rackEls) {
      const delay = wait + i++ * 55 + (id.startsWith('player') ? 100 : 0);
      el.animate([
        { transform: 'translateY(-46px) rotate(-10deg) scale(0.85)', opacity: 0 },
        { transform: 'translateY(3px) rotate(1deg)', opacity: 1, offset: 0.7 },
        { transform: 'none', opacity: 1 },
      ], { duration: 340, delay, easing: 'ease-out', fill: 'backwards' });
    }
  }

  function renderRoundPlayers() {
    if (!state.round || !state.lobby) return;
    $('roundPlayers').classList.toggle('is-many', state.lobby.players.length > 6);
    $('roundPlayers').innerHTML = state.lobby.players.map(p => `
      <span class="mini ${p.hasSubmitted ? 'is-done' : ''} ${p.connection !== 'online' ? 'is-away' : ''}" title="${esc(displayName(p))}${p.hasSubmitted ? ' · locked in' : ''}">
        ${avatar(p, 'avatar-sm')}${p.hasSubmitted ? '<i class="mini-check">✓</i>' : ''}
      </span>`).join('');
  }

  // "Waiting for Sam and Priya", once your own word is in.
  function waitingText() {
    const names = state.lobby.players
      .filter(p => p.visibleId !== state.you?.visibleId && !p.hasSubmitted && p.connection === 'online')
      .map(displayName);
    if (!names.length) return 'Everyone is in';
    const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} others`] : names;
    return `Waiting for ${shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0]}`;
  }

  // Bring the tray's tiles in line with state.selection.
  function renderTray(scored) {
    const tray = $('tray');
    const changed = [...trayEls.keys()].join() !== state.selection.join();
    if (changed) {
      const removed = [...trayEls].filter(([id]) => !state.selection.includes(id));
      const removedFrom = removed.map(([id, el]) => [id, el.getBoundingClientRect()]);
      slideTiles(trayEls, () => {
        for (const [id, el] of removed) { el.remove(); trayEls.delete(id); }
        const kept = new Map(trayEls);
        trayEls.clear();
        for (const id of state.selection) {
          const el = kept.get(id) || makeTile(id, true);
          trayEls.set(id, el);
          tray.appendChild(el);
        }
      }, id => rackEls.get(id)?.getBoundingClientRect());
      // Letters taken out of the word fly back to their place in the rack.
      for (const [id, from] of removedFrom) if (rackEls.has(id)) slideFrom(rackEls.get(id), from);
    }
    let i = 0;
    for (const el of trayEls.values()) {
      const l = scored.letters[i++];
      el.classList.toggle('is-boosted', l.boosted);
      el.querySelector('.tile-pts').textContent = l.points;
    }
    $('trayHint').hidden = state.selection.length > 0;
    $('trayHint').textContent = state.rerollMode ? 'Tap the letter of yours to swap' : 'Tap letters to spell a word';
  }

  function renderWord() {
    const r = state.round;
    if (!r) return;
    const tiles = selectedTiles();
    const word = tiles.map(t => t.letter).join('').toUpperCase();
    const scored = Scoring.scoreTiles(tiles, r.modifier);
    const usesOwn = tiles.some(t => t.source === 'player');
    const submission = r.submission;

    renderTray(scored);

    const used = new Set(state.selection);
    for (const [id, el] of rackEls) {
      el.classList.toggle('is-used', used.has(id));
      el.classList.toggle('is-swappable', state.rerollMode && id.startsWith('player'));
      el.setAttribute('aria-pressed', String(used.has(id)));
    }
    $('rerollBtn').hidden = r.hasRerolled || !!submission;
    $('rerollBtn').innerHTML = state.rerollMode ? 'Cancel' : '↻ Swap<span class="wide-only"> one</span>';
    $('rerollBtn').classList.toggle('is-active', state.rerollMode);

    // Is it a word?
    const sameAsSubmitted = !!submission && submission.tileIds.join() === state.selection.join();
    let chip = '';
    let chipClass = '';
    let valid = false;
    if (tiles.length === 1) { chip = 'Keep going'; chipClass = 'muted'; }
    else if (tiles.length >= 2) {
      if (!usesOwn) { chip = 'Use one of your letters'; chipClass = 'warn'; }
      else if (!state.dict) { chip = state.dictFailed ? 'Submit to check' : 'Checking…'; chipClass = 'muted'; valid = true; }
      else if (state.dict.has(word)) { chip = sameAsSubmitted ? '✓ Locked in' : '✓ Valid word'; chipClass = 'ok'; valid = true; }
      else { chip = 'Not a word'; chipClass = 'bad'; }
    }
    $('wordChip').textContent = chip;
    $('wordChip').className = `chip ${chipClass}`;
    $('wordChip').hidden = !chip;
    $('scoreValue').textContent = tiles.length ? scored.score : '';
    $('scoreValue').classList.toggle('is-empty', !tiles.length);
    $('scoreValue').classList.toggle('is-invalid', tiles.length > 0 && !valid);

    // The bonus: earned, missed or not used yet. Once locked in, who we're
    // waiting for matters more.
    const modStatus = $('modStatus');
    if (sameAsSubmitted) {
      modStatus.textContent = `${waitingText()} · still editable`;
      modStatus.className = 'mod-status waiting';
    } else if (scored.modifierUsed) {
      modStatus.textContent = `${scored.modifierApplies ? '★' : '✗'} ${scored.status}`;
      modStatus.className = `mod-status ${scored.modifierApplies ? 'ok' : 'miss'}`;
    } else if (tiles.length && r.modifier) {
      modStatus.textContent = `Bonus letter ${r.communityDice[r.modifier.dieIndex]?.letter} not used`;
      modStatus.className = 'mod-status idle';
    } else {
      modStatus.textContent = '';
      modStatus.className = 'mod-status';
    }
    $('modifier').classList.toggle('is-earned', valid && scored.modifierApplies);

    // Submit button
    const btn = $('submitBtn');
    btn.classList.toggle('is-locked', sameAsSubmitted);
    if (state.submitting || state.retry) {
      btn.disabled = true;
      btn.textContent = state.retry ? 'Reconnecting…' : 'Submitting…';
    } else if (sameAsSubmitted) {
      btn.disabled = true;
      btn.textContent = `✓ Locked in · ${submission.score}`;
    } else if (tiles.length >= 2 && usesOwn && valid) {
      btn.disabled = false;
      btn.textContent = `${submission ? 'Change to' : 'Submit'} ${word}`;
    } else {
      btn.disabled = true;
      btn.textContent = submission ? `Locked in: ${submission.word} · ${submission.score}` : 'Submit word';
    }
    btn.classList.toggle('is-long', btn.textContent.length > 16);
    $('backspaceBtn').disabled = !tiles.length;
    $('clearBtn').disabled = !tiles.length;
    syncDraft();
  }

  // Tell the server what we're spelling, so a valid word still counts if the
  // clock runs out before we press Submit, and survives a reload.
  let draftTimer = null;
  let lastDraft = '';
  function syncDraft() {
    const r = state.round;
    if (!r || r.submission) return;
    const key = `${r.roundId}:${state.selection.join(',')}`;
    if (key === lastDraft) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      if (state.round?.roundId !== r.roundId || !socket.connected) return;
      lastDraft = key;
      socket.emit('player:draft', { roundId: r.roundId, tileIds: [...state.selection] });
    }, 250);
  }

  // Handle taps the moment a finger lands. `click` waits for it to lift, and
  // browsers send none at all when two thumbs overlap, which dropped letters
  // for fast typists. Clicks are still handled when no finger was involved
  // (keyboards, screen readers).
  function onPress(container, selector, handler) {
    const pressed = new WeakSet();
    container.addEventListener('pointerdown', (e) => {
      const el = e.target.closest(selector);
      if (!el || el.disabled || e.button > 0) return;
      pressed.add(el);
      const release = () => setTimeout(() => pressed.delete(el), 400);
      window.addEventListener('pointerup', release, { once: true });
      window.addEventListener('pointercancel', release, { once: true });
      handler(el, e);
    });
    container.addEventListener('click', (e) => {
      const el = e.target.closest(selector);
      if (!el || (e.detail > 0 && pressed.has(el))) return;
      handler(el, e);
    });
  }

  function toggleTile(id) {
    const idx = state.selection.indexOf(id);
    if (idx >= 0) removeAt(idx);
    else {
      state.selection.push(id);
      Sound.play('place', state.selection.length);
      haptic(6);
      renderWord();
    }
  }
  function removeAt(index) {
    if (index < 0 || index >= state.selection.length) return;
    state.selection.splice(index, 1);
    Sound.play('lift');
    haptic(6);
    renderWord();
  }
  function clearWord() {
    if (!state.selection.length) return;
    state.selection = [];
    Sound.play('shuffle');
    haptic(12);
    renderWord();
  }

  // Clicking these with a mouse shouldn't focus them, or Enter would press them
  // again instead of submitting.
  for (const id of ['communityRack', 'ownRack', 'tray', 'shuffleBtn', 'rerollBtn', 'clearBtn', 'backspaceBtn']) $(id).addEventListener('mousedown', e => e.preventDefault());

  onPress($('communityRack'), '.tile', (el) => { if (!state.rerollMode) toggleTile(el.dataset.tile); });
  onPress($('ownRack'), '.tile', (el) => {
    if (state.rerollMode) swapTile(Number(el.dataset.tile.split('-')[1]));
    else toggleTile(el.dataset.tile);
  });

  // In the word itself: tap a letter to take it out, drag it to move it.
  let drag = null;
  $('tray').addEventListener('pointerdown', (e) => {
    const el = e.target.closest('.tile');
    if (!el || drag || e.button > 0) return;
    drag = { el, id: el.dataset.tile, pointer: e.pointerId, x: e.clientX, moved: false };
    try { el.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
  });
  $('tray').addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { el } = drag;
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.x) < 7) return;
      drag.moved = true;
      el.getAnimations().forEach(a => a.cancel());
      el.classList.add('is-dragging');
    }
    const centre = el.offsetLeft + el.offsetWidth / 2 + (e.clientX - drag.x);
    const others = [...trayEls.values()].filter(t => t !== el);
    const index = others.filter(t => t.offsetLeft + t.offsetWidth / 2 < centre).length;
    if (index !== state.selection.indexOf(drag.id)) {
      const left = el.offsetLeft;
      state.selection = state.selection.filter(id => id !== drag.id);
      state.selection.splice(index, 0, drag.id);
      renderWord();
      drag.x += el.offsetLeft - left; // its slot moved; keep it under the finger
      Sound.play('lift');
      haptic(4);
    }
    el.style.translate = `${e.clientX - drag.x}px -6px`;
  });
  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { el, id, moved } = drag;
    const from = moved ? el.getBoundingClientRect() : null;
    drag = null;
    el.classList.remove('is-dragging');
    el.style.translate = '';
    if (moved) slideFrom(el, from);
    else if (e.type === 'pointerup') removeAt(state.selection.indexOf(id));
  }
  $('tray').addEventListener('pointerup', endDrag);
  $('tray').addEventListener('pointercancel', endDrag);
  $('tray').addEventListener('click', (e) => {
    const el = e.target.closest('.tile');
    if (el && e.detail === 0) removeAt(state.selection.indexOf(el.dataset.tile));
  });

  $('clearBtn').addEventListener('click', clearWord);

  // Backspace takes off one letter; holding it clears the word too.
  let holdTimer = null;
  onPress($('backspaceBtn').parentElement, '#backspaceBtn', (el, e) => {
    removeAt(state.selection.length - 1);
    clearTimeout(holdTimer);
    if (e.type === 'pointerdown') holdTimer = setTimeout(clearWord, 420);
  });
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => clearTimeout(holdTimer));

  // Looking at the same letters in a new order is half of finding a word.
  $('shuffleBtn').addEventListener('click', () => {
    if (!state.round) return;
    slideTiles(rackEls, () => {
      for (const [source, rack] of [['community', $('communityRack')], ['player', $('ownRack')]]) {
        const old = state.tileOrder[source];
        let next = old;
        while (old.length > 1 && next.join() === old.join()) {
          next = [...old];
          for (let i = next.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [next[i], next[j]] = [next[j], next[i]];
          }
        }
        state.tileOrder[source] = next;
        rack.append(...next.map(i => rackEls.get(`${source}-${i}`)));
      }
    });
    Sound.play('shuffle');
    haptic(8);
  });

  $('rerollBtn').addEventListener('click', () => {
    state.rerollMode = !state.rerollMode;
    haptic(8);
    renderWord();
  });

  async function swapTile(dieIndex) {
    const { roundId } = state.round;
    state.rerollMode = false;
    renderWord();
    const res = await request('player:reroll', { dieIndex });
    const r = state.round;
    if (r?.roundId !== roundId) return; // the round ended meanwhile
    if (!res.ok) {
      toast(res.message || 'Could not swap', 'error');
      return;
    }
    r.dice[dieIndex] = res.newDie;
    r.hasRerolled = true;
    const id = `player-${dieIndex}`;
    state.selection = state.selection.filter(x => x !== id);
    renderRound();
    rackEls.get(id)?.classList.add('flip');
    Sound.play('deal');
    haptic([10, 30, 10]);
  }

  $('submitBtn').addEventListener('click', () => submitWord());

  async function submitWord(tileIds = [...state.selection]) {
    if (!state.round || state.submitting || state.retry) return;
    const { roundId } = state.round;
    state.submitting = true;
    renderWord();
    const res = await request('player:submitWord', { tileIds, roundId });
    state.submitting = false;
    // A snapshot may have replaced the round object while we waited.
    const r = state.round;
    if (r?.roundId !== roundId) return;
    if (res.ok) {
      r.submission = { word: res.word, score: res.score, breakdown: res.breakdown, tileIds: res.tileIds };
      state.rerollMode = false;
      Sound.play('lock');
      haptic([10, 40, 20]);
    } else if (res.offline) {
      state.retry = { tileIds }; // sent again as soon as we're back, see enterRound
    } else {
      Sound.play('nope');
      toast(res.message || 'Could not submit', 'error');
    }
    renderWord();
  }

  // Desktop: type letters, Backspace, Enter.
  document.addEventListener('keydown', (e) => {
    if (state.screen !== 'round' || openSheet || e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
    if (e.key === 'Backspace') { e.preventDefault(); removeAt(state.selection.length - 1); return; }
    if (e.key === 'Enter') {
      if (e.target.closest?.('button')) return; // a focused button keeps its own Enter
      e.preventDefault();
      if (!$('submitBtn').disabled) submitWord();
      return;
    }
    if (e.key === 'Escape') { clearWord(); return; }
    if (!/^[a-z]$/i.test(e.key)) return;
    const letter = e.key.toUpperCase();
    const free = allTileIds().filter(id => !state.selection.includes(id) && String(dieFor(id).letter).toUpperCase().startsWith(letter));
    // Prefer one of your own letters until the word has one.
    const wantOwn = !state.selection.some(id => id.startsWith('player'));
    const pick = free.find(id => id.startsWith('player') === wantOwn) || free[0];
    if (pick) toggleTile(pick);
  });

  // A short message in place of "Round 1 of 10", so news about the clock never
  // covers the letters or the bonus.
  let noteTimer = null;
  function note(text) {
    const el = $('roundLabel');
    el.textContent = text;
    el.classList.add('is-note');
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      clearNote();
      if (state.round) el.textContent = `Round ${state.round.roundNumber} of ${state.round.totalRounds}`;
    }, 2600);
  }
  function clearNote() {
    clearTimeout(noteTimer);
    $('roundLabel').classList.remove('is-note');
  }

  // Smooth local countdown between the server's once-a-second ticks.
  function setTimer(remaining, total) {
    state.timer = { remaining, total: total || state.timer.total || remaining, at: performance.now(), roundId: state.round?.roundId };
    startTimerLoop();
  }
  let timerRaf = null;
  let lastWholeSecond = null;
  function startTimerLoop() {
    if (timerRaf || state.screen !== 'round') return;
    const frame = () => {
      if (state.screen !== 'round') { timerRaf = null; return; }
      const t = state.timer;
      const left = Math.max(0, t.remaining - (performance.now() - t.at) / 1000);
      const whole = Math.ceil(left);
      if (whole !== lastWholeSecond) {
        lastWholeSecond = whole;
        $('timerText').textContent = fmtTime(whole);
        $('timer').classList.toggle('is-low', whole <= 10);
        if (!state.round?.submission) {
          if (whole === 10) haptic(20);
          if (whole <= 5 && whole > 0) Sound.play('tick');
        }
      }
      $('timebarFill').style.transform = `scaleX(${t.total ? Math.min(1, left / t.total) : 0})`;
      $('timebarFill').classList.toggle('is-low', left <= 10);
      timerRaf = requestAnimationFrame(frame);
    };
    timerRaf = requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------------------
  // Results
  // ---------------------------------------------------------------------------
  function enterResults(results, fresh) {
    if (!results) return;
    hideCountdown();
    const sameRound = state.results && state.results.roundId === results.roundId;
    state.results = results;
    state.round = null;
    state.phase = 'results';
    state.selection = [];
    if (!sameRound) state.openDefs = new Set();
    show('results');
    if (fresh && !sameRound) startReveal();
    renderResults();
  }

  // Words are revealed last place first, each better one pushing in at the top,
  // with the winner after a pause. A tap skips to the end. This only decides
  // how many cards from the top are still hidden, so redrawing is always safe.
  let unrevealed = 0;
  let revealTimer = null;
  function startReveal() {
    const count = state.results.results.length;
    if (count > 1 && !reducedMotion() && !document.hidden) {
      unrevealed = count;
      revealTimer = setTimeout(revealNext, 250);
    } else {
      endReveal();
    }
  }
  function revealNext() {
    const cards = [...$('resultList').children];
    const card = cards[--unrevealed];
    if (!card) return endReveal();
    slideTiles([...cards.slice(unrevealed + 1).entries()], () => { card.hidden = false; });
    card.classList.add('is-new');
    countUp(card.querySelector('.result-score'));
    if (!unrevealed) return endReveal();
    Sound.play('place', cards.length - unrevealed);
    haptic(8);
    const step = Math.min(600, 2400 / cards.length);
    revealTimer = setTimeout(revealNext, unrevealed === 1 ? step + 350 : step);
  }
  function stopReveal() {
    clearTimeout(revealTimer);
    unrevealed = 0;
  }
  function endReveal() {
    stopReveal();
    const { results } = state.results;
    const won = results.length > 1 && results.find(r => r.visibleId === state.you?.visibleId)?.place === 1;
    Sound.play(won ? 'win' : 'reveal');
    if (won) haptic([20, 60, 20, 60, 40]);
    renderResultsHead();
    renderResultsFooter();
    $('resultsTitle').animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], reducedMotion() ? 0 : 250);
  }
  function skipReveal() {
    if (!unrevealed) return;
    endReveal();
    renderResultList();
  }
  $('screen-results').querySelector('.scroll').addEventListener('click', skipReveal);
  $('skipBtn').addEventListener('click', skipReveal);

  function countUp(el) {
    if (!el) return;
    const text = el.textContent;
    const start = performance.now();
    const tick = (now) => {
      const k = Math.min(1, Math.max(0, now - start) / 450);
      el.textContent = k < 1 ? Math.round(Number(text) * (1 - (1 - k) ** 2)) : text;
      if (k < 1 && el.isConnected) requestAnimationFrame(tick);
    };
    tick(start);
  }

  function miniTiles(tiles, word) {
    if (tiles && tiles.length) {
      return `<span class="word-tiles">${tiles.map(t => `<span class="wt ${t.own ? 'wt-own' : ''} ${t.boosted ? 'wt-boost' : ''} ${t.letter.length > 1 ? 'wt-qu' : ''}">${esc(t.letter)}<sub>${t.points}</sub></span>`).join('')}</span>`;
    }
    return `<span class="word-plain">${esc(word || '')}</span>`;
  }

  const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th')}`;
  // The first thing everyone wants to know: how did I do?
  function resultHeadline(res) {
    const mine = res.results.find(r => r.visibleId === state.you?.visibleId);
    if (!mine || res.results.length < 2) return `Round ${res.roundNumber} results`;
    if (!mine.place) return 'No word this round';
    const tied = res.results.filter(r => r.place === mine.place).length > 1;
    if (mine.place === 1 && !tied) return `You won the round! +${fmtPts(mine.pointsEarned)}`;
    return `${tied ? 'You tied for' : 'You came'} ${ordinal(mine.place)} · +${fmtPts(mine.pointsEarned)}`;
  }

  function renderResultsHead() {
    const res = state.results;
    $('screen-results').classList.toggle('is-revealing', unrevealed > 0);
    $('resultsTitle').textContent = unrevealed ? 'The words are in…' : resultHeadline(res);
    $('resultsSub').textContent = res.isLastRound ? 'Last round' : `Round ${res.roundNumber} of ${res.totalRounds}`;
  }

  function renderResults() {
    const res = state.results;
    renderResultsHead();

    const mod = res.modifier;
    const modLetter = mod ? res.communityDice?.[mod.dieIndex]?.letter : '';
    const desc = Scoring.describeModifier(mod, modLetter);
    $('resultsHand').innerHTML = `
      <div class="hand-tiles">${(res.communityDice || []).map((d, i) => `<span class="wt ${mod && i === mod.dieIndex ? 'wt-mod' : ''}" ${mod && i === mod.dieIndex ? `style="--mod:${esc(mod.color)}"` : ''}>${esc(d.letter)}<sub>${d.points}</sub></span>`).join('')}</div>
      ${desc ? `<div class="hand-mod"><span class="modifier-badge sm" style="${modStyle(mod)}">${esc(Scoring.modifierBadge(mod))}</span> ${esc(desc.condition)}${mod.multiplier > 1 ? `: ${esc(desc.effect)}` : ''}</div>` : ''}`;

    renderResultList();
    renderFunFact();
    renderStandings($('standings'), res.standings, true);
    $('standingsNote').textContent = 'total points';
    renderResultsFooter();
  }

  function renderResultList() {
    const res = state.results;
    if (!res) return;
    const defs = new Map((res.definitions || []).map(d => [d.visibleId, d]));
    $('resultList').innerHTML = res.results.map((r, i) => {
      const isMe = r.visibleId === state.you?.visibleId;
      const p = { name: r.name, isBot: r.isBot, colorIndex: r.colorIndex };
      const best = !r.bestWord ? ''
        : !r.word ? `Best was <b>${esc(r.bestWord)}</b> ${r.bestScore}`
          : r.bestPercent === 100 ? '<span class="opt-perfect">💯 Best possible word</span>'
            : `<i class="opt-bar"><i style="width:${r.bestPercent || 0}%"></i></i><span>${r.bestPercent ?? 0}% of best · <b>${esc(r.bestWord)}</b> ${r.bestScore}</span>`;
      const def = defs.get(r.visibleId);
      let defHtml = '<div class="def-loading">Looking up definitions…</div>';
      if (def) {
        const parts = [];
        if (def.submittedDef && r.word) parts.push(`<div><b>${esc(r.word)}</b> ${esc(def.submittedDef)}</div>`);
        if (def.optimalDef && r.bestWord && r.bestWord !== r.word) parts.push(`<div><b>${esc(r.bestWord)}</b> ${esc(def.optimalDef)}</div>`);
        if (def.sentence) parts.push(`<div class="def-sentence">${md(def.sentence)}</div>`);
        defHtml = parts.join('');
      }
      return `
        <li class="result ${r.place === 1 ? 'is-first' : ''} ${isMe ? 'is-me' : ''}" ${i < unrevealed ? 'hidden' : ''}>
          <div class="result-place">${medal(r.place)}</div>
          <div class="result-main">
            <div class="result-who">${avatar(p, 'avatar-sm')}<span class="result-name">${esc(displayName(p))}${isMe ? ' <span class="you">(you)</span>' : ''}</span>
              ${r.word ? `<span class="result-earned">+${fmtPts(r.pointsEarned)} <small>to total</small></span>` : '<span class="no-word">No word</span>'}</div>
            ${r.word ? `<div class="result-word">${miniTiles(r.tiles, r.word)}<span class="result-score">${r.score}</span></div>` : ''}
            ${r.autoSubmitted ? '<div class="auto-note">⏱ Counted at the buzzer</div>' : ''}
            ${best ? `<details class="result-def" data-def="${esc(r.visibleId)}" ${state.openDefs.has(r.visibleId) ? 'open' : ''}><summary aria-label="Definitions">${best}</summary>${defHtml}</details>` : ''}
          </div>
        </li>`;
    }).join('');
  }
  $('resultList').addEventListener('toggle', (e) => {
    const d = e.target.closest('[data-def]');
    if (!d) return;
    if (d.open) state.openDefs.add(d.dataset.def); else state.openDefs.delete(d.dataset.def);
  }, true);

  function renderFunFact() {
    const res = state.results;
    if (!res) return;
    const ff = res.funFact || { status: 'none' };
    const img = res.image || { status: 'none' };
    const el = $('funfact');
    if (ff.status === 'none' || ff.status === 'failed') {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const text = ff.status === 'pending'
      ? '<div class="skeleton-lines"><i></i><i></i><i class="short"></i></div>'
      : `<p class="funfact-text">${md(ff.text)}</p>`;
    let image = '';
    if (img.status === 'pending') image = '<div class="funfact-img is-loading"><span>Painting a picture…</span></div>';
    else if (img.status === 'done' && img.url) {
      image = `<figure class="funfact-img"><img src="${esc(img.url)}" alt="Illustration of the fun fact" decoding="async" onload="this.classList.add('loaded')"></figure>`;
    }
    const sig = `${ff.status}|${ff.text}|${img.status}|${img.url}`;
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    el.innerHTML = `<div class="eyebrow">💡 Fun fact</div>${text}${image}`;
  }

  function renderStandings(container, standings, showMovement) {
    container.innerHTML = (standings || []).map(s => {
      const isMe = s.visibleId === state.you?.visibleId;
      let move = '';
      if (showMovement && s.previousRank && s.previousRank !== s.rank) {
        const up = s.previousRank > s.rank;
        move = `<span class="move ${up ? 'up' : 'down'}">${up ? '▲' : '▼'}${Math.abs(s.previousRank - s.rank)}</span>`;
      }
      return `
        <li class="standing ${s.rank === 1 ? 'is-leader' : ''} ${isMe ? 'is-me' : ''}">
          <span class="standing-rank">${s.rank}</span>
          ${avatar(s, 'avatar-sm')}
          <span class="standing-name">${esc(displayName(s))}${isMe ? ' <span class="you">(you)</span>' : ''}${move}</span>
          <span class="standing-avg" title="Average share of the best possible word">${typeof s.avgOptimal === 'number' ? `avg ${s.avgOptimal}% of best` : ''}</span>
          <span class="standing-pts">${fmtPts(s.totalPoints)}</span>
        </li>`;
    }).join('');
  }

  // Everyone but the host can say they're ready. Once they all are, the server
  // moves on by itself after a few seconds, or as soon as the host taps.
  let autoNextAt = null;
  let autoNextTick = null;
  function setAutoNext(ms) {
    autoNextAt = typeof ms === 'number' ? performance.now() + ms : null;
    clearInterval(autoNextTick);
    if (autoNextAt) autoNextTick = setInterval(renderResultsFooter, 500);
  }

  function renderResultsFooter() {
    const res = state.results;
    if (!res || !state.lobby) { clearInterval(autoNextTick); return; }
    const host = isHost();
    const next = res.isLastRound ? 'final results' : `round ${res.roundNumber + 1}`;
    const secs = autoNextAt ? Math.max(1, Math.ceil((autoNextAt - performance.now()) / 1000)) : null;
    const guests = state.lobby.players.filter(p => !p.isBot && p.visibleId !== state.lobby.hostId && p.connection === 'online');
    const ready = guests.filter(p => p.ready).length;
    const iAmReady = !!me()?.ready;

    // Until the winner is up, the button is only "Skip": it sits where Submit
    // just was, and a double tap there mustn't start the next round.
    $('skipBtn').hidden = !unrevealed;
    $('nextBtn').hidden = !host || unrevealed > 0;
    $('nextBtn').textContent = res.isLastRound ? '🏆 See final results' : `Start ${next}`;
    $('readyBtn').hidden = host || unrevealed > 0;
    $('readyBtn').textContent = iAmReady ? '✓ Ready' : `Ready for ${next}`;
    $('readyBtn').classList.toggle('is-locked', iAmReady);
    $('readyBtn').setAttribute('aria-pressed', String(iAmReady));

    const count = ready ? `${ready} of ${guests.length} ready` : '';
    let status = '';
    if (secs) status = `Everyone's ready. ${res.isLastRound ? 'Final results' : `Round ${res.roundNumber + 1}`} in ${secs}…`;
    else if (host) status = count;
    else if (hostPlayer()?.connection !== 'online') status = hostWaitHTML('');
    else if (iAmReady) status = guests.length > 1 && ready < guests.length ? count : `Waiting for <b>${esc(displayName(hostPlayer()))}</b>`;
    $('readyStatus').hidden = !status;
    $('readyStatus').innerHTML = status;
  }

  $('readyBtn').addEventListener('click', async () => {
    const mine = me();
    if (!state.results || !mine) return;
    mine.ready = !mine.ready; // show it now; the server's list confirms it
    haptic(10);
    if (mine.ready) Sound.play('lock');
    renderResultsFooter();
    const res = await request('player:ready', { ready: mine.ready, roundId: state.results.roundId });
    if (res.offline) toast(res.message, 'error');
  });

  $('nextBtn').addEventListener('click', async () => {
    const res = state.results;
    if (!res) return;
    $('nextBtn').disabled = true;
    const reply = res.isLastRound
      ? await request('game:viewFinalResults')
      : await request('game:nextRound', { fromRound: res.roundNumber });
    $('nextBtn').disabled = false;
    if (!reply.ok && reply.message) toast(reply.message, 'error');
  });

  // ---------------------------------------------------------------------------
  // Final results
  // ---------------------------------------------------------------------------
  function enterFinal(final) {
    if (!final) return;
    hideCountdown();
    state.final = final;
    state.results = null;
    state.round = null;
    state.phase = 'final';
    const key = `${state.lobby?.code}:${final.roundHistory?.length}:${final.standings?.map(s => s.totalPoints).join(',')}`;
    const first = state.confettiFor !== key;
    state.confettiFor = key;
    // The podium fills from third place up (app.css has the matching delays).
    const build = first && final.standings.length > 1 && !reducedMotion();
    $('screen-final').classList.toggle('is-new', build);
    show('final');
    renderFinal();
    if (first) {
      setTimeout(() => {
        if (state.phase !== 'final') return;
        confetti();
        Sound.play('win');
        if (final.winners?.some(w => w.visibleId === state.you?.visibleId)) haptic([30, 60, 30, 60, 80]);
      }, build ? 1300 : 0);
    }
  }

  function renderFinal() {
    const f = state.final;
    $('finalSub').textContent = `${plural(f.totalRounds, 'round')} · ${plural(f.standings.length, 'player')}`;
    const mine = f.standings.find(s => s.visibleId === state.you?.visibleId);
    $('finalTitle').textContent = !mine || f.standings.length < 2 ? 'Final results'
      : f.winners.some(w => w.visibleId === mine.visibleId) ? (f.winners.length > 1 ? 'You tied for the win!' : 'You won!')
        : `You came ${ordinal(mine.rank)} of ${f.standings.length}`;

    // Podium: up to three places, winner in the middle.
    const top = f.standings.slice(0, 3);
    const order = top.length === 3 ? [top[1], top[0], top[2]] : top.length === 2 ? [top[1], top[0]] : top;
    const tie = f.winners.length > 1;
    $('podium').innerHTML = `
      <div class="podium-title">${tie ? `It's a tie!` : `${esc(displayName(f.winners[0]))} wins!`}</div>
      <div class="podium-row">${order.map(s => `
        <div class="podium-col rank-${s.rank}">
          ${s.rank === 1 ? '<div class="podium-crown">👑</div>' : ''}
          ${avatar(s, 'avatar-lg')}
          <div class="podium-name">${esc(displayName(s))}</div>
          <div class="podium-pts">${fmtPts(s.totalPoints)} pts</div>
          <div class="podium-block">${s.rank}</div>
        </div>`).join('')}</div>`;

    // Highlights
    const entries = f.standings.map(s => ({ s, st: f.stats?.[s.visibleId] || {} }));
    const best = entries.filter(e => e.st.bestWord).sort((a, b) => b.st.bestWord.score - a.st.bestWord.score)[0];
    const wins = entries.filter(e => e.st.roundsWon).sort((a, b) => b.st.roundsWon - a.st.roundsWon)[0];
    const perfect = entries.filter(e => e.st.perfectRounds).sort((a, b) => b.st.perfectRounds - a.st.perfectRounds)[0];
    const sharp = entries.filter(e => typeof e.s.avgOptimal === 'number').sort((a, b) => b.s.avgOptimal - a.s.avgOptimal)[0];
    const cards = [];
    if (best) cards.push(`<div class="hl"><div class="eyebrow">Word of the game</div><div class="hl-big">${esc(best.st.bestWord.word)}</div><div class="hl-sub">${best.st.bestWord.score} pts · ${esc(displayName(best.s))} · round ${best.st.bestWord.roundNumber}</div></div>`);
    if (wins) cards.push(`<div class="hl"><div class="eyebrow">Most rounds won</div><div class="hl-big">${wins.st.roundsWon}</div><div class="hl-sub">${esc(displayName(wins.s))}</div></div>`);
    if (perfect) cards.push(`<div class="hl"><div class="eyebrow">💯 Perfect rounds</div><div class="hl-big">${perfect.st.perfectRounds}</div><div class="hl-sub">${esc(displayName(perfect.s))}</div></div>`);
    if (sharp) cards.push(`<div class="hl"><div class="eyebrow">Sharpest eye</div><div class="hl-big">${sharp.s.avgOptimal}%</div><div class="hl-sub">${esc(displayName(sharp.s))} · avg of best word</div></div>`);
    $('highlights').innerHTML = cards.join('');

    renderStandings($('finalStandings'), f.standings, false);

    $('history').innerHTML = (f.roundHistory || []).map(round => {
      const sorted = [...round.results].sort((a, b) => (a.place || 99) - (b.place || 99));
      const winner = sorted[0];
      const mod = round.modifier;
      const modLetter = mod ? round.communityDice?.[mod.dieIndex] : '';
      const desc = Scoring.describeModifier(mod, modLetter);
      return `
        <details class="h-round">
          <summary><span class="h-num">R${round.roundNumber}</span><span class="h-win">${winner?.word ? `${esc(winner.word)} <span class="muted">· ${esc(displayName(winner))} · ${winner.score}</span>` : '<span class="muted">No words</span>'}</span></summary>
          <div class="h-body">
            <div class="hand-tiles sm">${(round.communityDice || []).map((l, i) => `<span class="wt ${mod && i === mod.dieIndex ? 'wt-mod' : ''}" ${mod && i === mod.dieIndex ? `style="--mod:${esc(mod.color)}"` : ''}>${esc(l)}</span>`).join('')}</div>
            ${desc ? `<div class="hand-mod small"><span class="modifier-badge sm" style="${modStyle(mod)}">${esc(Scoring.modifierBadge(mod))}</span> ${esc(desc.condition)}${mod.multiplier > 1 ? `: ${esc(desc.effect)}` : ''}</div>` : ''}
            <ol class="h-rows">${sorted.map(r => `
              <li><span class="h-place">${medal(r.place)}</span><span class="h-name">${esc(displayName(r))}</span>
                <span class="h-word">${r.word ? esc(r.word) : '<span class="muted">—</span>'}</span>
                <span class="h-score">${r.word ? r.score : ''}</span>
                <span class="h-earned">${r.pointsEarned ? `+${fmtPts(r.pointsEarned)}` : ''}</span>
                ${r.bestWord ? `<span class="h-opt">${r.bestPercent === 100 ? '💯' : `${r.bestPercent ?? 0}%`} · best ${esc(r.bestWord)} ${r.bestScore}</span>` : ''}
              </li>`).join('')}</ol>
            ${round.funFact ? `<p class="h-fact">💡 ${md(round.funFact)}</p>` : ''}
            ${round.funFactImage ? `<img class="h-img" src="${esc(round.funFactImage)}" alt="Round ${round.roundNumber} illustration" loading="lazy" decoding="async">` : ''}
          </div>
        </details>`;
    }).join('') || '<p class="muted">No rounds played.</p>';

    renderFinalFooter();
  }

  function renderFinalFooter() {
    if (!state.final) return;
    const host = isHost();
    $('playAgainBtn').hidden = !host;
    $('finalWait').hidden = host;
    $('finalWait').innerHTML = hostWaitHTML('start a new game');
  }

  $('playAgainBtn').addEventListener('click', async () => {
    $('playAgainBtn').disabled = true;
    const res = await request('game:playAgain');
    $('playAgainBtn').disabled = false;
    if (!res.ok && res.message) toast(res.message, 'error');
  });

  function confetti() {
    if (reducedMotion()) return;
    const colors = ['#ffcf4a', '#fbf3e0', '#4ade80', '#60a5fa', '#f472b6', '#f97316'];
    const layer = document.createElement('div');
    layer.className = 'confetti';
    for (let i = 0; i < 90; i++) {
      const piece = document.createElement('i');
      piece.style.left = `${Math.random() * 100}%`;
      piece.style.background = colors[i % colors.length];
      piece.style.animationDelay = `${Math.random() * 0.6}s`;
      piece.style.animationDuration = `${2.2 + Math.random() * 1.6}s`;
      piece.style.setProperty('--drift', `${(Math.random() - 0.5) * 160}px`);
      piece.style.setProperty('--spin', `${(Math.random() - 0.5) * 1080}deg`);
      layer.appendChild(piece);
    }
    document.body.appendChild(layer);
    setTimeout(() => layer.remove(), 4500);
  }

  // ---------------------------------------------------------------------------
  // Menu
  // ---------------------------------------------------------------------------
  function renderMenu() {
    const inGame = !!state.lobby;
    const host = isHost();
    const playing = state.lobby?.status === 'playing';
    $('menuCode').textContent = inGame ? `· ${state.lobby.code}` : '';
    const items = [];
    if (inGame) items.push(['share', '📨', 'Invite friends']);
    items.push(['rules', '📖', 'How to play']);
    items.push(['sound', Sound.enabled ? '🔊' : '🔇', `Sound: ${Sound.enabled ? 'on' : 'off'}`]);
    if (inGame) items.push(['reconnect', '🔄', 'Connection trouble? Refresh']);
    if (host && playing) items.push(['end', '⏹', 'End game for everyone', 'danger']);
    if (inGame) items.push(['leave', '🚪', 'Leave game', 'danger']);
    $('menuItems').innerHTML = items.map(([id, icon, label, cls]) =>
      `<button class="menu-item ${cls || ''}" data-menu="${id}"><span>${icon}</span>${esc(label)}</button>`).join('');
  }

  // Leaving works at once, whatever the connection is doing: if the server
  // didn't hear it, it's told again when we reconnect.
  let leaving = null;
  function sendLeave() {
    const seat = leaving;
    if (!seat || !socket.connected) return;
    socket.timeout(3000).emit('lobby:leave', seat, (err) => {
      if (!err && leaving === seat) leaving = null;
      else if (err) reconnect();
    });
  }

  $('menuItems').addEventListener('click', async (e) => {
    const item = e.target.closest('[data-menu]');
    if (!item) return;
    const action = item.dataset.menu;
    if (action === 'rules') { openSheetNamed('rules'); return; }
    if (action === 'sound') {
      Sound.enabled = !Sound.enabled;
      Sound.play('lock');
      renderMenu();
      return;
    }
    closeSheets();
    if (action === 'share') shareInvite();
    if (action === 'reconnect') {
      reconnect();
      toast('Refreshing connection…');
    }
    if (action === 'end') {
      if (!await askConfirm('End the game for everyone?', 'Scores are lost and everyone goes back to the lobby.', 'End game')) return;
      const res = await request('game:endEarly');
      if (!res.ok && res.message) toast(res.message, 'error');
    }
    if (action === 'leave') {
      const cost = state.lobby?.status === 'playing' ? 'Your score is lost if you leave.' : 'You can come back with the invite link.';
      if (!await askConfirm('Leave this game?', cost, 'Leave')) return;
      const s = state.session;
      leaving = s && { code: s.lobbyCode, existingId: s.visibleId, token: s.token };
      sendLeave();
      clearSession();
      setUrl(null);
      enterHome();
    }
  });

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  $('nameInput').value = savedName();
  if (!state.session && localStorage.getItem('scrabbleHoldem_session')) {
    // Sessions from before the redesign can't rejoin (no token); start fresh.
    try { localStorage.removeItem('scrabbleHoldem_session'); } catch { /* ignore */ }
  }
  const startCode = urlCode();
  if (startCode && state.session && state.session.lobbyCode !== startCode) {
    // Opened a link to a different game than the one we were in.
    clearSession();
  }
  setTimeout(() => {
    if (state.screen === 'boot' && !socket.connected) {
      $('bootText').textContent = 'Waking up the server… this can take up to a minute.';
    }
  }, 2500);
  // Warm the dictionary early so the first word validates instantly.
  if ('requestIdleCallback' in window) requestIdleCallback(() => loadDictionary(), { timeout: 4000 });
  else setTimeout(loadDictionary, 1500);
})();
