// Scrabble Hold'em — player client.
//
// The server owns all game state. Whenever this page (re)connects, wakes up or
// suspects its connection, it asks for a snapshot (`session`) and redraws the
// right screen from it, so a phone that slept, switched apps or reloaded
// always lands back in the game where everyone else is.
/* global io, Scoring */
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
    rerollMode: false,
    submitting: false,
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
  function openSheetNamed(name) {
    closeSheets();
    if (name === 'menu') renderMenu();
    if (name === 'bots') renderBotLevels();
    const sheet = $(`sheet-${name}`);
    if (!sheet) return;
    $('sheetBackdrop').hidden = false;
    sheet.hidden = false;
    requestAnimationFrame(() => {
      $('sheetBackdrop').classList.add('open');
      sheet.classList.add('open');
    });
    openSheet = sheet;
  }
  function closeSheets() {
    if (!openSheet) return;
    const sheet = openSheet;
    openSheet = null;
    sheet.classList.remove('open');
    $('sheetBackdrop').classList.remove('open');
    setTimeout(() => {
      if (openSheet !== sheet) sheet.hidden = true;
      if (!openSheet) $('sheetBackdrop').hidden = true;
    }, 220);
  }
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

  // Rejoin our seat if this tab has one for the lobby in the URL.
  function rejoin() {
    const code = urlCode();
    const s = state.session;
    if (s && s.token && (!code || code === s.lobbyCode)) {
      state.rejoinViaLink = !!code;
      socket.emit('lobby:join', { code: s.lobbyCode, existingId: s.visibleId, token: s.token, rejoinOnly: true });
      return true;
    }
    return false;
  }

  socket.on('connect', () => {
    everConnected = true;
    setConnection(true);
    if (!rejoin() && state.screen === 'boot') enterHome();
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
  // long since dropped it. Ask for a snapshot; no answer means it's dead.
  let checking = false;
  function checkConnection() {
    if (!state.session || checking) return;
    if (!socket.connected) {
      socket.connect();
      return;
    }
    checking = true;
    socket.timeout(3000).emit('lobby:sync', {}, (err) => {
      checking = false;
      if (err) {
        setConnection(false);
        socket.disconnect();
        socket.connect();
      }
    });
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
        resolve({ ok: false, message: 'Not connected — reconnecting…' });
        return;
      }
      socket.timeout(timeout).emit(event, data, (err, res) => {
        if (err) {
          checkConnection();
          resolve({ ok: false, message: 'No answer from the server — retrying…' });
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
    $('takeover').hidden = false;
  });
  $('takeoverBtn').addEventListener('click', () => {
    $('takeover').hidden = true;
    if (!socket.connected) socket.connect();
    else rejoin();
  });

  socket.on('session:lost', () => {
    if (!rejoin()) enterHome();
  });

  socket.on('lobby:error', (err) => {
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
    if (state.you) state.you.isHost = data.hostId === state.you.visibleId;
    if (state.screen === 'lobby') renderLobby();
    if (state.screen === 'round') renderRoundPlayers();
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
    toast(isMe ? `⚡ You locked in, clock halved to ${fmtTime(remaining)}` : `⚡ ${playerName} locked in, clock halved`, 'flash');
    const t = $('timer');
    t.classList.remove('halved');
    void t.offsetWidth;
    t.classList.add('halved');
    if (!isMe) haptic([12, 40, 12]);
  });

  socket.on('game:roundResults', (results) => enterResults(results));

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
    state.pendingJoin = null;
    setBusy(false);
    $('takeover').hidden = true;
    state.you = snap.you;
    state.lobby = snap.lobby;
    state.bootId = snap.bootId;
    state.phase = snap.phase;
    saveSession({ lobbyCode: snap.lobby.code, visibleId: snap.you.visibleId, token: snap.you.token, name: snap.you.name, bootId: snap.bootId });
    rememberName(snap.you.name);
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
        enterResults(snap.results);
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
      .catch(() => { dictPromise = null; });
    return dictPromise;
  }

  // ---------------------------------------------------------------------------
  // Home: create or join
  // ---------------------------------------------------------------------------
  function setBusy(busy) {
    for (const id of ['createBtn', 'joinBtn', 'joinLinkBtn']) $(id).disabled = busy;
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
    if (code && !$('nameInput').value) $('nameInput').focus();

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
          <p class="muted small">${esc(where)}</p>`;
      } catch {
        /* offline; the join attempt will report */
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

  function readName() {
    const name = $('nameInput').value.trim();
    if (!name) {
      showFormError('Pick a name first.');
      $('nameInput').focus();
      return null;
    }
    rememberName(name);
    return name;
  }

  function joinGame(code) {
    const name = readName();
    if (!name) return;
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      showFormError('Game codes are 4 letters.');
      $('codeInput').focus();
      return;
    }
    showFormError('');
    setBusy(true);
    state.pendingJoin = code;
    const s = state.session;
    if (s && s.lobbyCode === code && s.token) {
      socket.emit('lobby:join', { code, name, existingId: s.visibleId, token: s.token });
    } else {
      socket.emit('lobby:join', { code, name });
    }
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
    const name = readName();
    if (!name) return;
    showFormError('');
    setBusy(true);
    state.pendingJoin = 'create';
    socket.emit('lobby:create', { name });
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
      if (!p.isBot && !confirm(`Remove ${p.name} from the game?`)) return;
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
  function enterRound(round, fresh) {
    if (!round) return;
    hideCountdown();
    const sameRound = state.round && state.round.roundId === round.roundId;
    state.round = round;
    state.results = null;
    state.phase = 'round';
    if (!sameRound) {
      state.selection = round.submission ? [...round.submission.tileIds] : [];
      state.rerollMode = false;
      state.submitting = false;
    } else {
      const valid = new Set(allTileIds());
      state.selection = state.selection.filter(id => valid.has(id));
    }
    setTimer(round.timerRemaining, round.timerTotal);
    renderRound();
    show('round');
    if (fresh && !sameRound) haptic(15);
  }

  function allTileIds() {
    const r = state.round;
    return [...r.communityDice.map((_, i) => `community-${i}`), ...r.dice.map((_, i) => `player-${i}`)];
  }

  function selectedTiles() {
    return Scoring.tilesFromIds(state.selection, state.round.communityDice, state.round.dice, state.round.modifier) || [];
  }

  function tileHTML(id, die, { used = false, mod = null, own = false, swappable = false } = {}) {
    const letter = String(die.letter);
    return `<button class="tile ${own ? 'tile-own' : ''} ${used ? 'is-used' : ''} ${mod ? 'tile-mod' : ''} ${swappable ? 'is-swappable' : ''} ${letter.length > 1 ? 'tile-qu' : ''}"
      data-tile="${id}" ${mod ? `style="--mod:${esc(mod.color)}"` : ''} aria-label="${esc(letter)}, ${die.points} point${die.points === 1 ? '' : 's'}${used ? ', in your word' : ''}" ${used && !swappable ? 'aria-pressed="true"' : ''}>
      <span class="tile-letter">${esc(letter)}</span><span class="tile-pts">${die.points}</span>
      ${mod ? `<span class="tile-flag">${esc(mod.shortName)}</span>` : ''}
    </button>`;
  }

  function renderRound() {
    const r = state.round;
    $('roundLabel').textContent = `Round ${r.roundNumber} of ${r.totalRounds}`;
    renderRoundPlayers();

    const mod = r.modifier;
    const modLetter = mod ? r.communityDice[mod.dieIndex]?.letter : '';
    const desc = Scoring.describeModifier(mod, modLetter);
    $('modifier').style.setProperty('--mod', mod?.color || '#d4af37');
    $('modifierBadge').textContent = mod?.shortName || '';
    $('modifierCond').textContent = desc ? `${desc.condition}` : '';
    $('modifierEffect').textContent = desc ? desc.effect : '';
    $('modifier').title = mod ? `${mod.name}: ${mod.desc}` : '';

    renderRacks();
    renderWord();
  }

  function renderRoundPlayers() {
    if (!state.round || !state.lobby) return;
    $('roundPlayers').innerHTML = state.lobby.players.map(p => `
      <span class="mini ${p.hasSubmitted ? 'is-done' : ''} ${p.connection !== 'online' ? 'is-away' : ''}" title="${esc(displayName(p))}${p.hasSubmitted ? ' · locked in' : ''}">
        ${avatar(p, 'avatar-sm')}${p.hasSubmitted ? '<i class="mini-check">✓</i>' : ''}
      </span>`).join('');
  }

  function renderRacks() {
    const r = state.round;
    const sel = new Set(state.selection);
    const mod = r.modifier;
    $('communityRack').innerHTML = r.communityDice.map((die, i) => {
      const id = `community-${i}`;
      return tileHTML(id, die, { used: sel.has(id), mod: mod && mod.dieIndex === i ? mod : null });
    }).join('');
    const canSwap = state.rerollMode;
    $('ownRack').innerHTML = r.dice.map((die, i) => {
      const id = `player-${i}`;
      return tileHTML(id, die, { used: sel.has(id), own: true, swappable: canSwap });
    }).join('');

    const rerollAvailable = !r.hasRerolled && !r.submission;
    const btn = $('rerollBtn');
    btn.hidden = !rerollAvailable;
    btn.textContent = state.rerollMode ? 'Cancel swap' : '↻ Swap one';
    btn.classList.toggle('is-active', state.rerollMode);
    $('ownRack').classList.toggle('is-swapping', state.rerollMode);
  }

  function renderWord() {
    const r = state.round;
    if (!r) return;
    const tiles = selectedTiles();
    const word = tiles.map(t => t.letter).join('').toUpperCase();
    const scored = Scoring.scoreTiles(tiles, r.modifier);
    const usesOwn = tiles.some(t => t.source === 'player');

    // Word tray
    if (!tiles.length) {
      $('tray').innerHTML = `<span class="tray-hint">${state.rerollMode ? 'Tap one of your letters to swap it' : 'Tap letters to spell a word'}</span>`;
    } else {
      $('tray').innerHTML = tiles.map((t, i) => {
        const l = scored.letters[i];
        return `<button class="tile tile-sm ${t.source === 'player' ? 'tile-own' : ''} ${t.isModifier ? 'tile-mod' : ''} ${l.boosted ? 'is-boosted' : ''} ${t.letter.length > 1 ? 'tile-qu' : ''}"
          data-tray="${i}" ${t.isModifier ? `style="--mod:${esc(r.modifier.color)}"` : ''} aria-label="Remove ${esc(t.letter)}">
          <span class="tile-letter">${esc(t.letter)}</span><span class="tile-pts">${l.points}</span></button>`;
      }).join('');
      const last = $('tray').lastElementChild;
      if (last && lastAdded === state.selection.length) last.classList.add('enter');
    }
    lastAdded = null;

    // Validity
    const submission = r.submission;
    const sameAsSubmitted = submission && submission.tileIds.join(',') === state.selection.join(',');
    let chip = '';
    let chipClass = '';
    let valid = false;
    if (tiles.length === 1) { chip = 'Keep going'; chipClass = 'muted'; }
    else if (tiles.length >= 2) {
      if (!usesOwn) { chip = 'Use one of your letters'; chipClass = 'warn'; }
      else if (!state.dict) { chip = 'Checking…'; chipClass = 'muted'; valid = true; }
      else if (state.dict.has(word)) { chip = sameAsSubmitted ? '✓ Locked in' : '✓ Valid word'; chipClass = 'ok'; valid = true; }
      else { chip = 'Not a word'; chipClass = 'bad'; }
    }
    $('wordChip').textContent = chip;
    $('wordChip').className = `chip ${chipClass}`;
    $('wordChip').hidden = !chip;
    $('scoreValue').textContent = tiles.length ? scored.score : '';
    $('scoreValue').classList.toggle('is-empty', !tiles.length);
    $('scoreValue').classList.toggle('is-invalid', tiles.length > 0 && !valid);

    // Bonus status
    const modStatus = $('modStatus');
    if (scored.modifierUsed) {
      modStatus.textContent = `${scored.modifierApplies ? '★' : '✗'} ${scored.status}`;
      modStatus.className = `mod-status ${scored.modifierApplies ? 'ok' : 'miss'}`;
    } else if (tiles.length && r.modifier) {
      modStatus.textContent = `Bonus letter ${r.communityDice[r.modifier.dieIndex]?.letter} not used`;
      modStatus.className = 'mod-status idle';
    } else {
      modStatus.textContent = '';
      modStatus.className = 'mod-status';
    }

    // Submit button
    const btn = $('submitBtn');
    btn.classList.toggle('is-locked', !!sameAsSubmitted);
    if (state.submitting) {
      btn.disabled = true;
      btn.textContent = 'Submitting…';
    } else if (sameAsSubmitted) {
      btn.disabled = true;
      btn.textContent = `✓ Locked in · ${submission.score} pts`;
    } else if (tiles.length >= 2 && usesOwn && valid) {
      btn.disabled = false;
      btn.textContent = submission ? `Change to ${word} · ${scored.score}` : `Submit ${word} · ${scored.score}`;
    } else {
      btn.disabled = true;
      btn.textContent = submission ? `Locked in: ${submission.word} · ${submission.score}` : 'Submit word';
    }
    $('backspaceBtn').disabled = !tiles.length;
    syncDraft();
  }

  // Tell the server what we're spelling, so a valid word still counts if the
  // clock runs out before we press Submit.
  let draftTimer = null;
  let lastDraft = '';
  function syncDraft() {
    const r = state.round;
    if (!r || r.submission) return;
    const key = `${r.roundId}:${state.selection.join(',')}`;
    if (key === lastDraft) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      lastDraft = key;
      if (state.round === r && socket.connected) socket.emit('player:draft', { roundId: r.roundId, tileIds: [...state.selection] });
    }, 250);
  }

  let lastAdded = null;
  function toggleTile(id) {
    const idx = state.selection.indexOf(id);
    if (idx >= 0) {
      state.selection.splice(idx, 1);
    } else {
      state.selection.push(id);
      lastAdded = state.selection.length;
    }
    haptic(6);
    renderRacks();
    renderWord();
  }

  $('communityRack').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-tile]');
    if (tile && !state.rerollMode) toggleTile(tile.dataset.tile);
  });
  $('ownRack').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-tile]');
    if (!tile) return;
    if (state.rerollMode) swapTile(Number(tile.dataset.tile.split('-')[1]));
    else toggleTile(tile.dataset.tile);
  });
  $('tray').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tray]');
    if (!t) return;
    state.selection.splice(Number(t.dataset.tray), 1);
    haptic(6);
    renderRacks();
    renderWord();
  });
  $('backspaceBtn').addEventListener('click', () => {
    if (!state.selection.length) return;
    state.selection.pop();
    haptic(6);
    renderRacks();
    renderWord();
  });
  $('rerollBtn').addEventListener('click', () => {
    state.rerollMode = !state.rerollMode;
    haptic(8);
    renderRacks();
    renderWord();
  });

  async function swapTile(dieIndex) {
    state.rerollMode = false;
    const res = await request('player:reroll', { dieIndex });
    if (!res.ok) {
      toast(res.message || 'Could not swap', 'error');
      renderRacks();
      renderWord();
      return;
    }
    const r = state.round;
    r.dice[dieIndex] = res.newDie;
    r.hasRerolled = true;
    const id = `player-${dieIndex}`;
    state.selection = state.selection.filter(x => x !== id);
    renderRacks();
    renderWord();
    const el = document.querySelector(`[data-tile="${id}"]`);
    if (el) el.classList.add('flip');
    haptic([10, 30, 10]);
  }

  $('submitBtn').addEventListener('click', submitWord);

  async function submitWord() {
    const r = state.round;
    if (!r || state.submitting) return;
    const tileIds = [...state.selection];
    state.submitting = true;
    renderWord();
    const res = await request('player:submitWord', { tileIds, roundId: r.roundId });
    state.submitting = false;
    if (state.round !== r) return;
    if (res.ok) {
      const first = !r.submission;
      r.submission = { word: res.word, score: res.score, breakdown: res.breakdown, tileIds: res.tileIds };
      state.rerollMode = false;
      haptic([10, 40, 20]);
      toast(first ? `Locked in ${res.word} for ${res.score}. You can still change it.` : `Changed to ${res.word} for ${res.score}`, 'ok');
      renderRacks();
    } else {
      toast(res.message || 'Could not submit', 'error');
    }
    renderWord();
  }

  // Desktop: type letters, Backspace, Enter.
  document.addEventListener('keydown', (e) => {
    if (state.screen !== 'round' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
    if (e.key === 'Backspace') { e.preventDefault(); $('backspaceBtn').click(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (!$('submitBtn').disabled) submitWord(); return; }
    if (e.key === 'Escape') { state.selection = []; renderRacks(); renderWord(); return; }
    if (!/^[a-z]$/i.test(e.key)) return;
    const letter = e.key.toUpperCase();
    const sel = new Set(state.selection);
    const r = state.round;
    const matches = (die) => String(die.letter).toUpperCase().startsWith(letter);
    const own = r.dice.map((d, i) => ({ d, id: `player-${i}` }));
    const table = r.communityDice.map((d, i) => ({ d, id: `community-${i}` }));
    // Prefer one of your own letters until the word has one.
    const order = state.selection.some(id => id.startsWith('player')) ? [...table, ...own] : [...own, ...table];
    const pick = order.find(t => !sel.has(t.id) && matches(t.d));
    if (pick) toggleTile(pick.id);
  });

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
        if (whole === 10 && !state.round?.submission) haptic(20);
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
  function enterResults(results) {
    if (!results) return;
    hideCountdown();
    const sameRound = state.results && state.results.roundId === results.roundId;
    state.results = results;
    state.round = null;
    state.phase = 'results';
    state.selection = [];
    if (!sameRound) state.openDefs = new Set();
    renderResults();
    show('results');
    if (!sameRound) {
      const mine = results.results.find(r => r.visibleId === state.you?.visibleId);
      if (mine?.place === 1) haptic([20, 60, 20, 60, 40]);
    }
  }

  function miniTiles(tiles, word) {
    if (tiles && tiles.length) {
      return `<span class="word-tiles">${tiles.map(t => `<span class="wt ${t.own ? 'wt-own' : ''} ${t.boosted ? 'wt-boost' : ''} ${t.letter.length > 1 ? 'wt-qu' : ''}">${esc(t.letter)}<sub>${t.points}</sub></span>`).join('')}</span>`;
    }
    return `<span class="word-plain">${esc(word || '')}</span>`;
  }

  function renderResults() {
    const res = state.results;
    $('resultsTitle').textContent = res.isLastRound ? 'Last round results' : `Round ${res.roundNumber} results`;
    $('resultsSub').textContent = `Round ${res.roundNumber} of ${res.totalRounds}`;

    const mod = res.modifier;
    const modLetter = mod ? res.communityDice?.[mod.dieIndex]?.letter : '';
    const desc = Scoring.describeModifier(mod, modLetter);
    $('resultsHand').innerHTML = `
      <div class="hand-tiles">${(res.communityDice || []).map((d, i) => `<span class="wt ${mod && i === mod.dieIndex ? 'wt-mod' : ''}" ${mod && i === mod.dieIndex ? `style="--mod:${esc(mod.color)}"` : ''}>${esc(d.letter)}<sub>${d.points}</sub></span>`).join('')}</div>
      ${desc ? `<div class="hand-mod"><span class="modifier-badge sm" style="--mod:${esc(mod.color)}">${esc(mod.shortName)}</span> ${esc(desc.condition)}: ${esc(desc.effect)}</div>` : ''}`;

    renderResultList();
    renderFunFact();
    renderStandings($('standings'), res.standings, true);
    $('standingsNote').textContent = 'avg = share of best possible word';
    renderResultsFooter();
  }

  function renderResultList() {
    const res = state.results;
    if (!res) return;
    const defs = new Map((res.definitions || []).map(d => [d.visibleId, d]));
    $('resultList').innerHTML = res.results.map(r => {
      const isMe = r.visibleId === state.you?.visibleId;
      const p = { name: r.name, isBot: r.isBot, colorIndex: r.colorIndex };
      let optimal = '';
      if (r.bestWord) {
        if (r.bestPercent === 100) optimal = '<div class="opt opt-perfect">💯 Best possible word</div>';
        else {
          optimal = `<div class="opt">
            <div class="opt-bar"><i style="width:${r.bestPercent || 0}%"></i></div>
            <span>${r.bestPercent ?? 0}% of best · <b>${esc(r.bestWord)}</b> ${r.bestScore}</span></div>`;
        }
      }
      const def = defs.get(r.visibleId);
      const hasDefs = r.word || r.bestWord;
      let defHtml = '';
      if (hasDefs) {
        if (!def) defHtml = '<div class="def-loading">Looking up definitions…</div>';
        else {
          const parts = [];
          if (def.submittedDef && r.word) parts.push(`<div><b>${esc(r.word)}</b> ${esc(def.submittedDef)}</div>`);
          if (def.optimalDef && r.bestWord && r.bestWord !== r.word) parts.push(`<div><b>${esc(r.bestWord)}</b> ${esc(def.optimalDef)}</div>`);
          if (def.sentence) parts.push(`<div class="def-sentence">${md(def.sentence)}</div>`);
          defHtml = parts.join('');
        }
      }
      return `
        <li class="result ${r.place === 1 ? 'is-first' : ''} ${isMe ? 'is-me' : ''}">
          <div class="result-place">${medal(r.place)}</div>
          <div class="result-main">
            <div class="result-who">${avatar(p, 'avatar-sm')}<span class="result-name">${esc(displayName(p))}${isMe ? ' <span class="you">(you)</span>' : ''}</span>
              <span class="result-earned">${r.pointsEarned ? `+${fmtPts(r.pointsEarned)}` : ''}</span></div>
            <div class="result-word">${r.word ? miniTiles(r.tiles, r.word) : '<span class="no-word">No word</span>'}${r.word ? `<span class="result-score">${r.score}</span>` : ''}</div>
            ${r.autoSubmitted ? '<div class="auto-note">⏱ Counted at the buzzer</div>' : ''}
            ${optimal}
            ${hasDefs ? `<details class="result-def" data-def="${esc(r.visibleId)}" ${state.openDefs.has(r.visibleId) ? 'open' : ''}><summary>Definitions</summary>${defHtml}</details>` : ''}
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
          <span class="standing-avg" title="Average share of the best possible word">${typeof s.avgOptimal === 'number' ? `${s.avgOptimal}% avg` : ''}</span>
          <span class="standing-pts">${fmtPts(s.totalPoints)}</span>
        </li>`;
    }).join('');
  }

  function renderResultsFooter() {
    const res = state.results;
    if (!res) return;
    const host = isHost();
    $('nextBtn').hidden = !host;
    $('nextBtn').disabled = false;
    $('nextBtn').textContent = res.isLastRound ? '🏆 See final results' : `Start round ${res.roundNumber + 1}`;
    $('resultsWait').hidden = host;
    $('resultsWait').innerHTML = hostWaitHTML(res.isLastRound ? 'show the final results' : `start round ${res.roundNumber + 1}`);
  }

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
    renderFinal();
    show('final');
    const key = `${state.lobby?.code}:${final.roundHistory?.length}:${final.standings?.map(s => s.totalPoints).join(',')}`;
    if (state.confettiFor !== key) {
      state.confettiFor = key;
      confetti();
      if (final.winners?.some(w => w.visibleId === state.you?.visibleId)) haptic([30, 60, 30, 60, 80]);
    }
  }

  function renderFinal() {
    const f = state.final;
    $('finalSub').textContent = `${plural(f.totalRounds, 'round')} · ${plural(f.standings.length, 'player')}`;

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
            ${desc ? `<div class="hand-mod small"><span class="modifier-badge sm" style="--mod:${esc(mod.color)}">${esc(mod.shortName)}</span> ${esc(desc.condition)}: ${esc(desc.effect)}</div>` : ''}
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
    if (inGame) items.push(['reconnect', '🔄', 'Connection trouble? Refresh']);
    if (host && playing) items.push(['end', '⏹', 'End game for everyone', 'danger']);
    if (inGame) items.push(['leave', '🚪', 'Leave game', 'danger']);
    $('menuItems').innerHTML = items.map(([id, icon, label, cls]) =>
      `<button class="menu-item ${cls || ''}" data-menu="${id}"><span>${icon}</span>${esc(label)}</button>`).join('');
  }

  $('menuItems').addEventListener('click', async (e) => {
    const item = e.target.closest('[data-menu]');
    if (!item) return;
    const action = item.dataset.menu;
    if (action === 'rules') { openSheetNamed('rules'); return; }
    closeSheets();
    if (action === 'share') shareInvite();
    if (action === 'reconnect') {
      socket.disconnect();
      socket.connect();
      toast('Refreshing connection…');
    }
    if (action === 'end') {
      if (!confirm('End the game for everyone and go back to the lobby?')) return;
      const res = await request('game:endEarly');
      if (!res.ok && res.message) toast(res.message, 'error');
    }
    if (action === 'leave') {
      if (!confirm(state.lobby?.status === 'playing' ? 'Leave this game? Your score will be lost.' : 'Leave this game?')) return;
      await request('lobby:leave', {}, 3000);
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
