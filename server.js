require('dotenv').config();
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const compression = require('compression');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

const Scoring = require('./public/js/scoring.js');
const Words = require('./lib/words.js');
const {
  callOpenRouter,
  generateFunFact,
  generateImagePrompt,
  generateFunFactImage,
  generateWordDefinitions,
} = require('./lib/llm.js');

let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('sharp not available; fun-fact images are sent at full size');
}

const app = express();
const server = http.createServer(app);

// Trust proxy for Render/Heroku deployments
app.set('trust proxy', 1);

// No connectionStateRecovery: a client that reconnects always rejoins and gets
// a full snapshot of its lobby (see `lobby:join`), which is simpler and also
// covers server restarts and long absences. Recovery used to restore the socket
// without the lobby mapping the server had dropped on disconnect, leaving the
// player connected but deaf.
// Changes every time the server starts. A client that comes back to find its
// game gone can tell from this that a restart or deploy ended it.
const BOOT_ID = crypto.randomBytes(4).toString('hex');

const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['websocket', 'polling'],
  pingInterval: 10000,
  pingTimeout: 15000,
});

// The dictionary route sends its own pre-compressed bytes.
app.use(compression({ filter: (req, res) => req.path !== '/api/dictionary' && compression.filter(req, res) }));
// HTML pages go through renderPage below (for link-preview tags), not static.
app.use(express.static(path.join(__dirname, 'public'), { index: false, extensions: [] }));
app.use(express.json());

// Word list for instant client-side validation while a player builds a word.
// About 2 MB raw: compressed once (Brotli ~0.5 MB, gzip ~0.7 MB) rather than
// per request. That takes ~3s on Render's free instance, so it runs in the
// background after startup instead of adding to every cold start.
const dictionaryFile = (() => {
  const zlib = require('zlib');
  const { promisify } = require('util');
  const raw = fs.readFileSync(Words.WORDS_PATH);
  const once = (compress) => { let job = null; return () => (job ||= compress()); };
  return {
    raw,
    br: once(() => promisify(zlib.brotliCompress)(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })),
    gzip: once(() => promisify(zlib.gzip)(raw, { level: 9 })),
    etag: `"dict-${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`,
  };
})();

app.get('/api/dictionary', async (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.set('ETag', dictionaryFile.etag);
  res.set('Vary', 'Accept-Encoding');
  res.type('text/plain');
  if (req.headers['if-none-match'] === dictionaryFile.etag) return res.status(304).end();
  const accepts = String(req.headers['accept-encoding'] || '');
  const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : null;
  if (!encoding) return res.send(dictionaryFile.raw);
  try {
    const body = await dictionaryFile[encoding]();
    res.set('Content-Encoding', encoding);
    res.send(body);
  } catch (err) {
    console.error('Dictionary compression failed:', err);
    res.send(dictionaryFile.raw);
  }
});

// Bot difficulty levels for the add-bot menu: just names on a weakest-to-
// strongest scale. Models and benchmark scores stay server-side.
app.get('/api/bot-levels', (req, res) => {
  res.json(BOT_LEVELS.map(({ level, name, emoji }) => ({ level, name, emoji })));
});

// Bot difficulty levels, weakest first. A level is a model plus a reasoning
// setting; every level sends the same prompt (BOT_SYSTEM_PROMPT), so strength
// comes only from which model answers and how hard it thinks.
//
// Levels are calibrated on the bot benchmark (benchmark/), a fixed set of rounds
// played with this exact prompt and word-picking logic. `score` is a level's
// result there: the average share of each round's best possible score that its
// word was worth. Change a level only after benchmarking the replacement, and
// record the run in benchmark/RESULTS.md, which keeps the history.
//
// `score` also sets the fallback: when the LLM returns nothing usable in time,
// the server plays a brute-forced word worth about that share of the best, so a
// bot that whiffs still plays at roughly its own level.
//
// Reasoning options differ per model (OpenRouter lists them under `reasoning`
// in /api/v1/models). Some models cannot turn reasoning off, and an effort level
// the model does not list may be silently mapped to another.
const BOT_LEVELS = [
  { level: 1, name: 'Rookie', emoji: '🐣', model: 'nvidia/nemotron-3-super-120b-a12b', reasoning: { enabled: false }, maxTokens: 600, score: 0.681 },
  { level: 2, name: 'Casual', emoji: '🌱', model: 'google/gemini-3.1-flash-lite', reasoning: { enabled: false }, maxTokens: 600, score: 0.759 },
  { level: 3, name: 'Skilled', emoji: '🎯', model: 'particle-ai/particle-1', reasoning: { enabled: false }, maxTokens: 600, score: 0.824 },
  { level: 4, name: 'Expert', emoji: '🔥', model: 'z-ai/glm-5.4', reasoning: { effort: 'low' }, maxTokens: 3000, score: 0.888 },
  { level: 5, name: 'Master', emoji: '👑', model: 'openai/gpt-6.2-sol', reasoning: { effort: 'low' }, maxTokens: 3000, score: 0.938 },
];
const DEFAULT_BOT_LEVEL = 3;
// Clients from before levels existed send a difficulty name instead. The old
// Easy bot scored between levels 1 and 2, the old Hard bot between 4 and 5.
const LEGACY_BOT_DIFFICULTY = { easy: 2, hard: 5 };

// LLM calls a bot gets per round before the server plays the fallback word.
// Each call asks for five candidate words and a retry is told which were
// rejected and why. The round clock can cut attempts short (see
// scheduleBotSubmission). The benchmark plays with this same limit.
// At 4, every level found its own word in all 200 benchmark rounds; weaker
// models needed up to 4 calls on hard hands, and none improved past 4. The
// levels that need retries answer in under a second, so 4 tries stay short.
const BOT_MAX_ATTEMPTS = 4;

function getBotLevel(botPlayer) {
  return BOT_LEVELS.find(l => l.level === botPlayer.botLevel)
    || BOT_LEVELS.find(l => l.level === DEFAULT_BOT_LEVEL);
}

if (process.env.LLM_BOT_MODEL) {
  console.warn('LLM_BOT_MODEL is no longer used: bot models are set per difficulty level in BOT_LEVELS (server.js).');
}

// Letter point values - compressed range (1-4) to balance short vs long words
const LETTERS = [
  { letter: 'A', points: 1 },
  { letter: 'E', points: 1 },
  { letter: 'I', points: 1 },
  { letter: 'O', points: 1 },
  { letter: 'U', points: 1 },
  { letter: 'L', points: 1 },
  { letter: 'N', points: 1 },
  { letter: 'R', points: 1 },
  { letter: 'S', points: 1 },
  { letter: 'T', points: 1 },
  { letter: 'D', points: 2 },
  { letter: 'G', points: 2 },
  { letter: 'B', points: 2 },
  { letter: 'C', points: 2 },
  { letter: 'M', points: 2 },
  { letter: 'P', points: 2 },
  { letter: 'H', points: 2 },
  { letter: 'F', points: 3 },
  { letter: 'V', points: 3 },
  { letter: 'W', points: 3 },
  { letter: 'Y', points: 3 },
  { letter: 'K', points: 3 },
  { letter: 'J', points: 4 },
  { letter: 'X', points: 4 },
  { letter: 'Qu', points: 4 },
  { letter: 'Z', points: 4 },
];

// Create a balanced deck with better distribution for word-making
function createLetterDeck() {
  const deck = [];
  
  const vowelCounts = { A: 4, E: 5, I: 4, O: 4, U: 3 };
  const consonantCounts = {
    B: 2, C: 2, D: 3, F: 2, G: 2, H: 2,
    J: 1, K: 1, L: 3, M: 2, N: 3, P: 2,
    Qu: 1, R: 3, S: 3, T: 3, V: 2, W: 2,
    X: 1, Y: 2, Z: 1
  };
  
  for (const [letter, count] of Object.entries(vowelCounts)) {
    const letterData = LETTERS.find(l => l.letter === letter);
    for (let i = 0; i < count; i++) {
      deck.push({ ...letterData });
    }
  }
  
  for (const [letter, count] of Object.entries(consonantCounts)) {
    const letterData = LETTERS.find(l => l.letter === letter);
    for (let i = 0; i < count; i++) {
      deck.push({ ...letterData });
    }
  }
  
  return deck;
}

// Shuffle array (Fisher-Yates)
function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Modifiers - ALL are letter-specific
const MODIFIERS = [
  { name: 'Double Letter', shortName: '×2', multiplier: 2, type: 'multiply', color: '#3b82f6', desc: 'This letter scores ×2 points' },
  { name: 'Triple Letter', shortName: '×3', multiplier: 3, type: 'multiply', color: '#8b5cf6', desc: 'This letter scores ×3 points' },
  { name: 'Quad Letter', shortName: '×4', multiplier: 4, type: 'multiply', color: '#ec4899', desc: 'This letter scores ×4 points' },
  { name: 'Start Bonus', shortName: '1st', multiplier: 2, type: 'position', position: 'start', color: '#f97316', desc: '×2 if used as FIRST letter of your word' },
  { name: 'End Bonus', shortName: 'END', multiplier: 2, type: 'position', position: 'end', color: '#fb923c', desc: '×2 if used as LAST letter of your word' },
  { name: 'Middle Power', shortName: 'MID', multiplier: 3, type: 'position', position: 'middle', color: '#fbbf24', desc: '×3 if used in the MIDDLE (not first or last)' },
  { name: 'Second Letter', shortName: '2nd', multiplier: 2, type: 'position', position: 'second', color: '#f59e0b', desc: '×2 if used as the 2nd letter of your word' },
  { name: 'Penultimate', shortName: '-2', multiplier: 2, type: 'position', position: 'penultimate', color: '#d97706', desc: '×2 if used as second-to-last letter' },
  { name: 'Centerpiece', shortName: 'CTR', multiplier: 3, type: 'position', position: 'center', color: '#eab308', desc: '×3 if exact middle of an odd-length word' },
  { name: 'Long Word', shortName: '6+', multiplier: 1, type: 'length', minLength: 6, bonus: 7, color: '#10b981', desc: '+7 bonus if your word is 6+ letters' },
  { name: 'Short & Sweet', shortName: '4', multiplier: 3, type: 'length', exactLength: 4, color: '#14b8a6', desc: '×3 if your word is exactly 4 letters' },
  { name: 'Five Alive', shortName: '5', multiplier: 2, type: 'length', exactLength: 5, bonus: 3, color: '#0d9488', desc: '×2 + 3 bonus if your word is exactly 5 letters' },
  { name: 'Compact', shortName: '3', multiplier: 1, type: 'length', exactLength: 3, bonus: 5, color: '#059669', desc: '+5 bonus if your word is exactly 3 letters' },
  { name: 'Odd Word', shortName: 'ODD', multiplier: 1, type: 'parity', parity: 'odd', bonus: 4, color: '#8b5cf6', desc: '+4 bonus if word has ODD number of letters' },
  { name: 'Even Word', shortName: 'EVEN', multiplier: 1, type: 'parity', parity: 'even', bonus: 4, color: '#a855f7', desc: '+4 bonus if word has EVEN number of letters' },
  { name: 'Vowel Buddy', shortName: 'V+', multiplier: 2, type: 'neighbor', neighborType: 'vowel', color: '#06b6d4', desc: '×2 if this letter is next to a VOWEL' },
  { name: 'Balanced', shortName: 'BAL', multiplier: 1, type: 'composition', compositionType: 'balanced', bonus: 4, color: '#0ea5e9', desc: '+4 if word has equal vowels and consonants' },
  { name: 'Vowel Rich', shortName: 'V>C', multiplier: 1, type: 'composition', compositionType: 'vowelRich', bonus: 6, color: '#6366f1', desc: '+6 if word has more vowels than consonants' },
  { name: 'Bonus +3', shortName: '+3', multiplier: 1, type: 'bonus', bonus: 3, color: '#22c55e', desc: '+3 points if you use this letter' },
  { name: 'Bonus +4', shortName: '+4', multiplier: 1, type: 'bonus', bonus: 4, color: '#16a34a', desc: '+4 points if you use this letter' },
];

// Placement points are based on total players in the lobby (N -> 1).

// Timer scaling helpers (duplicated from client for server-side validation)
function getRecommendedTimerSeconds(playerCount) {
  if (playerCount <= 1) return 75;
  const raw = 20 * Math.pow(playerCount, 1.9);
  return Math.max(75, Math.min(1800, Math.round(raw / 15) * 15));
}

function getMaxTimer(playerCount) {
  const recommended = getRecommendedTimerSeconds(playerCount);
  return Math.min(3600, Math.round((recommended * 2) / 15) * 15);
}

// Bot player names (picked randomly, prefixed with 🤖)
const BOT_NAMES = [
  'Bob', 'Luna', 'Max', 'Zoe', 'Finn', 'Ruby', 'Leo', 'Ivy',
  'Ace', 'Milo', 'Nova', 'Rex', 'Cleo', 'Otto', 'Iris', 'Hugo'
];

// Generate unique lobby code
function generateLobbyCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Avoid confusing characters
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

// Generate a unique player ID
function generatePlayerId() {
  return 'player_' + Math.random().toString(36).substr(2, 9);
}

// Initialize or reshuffle deck for a lobby
function resetDeck(lobby) {
  lobby.letterDeck = shuffle(createLetterDeck());
  lobby.deckIndex = 0;
}

// Draw a letter from the lobby's deck
function drawLetter(lobby) {
  if (lobby.deckIndex >= lobby.letterDeck.length) {
    resetDeck(lobby);
  }
  return { ...lobby.letterDeck[lobby.deckIndex++] };
}

const VOWELS = ['A', 'E', 'I', 'O', 'U'];
const CONSONANTS = LETTERS.filter(l => !VOWELS.includes(l.letter)).map(l => l.letter);

function isVowelLetter(letter) {
  return VOWELS.includes(letter);
}

function getRandomLetterFrom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function replaceRandomDie(dice, matchFn, newLetter) {
  const indices = dice
    .map((die, idx) => (matchFn(die) ? idx : -1))
    .filter(idx => idx >= 0);
  if (indices.length === 0) return false;

  const replaceIndex = indices[Math.floor(Math.random() * indices.length)];
  const letterData = LETTERS.find(l => l.letter === newLetter);
  if (!letterData) return false;
  dice[replaceIndex] = { ...letterData };
  return true;
}

// Ensure player hand has at least one vowel and one consonant
function ensurePlayerBalance(dice) {
  const vowelCount = dice.filter(d => isVowelLetter(d.letter)).length;

  if (vowelCount === 0) {
    const vowelLetter = getRandomLetterFrom(VOWELS);
    replaceRandomDie(dice, d => !isVowelLetter(d.letter), vowelLetter);
    return dice;
  }

  if (vowelCount === dice.length) {
    const consonantLetter = getRandomLetterFrom(CONSONANTS);
    replaceRandomDie(dice, d => isVowelLetter(d.letter), consonantLetter);
  }

  return dice;
}

// Ensure community dice have at least 2 vowels and 2 consonants
function ensureCommunityBalance(dice) {
  let vowelCount = dice.filter(d => isVowelLetter(d.letter)).length;
  let consonantCount = dice.length - vowelCount;
  let guard = 0;

  while (vowelCount < 2 && guard < 10) {
    const vowelLetter = getRandomLetterFrom(VOWELS);
    if (replaceRandomDie(dice, d => !isVowelLetter(d.letter), vowelLetter)) {
      vowelCount += 1;
      consonantCount -= 1;
    }
    guard += 1;
  }

  while (consonantCount < 2 && guard < 20) {
    const consonantLetter = getRandomLetterFrom(CONSONANTS);
    if (replaceRandomDie(dice, d => isVowelLetter(d.letter), consonantLetter)) {
      consonantCount += 1;
      vowelCount -= 1;
    }
    guard += 1;
  }

  return dice;
}

// Roll dice for a player (3 dice)
function rollPlayerDice(lobby) {
  const dice = [drawLetter(lobby), drawLetter(lobby), drawLetter(lobby)];
  return ensurePlayerBalance(dice);
}

// Roll community dice (5 dice) - ensures variety
function rollCommunityDice(lobby) {
  const dice = [];
  const usedLetters = new Set();
  
  let attempts = 0;
  while (dice.length < 5 && attempts < 20) {
    const letter = drawLetter(lobby);
    if (!usedLetters.has(letter.letter) || attempts > 10) {
      dice.push(letter);
      usedLetters.add(letter.letter);
    }
    attempts++;
  }
  
  while (dice.length < 5) {
    dice.push(drawLetter(lobby));
  }

  return ensureCommunityBalance(dice);
}

// Generate a random modifier attached to a die, avoiding recent repeats
function rollModifier(lobby) {
  const recentCount = Math.min(Math.floor(MODIFIERS.length / 2), lobby ? lobby.recentModifiers.length : 0);
  const recent = lobby ? lobby.recentModifiers.slice(-recentCount) : [];
  const available = MODIFIERS.map((m, i) => i).filter(i => !recent.includes(i));
  const index = available[Math.floor(Math.random() * available.length)];
  if (lobby) {
    lobby.recentModifiers.push(index);
    // Keep history bounded
    if (lobby.recentModifiers.length > MODIFIERS.length) {
      lobby.recentModifiers.shift();
    }
  }
  const dieIndex = Math.floor(Math.random() * 5);
  return {
    ...MODIFIERS[index],
    dieIndex,
  };
}

// ============================================================================
// Lobbies and players
// ============================================================================

// Active lobbies: lobbyCode -> lobby
const lobbies = new Map();
// Fun-fact images, served over HTTP rather than pushed through the socket:
// imageId -> { buffer, mimeType, lobbyCode }
const images = new Map();

const MAX_PLAYERS = 20;
const NAME_MAX_LENGTH = 20;
// How long a dropped player shows as "reconnecting" before "offline".
const RECONNECTING_MS = 30 * 1000;
// A round stops waiting for a player who has been offline this long: once
// everyone else has submitted, it ends.
const AWAY_MS = 45 * 1000;
// Hand the host role to someone connected once the host has been gone this
// long: quickly mid-game (everyone waits on the host between rounds), more
// patiently in the lobby.
const HOST_HANDOFF_PLAYING_MS = 20 * 1000;
const HOST_HANDOFF_IDLE_MS = 60 * 1000;
// Offline players are dropped from a lobby that isn't mid-game after this long,
// if someone else is there to see them. Mid-game nobody is dropped: they can
// come back at any point.
const IDLE_REMOVE_MS = 10 * 60 * 1000;
// Lobbies with nobody connected are deleted after this long. Generous, because
// a host who has just created one is often off in a chat app sending the link.
const EMPTY_LOBBY_MS = 30 * 60 * 1000;
// Delay between the host pressing Start and round 1 (the 3-2-1 countdown).
const COUNTDOWN_MS = 3500;
// Once everyone but the host is ready for the next round, it starts by itself
// after this long, so a host who has put their phone down doesn't stall the game.
const AUTO_NEXT_MS = 10 * 1000;
// Colours for player avatars on the client, assigned in join order.
const AVATAR_COLORS = 12;

function cleanName(raw, fallback) {
  const name = String(raw || '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX_LENGTH)
    .trim();
  return name || fallback;
}

// Two players with the same name are confusing on every screen: number them.
function uniqueName(lobby, name, exceptId = null) {
  const taken = new Set(Array.from(lobby.players.values())
    .filter(p => p.visibleId !== exceptId)
    .map(p => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name.slice(0, NAME_MAX_LENGTH - 3)} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function humanPlayers(lobby) {
  return Array.from(lobby.players.values()).filter(p => !p.isBot);
}

function isConnected(lobby, player) {
  return player.isBot || lobby.sockets.has(player.visibleId);
}

function connectionLabel(lobby, player, now = Date.now()) {
  if (isConnected(lobby, player)) return 'online';
  if (player.disconnectedAt && now - player.disconnectedAt < RECONNECTING_MS) return 'reconnecting';
  return 'offline';
}

// Offline long enough that a round shouldn't keep waiting for them.
function isAway(lobby, player, now = Date.now()) {
  return !isConnected(lobby, player) && (!player.disconnectedAt || now - player.disconnectedAt > AWAY_MS);
}

function createPlayer(lobby, { name, isBot = false, botLevel = null }) {
  const visibleId = isBot ? 'bot_' + crypto.randomBytes(4).toString('hex') : generatePlayerId();
  const player = {
    visibleId,
    // Secret that lets this browser reclaim the seat after a reload or a
    // reconnect. visibleId is shown to everyone, so it can't be the key.
    token: isBot ? null : crypto.randomBytes(16).toString('hex'),
    name,
    colorIndex: lobby.nextColor++ % AVATAR_COLORS,
    dice: [],
    totalPoints: 0,
    isHost: false,
    isBot,
    botLevel,
    hasRerolled: false,
    disconnectedAt: null,
    joinedAt: Date.now(),
    lastLabel: 'online',
  };
  lobby.players.set(visibleId, player);
  return player;
}

function createLobby(hostSocketId, hostName) {
  let code = generateLobbyCode();
  while (lobbies.has(code)) code = generateLobbyCode();

  const lobby = {
    code,
    hostId: null,
    status: 'waiting', // waiting, playing, finished
    settings: {
      totalRounds: 10,
      timerDuration: 75, // seconds
      timerMode: 'auto', // 'auto' follows the recommended time as players join
    },
    players: new Map(), // visibleId -> player
    sockets: new Map(), // visibleId -> socket.id of that player's current connection
    nextColor: 0,

    roundNumber: 0,
    // Changes whenever a round starts or the game is reset, so async work (bots,
    // fun facts) can tell that the round it was started for is gone.
    roundId: 0,
    countdownEndsAt: null,
    communityDice: [],
    modifier: null,
    recentModifiers: [],
    letterDeck: [],
    deckIndex: 0,
    playerSubmissions: new Map(), // visibleId -> submission
    playerDrafts: new Map(), // visibleId -> tile ids being built, auto-submitted at the buzzer
    playerBestWords: new Map(), // visibleId -> { word, score }, best of pre/post re-roll
    timerRemaining: 0,
    timerInterval: null,
    revealed: false,
    reveal: null, // current round's results, kept up to date as flavour text arrives
    ready: new Set(), // visibleIds ready to move on from the results
    autoNextAt: null, // when the next round starts by itself, once all are ready
    autoNextTimer: null,
    roundHistory: [],
    finalResults: null,
    emptySince: null,
  };

  const host = createPlayer(lobby, { name: hostName });
  host.isHost = true;
  lobby.hostId = host.visibleId;
  if (hostSocketId) lobby.sockets.set(host.visibleId, hostSocketId);
  lobbies.set(code, lobby);
  resetDeck(lobby);

  return { lobby, hostId: host.visibleId };
}

function deleteLobby(lobby, reason) {
  stopTimer(lobby);
  cancelAutoNext(lobby);
  lobby.roundId++; // abandon in-flight bot and flavour work
  for (const [id, image] of images) {
    if (image.lobbyCode === lobby.code) images.delete(id);
  }
  lobbies.delete(lobby.code);
  console.log(`Lobby ${lobby.code} deleted (${reason})`);
}

// Give the host role to the longest-standing connected human.
function transferHost(lobby) {
  const current = lobby.players.get(lobby.hostId);
  const candidate = humanPlayers(lobby)
    .filter(p => p.visibleId !== lobby.hostId && lobby.sockets.has(p.visibleId))
    .sort((a, b) => a.joinedAt - b.joinedAt)[0];
  if (!candidate) return false;
  if (current) current.isHost = false;
  candidate.isHost = true;
  lobby.hostId = candidate.visibleId;
  console.log(`New host for lobby ${lobby.code}: ${candidate.name}`);
  notifyLobby(lobby, `${candidate.name} is now the host`);
  return true;
}

function removePlayer(lobby, visibleId, reason) {
  const player = lobby.players.get(visibleId);
  if (!player) return;
  lobby.players.delete(visibleId);
  lobby.sockets.delete(visibleId);
  lobby.playerSubmissions.delete(visibleId);
  lobby.playerDrafts.delete(visibleId);
  lobby.playerBestWords.delete(visibleId);
  lobby.ready.delete(visibleId);
  console.log(`Removed ${player.name} from lobby ${lobby.code} (${reason})`);

  if (humanPlayers(lobby).length === 0) {
    deleteLobby(lobby, 'no players left');
    return;
  }
  if (lobby.hostId === visibleId) {
    if (!transferHost(lobby)) {
      // Nobody connected right now: hand it to any human so the role isn't lost.
      const next = humanPlayers(lobby).sort((a, b) => a.joinedAt - b.joinedAt)[0];
      next.isHost = true;
      lobby.hostId = next.visibleId;
    }
  }
  applyAutoTimer(lobby);
  broadcastPlayerList(lobby);
  if (lobby.status === 'playing' && lobby.roundNumber > 0 && !lobby.revealed) maybeEndRound(lobby);
}

// Timer recommendation scales with the humans in the lobby: each human's first
// submission halves the clock, bots never do.
function applyAutoTimer(lobby) {
  if (lobby.settings.timerMode !== 'auto' || lobby.status !== 'waiting') return;
  const recommended = getRecommendedTimerSeconds(humanPlayers(lobby).length);
  if (recommended !== lobby.settings.timerDuration) {
    lobby.settings.timerDuration = recommended;
    broadcastToLobby(lobby, 'lobby:settingsUpdated', lobby.settings);
  }
}

// ============================================================================
// Broadcasting and snapshots
// ============================================================================

function broadcastToLobby(lobby, event, data) {
  for (const socketId of lobby.sockets.values()) io.to(socketId).emit(event, data);
}

function emitToPlayer(lobby, visibleId, event, data) {
  const socketId = lobby.sockets.get(visibleId);
  if (socketId) io.to(socketId).emit(event, data);
}

// Short message shown as a toast on every phone in the lobby.
function notifyLobby(lobby, message, type = '') {
  broadcastToLobby(lobby, 'lobby:notice', { message, type });
}

function publicPlayer(lobby, p, now = Date.now()) {
  const level = p.isBot ? getBotLevel(p) : null;
  return {
    visibleId: p.visibleId,
    name: p.name,
    colorIndex: p.colorIndex,
    totalPoints: p.totalPoints,
    isHost: p.isHost,
    isBot: p.isBot,
    botLevel: level ? level.level : null,
    botLevelName: level ? level.name : null,
    botEmoji: level ? level.emoji : null,
    hasSubmitted: lobby.playerSubmissions.has(p.visibleId),
    ready: lobby.ready.has(p.visibleId),
    connection: connectionLabel(lobby, p, now),
  };
}

function publicPlayers(lobby) {
  const now = Date.now();
  return Array.from(lobby.players.values()).map(p => publicPlayer(lobby, p, now));
}

// Who is here, what they're doing and who the host is. Any of those can decide
// whether everyone is ready to move on, so that is re-checked first.
function broadcastPlayerList(lobby) {
  updateAutoNext(lobby);
  broadcastToLobby(lobby, 'lobby:playersUpdated', {
    players: publicPlayers(lobby),
    settings: lobby.settings,
    status: lobby.status,
    hostId: lobby.hostId,
    autoNextMs: autoNextMs(lobby),
  });
}

function autoNextMs(lobby) {
  return lobby.autoNextAt ? Math.max(0, lobby.autoNextAt - Date.now()) : null;
}

function cancelAutoNext(lobby) {
  clearTimeout(lobby.autoNextTimer);
  lobby.autoNextTimer = null;
  lobby.autoNextAt = null;
}

// Start or stop the countdown to the next round. It runs while results are up
// and every connected player other than the host has said they're ready.
function updateAutoNext(lobby) {
  const guests = humanPlayers(lobby).filter(p => p.visibleId !== lobby.hostId && isConnected(lobby, p));
  const allReady = lobby.status === 'playing' && lobby.revealed
    && guests.length > 0 && guests.every(p => lobby.ready.has(p.visibleId));
  if (!allReady) {
    cancelAutoNext(lobby);
  } else if (!lobby.autoNextTimer) {
    lobby.autoNextAt = Date.now() + AUTO_NEXT_MS;
    lobby.autoNextTimer = setTimeout(() => {
      try {
        console.log(`Everyone ready in lobby ${lobby.code}, moving on`);
        moveOn(lobby);
      } catch (err) {
        console.error(`Auto-start failed in lobby ${lobby.code}:`, err);
      }
    }, AUTO_NEXT_MS);
  }
}

// From a round's results to the next round, or to the final standings.
function moveOn(lobby) {
  if (lobby.status !== 'playing' || !lobby.revealed) return false;
  if (lobby.roundNumber < lobby.settings.totalRounds) startNewRound(lobby);
  else finishGame(lobby);
  return true;
}

function finishGame(lobby) {
  lobby.ready.clear();
  lobby.status = 'finished';
  lobby.finalResults = buildFinalResults(lobby);
  broadcastToLobby(lobby, 'game:finalResults', lobby.finalResults);
  broadcastPlayerList(lobby);
  console.log(`Game finished in lobby ${lobby.code}. Winner: ${lobby.finalResults.winners.map(w => w.name).join(' & ')}`);
}

// One player's view of the round in progress.
function roundStateFor(lobby, visibleId) {
  const player = lobby.players.get(visibleId);
  const submission = lobby.playerSubmissions.get(visibleId);
  return {
    // The word being spelled, so a phone that reloads mid-word gets it back.
    draft: submission ? null : lobby.playerDrafts.get(visibleId) || null,
    roundId: lobby.roundId,
    roundNumber: lobby.roundNumber,
    totalRounds: lobby.settings.totalRounds,
    communityDice: lobby.communityDice,
    modifier: lobby.modifier,
    dice: player ? player.dice : [],
    hasRerolled: !!player?.hasRerolled,
    timerRemaining: lobby.timerRemaining,
    timerTotal: lobby.settings.timerDuration,
    submission: submission ? {
      word: submission.word,
      score: submission.score,
      breakdown: submission.breakdown,
      tileIds: submission.tileIds,
    } : null,
  };
}

// Everything a client needs to draw its current screen, whatever the phase.
// Sent on create, join, rejoin and on request, so a phone that was asleep,
// lost its connection or reloaded always lands on the right screen.
function buildSnapshot(lobby, visibleId) {
  const player = lobby.players.get(visibleId);
  let phase = 'waiting';
  if (lobby.status === 'finished') phase = 'final';
  else if (lobby.status === 'playing') {
    if (lobby.roundNumber === 0) phase = 'countdown';
    else phase = lobby.revealed ? 'results' : 'round';
  }

  return {
    bootId: BOOT_ID,
    you: player ? { visibleId: player.visibleId, name: player.name, isHost: player.isHost, token: player.token } : null,
    lobby: {
      code: lobby.code,
      status: lobby.status,
      settings: lobby.settings,
      hostId: lobby.hostId,
      players: publicPlayers(lobby),
    },
    phase,
    countdownMs: phase === 'countdown' ? Math.max(0, lobby.countdownEndsAt - Date.now()) : null,
    round: phase === 'round' ? roundStateFor(lobby, visibleId) : null,
    results: phase === 'results' ? lobby.reveal : null,
    autoNextMs: autoNextMs(lobby),
    final: phase === 'final' ? lobby.finalResults : null,
  };
}

function sendSnapshot(socket, lobby, visibleId) {
  socket.emit('session', buildSnapshot(lobby, visibleId));
}

function sendSnapshotToAll(lobby) {
  for (const [visibleId, socketId] of lobby.sockets) {
    io.to(socketId).emit('session', buildSnapshot(lobby, visibleId));
  }
}

// ============================================================================
// Rounds
// ============================================================================

function resetGame(lobby) {
  stopTimer(lobby);
  cancelAutoNext(lobby);
  lobby.ready.clear();
  lobby.status = 'waiting';
  lobby.roundNumber = 0;
  lobby.roundId++; // abandon any bot work still in flight for the old round
  lobby.countdownEndsAt = null;
  lobby.communityDice = [];
  lobby.modifier = null;
  lobby.playerSubmissions.clear();
  lobby.playerDrafts.clear();
  lobby.playerBestWords.clear();
  lobby.revealed = false;
  lobby.reveal = null;
  lobby.roundHistory = [];
  lobby.finalResults = null;
  resetDeck(lobby);
  lobby.players.forEach(p => {
    p.totalPoints = 0;
    p.dice = [];
    p.hasRerolled = false;
  });
  for (const [id, image] of images) {
    if (image.lobbyCode === lobby.code) images.delete(id);
  }
}

function dealPlayer(lobby, player) {
  player.dice = rollPlayerDice(lobby);
  player.hasRerolled = false;
  updateBestWord(lobby, player);
}

function startNewRound(lobby) {
  cancelAutoNext(lobby);
  lobby.ready.clear();
  lobby.roundNumber++;
  lobby.roundId++;
  lobby.communityDice = rollCommunityDice(lobby);
  lobby.modifier = rollModifier(lobby);
  lobby.playerSubmissions.clear();
  lobby.playerDrafts.clear();
  lobby.playerBestWords.clear();
  lobby.revealed = false;
  lobby.reveal = null;

  lobby.players.forEach(player => dealPlayer(lobby, player));
  startTimer(lobby);
  lobby.players.forEach(player => {
    if (player.isBot) scheduleBotSubmission(lobby, player);
  });

  broadcastPlayerList(lobby); // nobody has submitted yet
  for (const visibleId of lobby.sockets.keys()) {
    emitToPlayer(lobby, visibleId, 'game:newRound', roundStateFor(lobby, visibleId));
  }
  console.log(`Round ${lobby.roundNumber} started in lobby ${lobby.code}`);
}

function startTimer(lobby) {
  stopTimer(lobby);
  lobby.timerRemaining = lobby.settings.timerDuration;
  lobby.timerInterval = setInterval(() => {
    lobby.timerRemaining = Math.max(0, lobby.timerRemaining - 1);
    broadcastToLobby(lobby, 'game:timer', {
      roundId: lobby.roundId,
      remaining: lobby.timerRemaining,
      total: lobby.settings.timerDuration,
    });
    if (lobby.timerRemaining <= 0) revealResults(lobby);
  }, 1000);
}

function stopTimer(lobby) {
  if (lobby.timerInterval) {
    clearInterval(lobby.timerInterval);
    lobby.timerInterval = null;
  }
}

// The player's best possible word this round. After a re-roll it keeps the
// better of the two hands, so "optimal" credits whichever was available.
function updateBestWord(lobby, player) {
  try {
    const best = Words.enumerateValidWords(lobby.communityDice, player.dice, lobby.modifier)[0];
    const existing = lobby.playerBestWords.get(player.visibleId);
    if (!existing || (best && best.score > existing.score)) {
      lobby.playerBestWords.set(player.visibleId, best ? { word: best.word, score: best.score } : { word: null, score: 0 });
    }
  } catch (err) {
    console.error(`Best word computation failed for ${player.name}:`, err);
  }
}

function storeSubmission(lobby, player, validation, { auto = false } = {}) {
  const tiles = Scoring.tilesFromIds(validation.tileIds, lobby.communityDice, player.dice, lobby.modifier);
  const scored = Scoring.scoreTiles(tiles, lobby.modifier);
  lobby.playerSubmissions.set(player.visibleId, {
    word: validation.word,
    score: validation.score,
    breakdown: validation.breakdown,
    tileIds: validation.tileIds,
    // Per-letter view for the results screen: which letters were the
    // player's own, and which one the modifier boosted.
    tiles: scored.letters.map((l, i) => ({ letter: l.letter, points: l.points, boosted: l.boosted, own: tiles[i].source === 'player', modifier: tiles[i].isModifier })),
    playerLetters: player.dice.map(d => d.letter).join(''),
    auto,
    timestamp: Date.now(),
  });
}

// Store a validated word for a player (human or bot).
function recordSubmission(lobby, player, validation) {
  const isNew = !lobby.playerSubmissions.has(player.visibleId);
  storeSubmission(lobby, player, validation);
  lobby.playerDrafts.delete(player.visibleId);

  // A human's first word halves the clock (floor 10s) to keep the round moving.
  // Bots answer within seconds, so letting them halve it would quarter the
  // round before any human has read the letters.
  const everyoneDone = lobby.playerSubmissions.size === lobby.players.size;
  if (isNew && !player.isBot && !everyoneDone && lobby.timerRemaining > 10) {
    const newTime = Math.max(10, Math.floor(lobby.timerRemaining / 2));
    console.log(`${player.name} submitted! Timer halved: ${lobby.timerRemaining}s → ${newTime}s`);
    lobby.timerRemaining = newTime;
    broadcastToLobby(lobby, 'game:timerHalved', {
      roundId: lobby.roundId,
      remaining: lobby.timerRemaining,
      total: lobby.settings.timerDuration,
      playerName: player.name,
    });
  }

  broadcastPlayerList(lobby);
  maybeEndRound(lobby);
  return isNew;
}

// End the round early once everyone still around has a word in.
function maybeEndRound(lobby) {
  if (lobby.status !== 'playing' || lobby.roundNumber === 0 || lobby.revealed) return;
  const now = Date.now();
  const waitingOn = Array.from(lobby.players.values())
    .filter(p => !lobby.playerSubmissions.has(p.visibleId) && !isAway(lobby, p, now));
  if (waitingOn.length === 0) {
    console.log(`All active players submitted in lobby ${lobby.code}. Ending round early.`);
    revealResults(lobby);
  }
}

// Placement points: with N players, 1st earns N, 2nd N-1, ... Ties share the
// average of the places they cover. No word, no points.
function calculatePlacements(lobby) {
  const entries = Array.from(lobby.players.values()).map(player => {
    const submission = lobby.playerSubmissions.get(player.visibleId);
    return { player, submission };
  });
  const submitted = entries.filter(e => e.submission).sort((a, b) => b.submission.score - a.submission.score);
  const totalPlayers = lobby.players.size;
  const results = [];

  let idx = 0;
  while (idx < submitted.length) {
    const start = idx;
    const score = submitted[idx].submission.score;
    while (idx + 1 < submitted.length && submitted[idx + 1].submission.score === score) idx++;
    const pointsStart = Math.max(totalPlayers - start, 0);
    const pointsEnd = Math.max(totalPlayers - idx, 0);
    const pointsEarned = (pointsStart + pointsEnd) / 2;
    for (let i = start; i <= idx; i++) {
      const { player, submission } = submitted[i];
      player.totalPoints += pointsEarned;
      results.push({ player, submission, place: start + 1, pointsEarned });
    }
    idx++;
  }

  for (const { player } of entries.filter(e => !e.submission)) {
    results.push({ player, submission: null, place: null, pointsEarned: 0 });
  }
  return results;
}

function bestWordPayload(lobby, visibleId, submittedScore) {
  const best = lobby.playerBestWords.get(visibleId);
  if (!best || !best.word || !(best.score > 0)) return { bestWord: null, bestScore: null, bestPercent: null };
  return {
    bestWord: best.word,
    bestScore: best.score,
    bestPercent: Math.max(0, Math.min(100, Math.round((submittedScore / best.score) * 100))),
  };
}

function computeAverageOptimal(lobby, visibleId) {
  let sum = 0;
  let count = 0;
  for (const round of lobby.roundHistory) {
    const entry = round.results.find(r => r.visibleId === visibleId);
    if (entry && typeof entry.bestPercent === 'number') {
      sum += entry.bestPercent;
      count++;
    }
  }
  return count ? Math.round(sum / count) : null;
}

// Standings, best first, with each player's rank before this round so the
// client can show who moved up.
function buildStandings(lobby, previousRanks = new Map(), earned = new Map()) {
  const sorted = Array.from(lobby.players.values()).sort((a, b) => b.totalPoints - a.totalPoints);
  let rank = 0;
  let lastPoints = null;
  return sorted.map((p, i) => {
    if (p.totalPoints !== lastPoints) {
      rank = i + 1;
      lastPoints = p.totalPoints;
    }
    return {
      visibleId: p.visibleId,
      name: p.name,
      colorIndex: p.colorIndex,
      isBot: p.isBot,
      isHost: p.isHost,
      totalPoints: p.totalPoints,
      rank,
      previousRank: previousRanks.get(p.visibleId) ?? null,
      pointsEarned: earned.get(p.visibleId) ?? 0,
      avgOptimal: computeAverageOptimal(lobby, p.visibleId),
    };
  });
}

function currentRanks(lobby) {
  const ranks = new Map();
  if (lobby.roundNumber <= 1) return ranks;
  buildStandings(lobby).forEach(s => ranks.set(s.visibleId, s.rank));
  return ranks;
}

function revealResults(lobby) {
  if (lobby.revealed || lobby.status !== 'playing' || lobby.roundNumber === 0) return;
  stopTimer(lobby);
  lobby.revealed = true;

  const roundId = lobby.roundId;
  const roundNumber = lobby.roundNumber;
  const previousRanks = currentRanks(lobby);
  lobby.players.forEach(p => {
    if (!lobby.playerBestWords.has(p.visibleId)) updateBestWord(lobby, p);
  });

  // Time ran out on someone who had a real word spelled but never pressed
  // Submit: count it, rather than scoring them zero for a word on screen.
  for (const [visibleId, tileIds] of lobby.playerDrafts) {
    const player = lobby.players.get(visibleId);
    if (!player || lobby.playerSubmissions.has(visibleId)) continue;
    const validation = Words.scoreSubmission(lobby.communityDice, player.dice, lobby.modifier, tileIds);
    if (validation.isValid) {
      storeSubmission(lobby, player, validation, { auto: true });
      console.log(`${player.name}'s unsubmitted "${validation.word}" counted at the buzzer`);
    }
  }
  lobby.playerDrafts.clear();

  const placements = calculatePlacements(lobby);
  const results = placements.map(({ player, submission, place, pointsEarned }) => ({
    visibleId: player.visibleId,
    name: player.name,
    colorIndex: player.colorIndex,
    isBot: player.isBot,
    word: submission ? submission.word : null,
    score: submission ? submission.score : 0,
    breakdown: submission ? submission.breakdown : '',
    tiles: submission ? submission.tiles : null,
    place,
    pointsEarned,
    noSubmission: !submission,
    autoSubmitted: !!submission?.auto,
    playerLetters: submission?.playerLetters || player.dice.map(d => d.letter).join(''),
    ...bestWordPayload(lobby, player.visibleId, submission ? submission.score : 0),
  }));

  const historyEntry = {
    roundNumber,
    results,
    communityDice: lobby.communityDice.map(d => d.letter),
    modifier: lobby.modifier,
    funFact: null,
    funFactImage: null,
    funFactImagePrompt: null,
    wordDefinitions: null,
  };
  lobby.roundHistory.push(historyEntry);

  const earned = new Map(results.map(r => [r.visibleId, r.pointsEarned]));
  const standings = buildStandings(lobby, previousRanks, earned);
  historyEntry.standings = standings.map(s => ({ visibleId: s.visibleId, name: s.name, totalPoints: s.totalPoints }));

  const validWords = results.filter(r => r.word).map(r => r.word);
  lobby.reveal = {
    roundId,
    roundNumber,
    totalRounds: lobby.settings.totalRounds,
    isLastRound: roundNumber >= lobby.settings.totalRounds,
    communityDice: lobby.communityDice,
    modifier: lobby.modifier,
    results,
    standings,
    // 'pending' until the AI text arrives, then 'done' or 'failed'.
    funFact: { status: validWords.length ? 'pending' : 'none', text: null },
    image: { status: validWords.length ? 'pending' : 'none', url: null, prompt: null },
    definitions: null,
  };

  broadcastToLobby(lobby, 'game:roundResults', lobby.reveal);
  console.log(`Round ${roundNumber} results for lobby ${lobby.code}:`,
    results.map(r => `${r.name}: ${r.word || '—'} (${r.score}pts)`).join(', '));

  startFlavourText(lobby, roundId, historyEntry, validWords, results);
}

// Fun fact, its image and per-player word definitions, all generated after the
// results are already on screen. Each piece updates the round's history and,
// if the lobby is still showing that round, everyone's results screen.
function startFlavourText(lobby, roundId, historyEntry, validWords, results) {
  const stillShowing = () => lobbies.get(lobby.code) === lobby && lobby.roundId === roundId && lobby.reveal;
  const updateReveal = (fn) => { if (stillShowing()) fn(lobby.reveal); };

  if (validWords.length > 0) {
    (async () => {
      const funFact = await generateFunFact(validWords);
      if (!funFact) {
        updateReveal(r => { r.funFact = { status: 'failed', text: null }; r.image = { status: 'none', url: null, prompt: null }; });
        if (stillShowing()) broadcastToLobby(lobby, 'game:funFact', { roundId, status: 'failed', text: null });
        return;
      }
      historyEntry.funFact = funFact;
      updateReveal(r => { r.funFact = { status: 'done', text: funFact }; });
      if (stillShowing()) broadcastToLobby(lobby, 'game:funFact', { roundId, status: 'done', text: funFact });

      const prompt = await generateImagePrompt(funFact, validWords);
      const image = prompt ? await generateFunFactImage(prompt) : { error: 'Prompt generation failed' };
      if (image.error) {
        updateReveal(r => { r.image = { status: 'failed', url: null, prompt: null }; });
        if (stillShowing()) broadcastToLobby(lobby, 'game:funFactImage', { roundId, status: 'failed' });
        return;
      }
      const url = await storeImage(lobby, image);
      historyEntry.funFactImage = url;
      historyEntry.funFactImagePrompt = prompt;
      updateReveal(r => { r.image = { status: 'done', url, prompt }; });
      if (stillShowing()) broadcastToLobby(lobby, 'game:funFactImage', { roundId, status: 'done', url, prompt });
      console.log(`Fun fact image ready for lobby ${lobby.code}`);
    })().catch(err => console.error('Fun fact pipeline failed:', err));
  }

  const defPairs = results
    .map(r => ({ visibleId: r.visibleId, submitted: r.word || null, optimal: r.bestWord || null }))
    .filter(p => p.submitted || p.optimal);
  if (defPairs.length > 0) {
    generateWordDefinitions(defPairs).then(definitions => {
      if (!definitions) return;
      historyEntry.wordDefinitions = definitions;
      updateReveal(r => { r.definitions = definitions; });
      if (stillShowing()) broadcastToLobby(lobby, 'game:wordDefinitions', { roundId, definitions });
    }).catch(err => console.error('Word definitions failed:', err));
  }
}

// Keep a generated image in memory and return the URL clients load it from.
// Shrunk for phones when sharp is available: the model's ~1.5 MB WebP becomes
// ~100-250 KB at 768px with no visible difference on a phone screen.
async function storeImage(lobby, { imageData, mimeType }) {
  let buffer = Buffer.from(imageData, 'base64');
  let type = mimeType;
  if (sharp) {
    try {
      buffer = await sharp(buffer).resize({ width: 768, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
      type = 'image/webp';
    } catch (err) {
      console.warn('Image resize failed, sending original:', err.message);
    }
  }
  const id = crypto.randomBytes(12).toString('hex');
  images.set(id, { buffer, mimeType: type, lobbyCode: lobby.code });
  return `/api/images/${id}`;
}

function buildFinalResults(lobby) {
  const standings = buildStandings(lobby);
  const topPoints = standings[0]?.totalPoints;
  const winners = standings.filter(s => s.totalPoints === topPoints);

  // Per-player highlights for the end screen.
  const stats = {};
  for (const s of standings) {
    let bestWord = null;
    let roundsWon = 0;
    let perfectRounds = 0;
    for (const round of lobby.roundHistory) {
      const r = round.results.find(x => x.visibleId === s.visibleId);
      if (!r || !r.word) continue;
      if (!bestWord || r.score > bestWord.score) bestWord = { word: r.word, score: r.score, roundNumber: round.roundNumber };
      if (r.place === 1) roundsWon++;
      if (r.bestPercent === 100) perfectRounds++;
    }
    stats[s.visibleId] = { bestWord, roundsWon, perfectRounds };
  }

  return {
    winners,
    standings,
    stats,
    roundHistory: lobby.roundHistory,
    totalRounds: lobby.settings.totalRounds,
  };
}

// Housekeeping every couple of seconds: connection labels, host hand-off,
// clean-up of players and lobbies nobody is using, and ending a round that
// only waits on players who have gone away.
function sweepLobby(lobby, now = Date.now()) {
  let changed = false;
  const anyoneConnected = humanPlayers(lobby).some(p => lobby.sockets.has(p.visibleId));

  for (const p of Array.from(lobby.players.values())) {
    if (p.isBot) continue;
    const label = connectionLabel(lobby, p, now);
    if (label !== p.lastLabel) {
      p.lastLabel = label;
      changed = true;
    }
    if (anyoneConnected && lobby.status !== 'playing' && p.disconnectedAt && !lobby.sockets.has(p.visibleId)
      && now - p.disconnectedAt > IDLE_REMOVE_MS) {
      removePlayer(lobby, p.visibleId, 'offline too long');
      if (!lobbies.has(lobby.code)) return;
      changed = true;
    }
  }

  const host = lobby.players.get(lobby.hostId);
  const handoffAfter = lobby.status === 'playing' ? HOST_HANDOFF_PLAYING_MS : HOST_HANDOFF_IDLE_MS;
  if (!host || (!lobby.sockets.has(host.visibleId) && host.disconnectedAt && now - host.disconnectedAt > handoffAfter)) {
    if (transferHost(lobby)) {
      sendSnapshotToAll(lobby);
      changed = true;
    }
  }

  if (lobby.status === 'playing' && lobby.roundNumber > 0 && !lobby.revealed) maybeEndRound(lobby);

  if (anyoneConnected) {
    lobby.emptySince = null;
  } else {
    lobby.emptySince = lobby.emptySince || now;
    if (now - lobby.emptySince > EMPTY_LOBBY_MS) {
      deleteLobby(lobby, 'nobody connected');
      return;
    }
  }

  if (changed) broadcastPlayerList(lobby);
}

setInterval(() => {
  const now = Date.now();
  for (const lobby of Array.from(lobbies.values())) {
    try {
      sweepLobby(lobby, now);
    } catch (err) {
      console.error(`Sweep failed for lobby ${lobby.code}:`, err);
    }
  }
}, 2000).unref();

// ============================================================================
// Bot Player Functions
// ============================================================================

// Every difficulty level shares this prompt verbatim. Difficulty comes from the
// model and reasoning setting in BOT_LEVELS, not from the wording. The bot
// benchmark (benchmark/) measures levels with this prompt, so changing it means
// re-running the benchmark.
//
// The model is asked for WORDS ONLY; the server works out which tiles spell them
// (resolveTilesForWord). Requiring the model to emit ordered tile ids was the
// dominant bot failure: it discarded legal words over bookkeeping slips, and it
// costs reasoning budget that is better spent on the actual word puzzle.
//
// Asking for five ranked candidates in one call also beats retrying a single
// guess — the server keeps the best legal one — and it is cheaper.
const BOT_SYSTEM_PROMPT = `Word game: form valid English words from the given letters.

Rules: use each letter tile at most once, and use at least one PLAYER letter. The word must exist in the English Scrabble dictionary (NWL).

Scoring: 1pt=A,E,I,O,U,L,N,R,S,T | 2pt=B,C,D,G,H,M,P | 3pt=F,K,V,W,Y | 4pt=J,X,Z,Qu
A bonus applies to one community letter, described below.

Give 5 DIFFERENT candidate words, ordered by how many points you think they score (highest first). Each must be a word you are confident is in a standard English dictionary, spelled only from the available letters. Include at least one short, very safe word.

Respond with JSON only: {"words":["W1","W2","W3","W4","W5"]}`;

// Ask a bot's LLM for candidate words, best guess first.
// `config` is the model and reasoning setting to use: the bot's level by default;
// the benchmark passes candidate settings instead.
// Returns an array of uppercase words, or null if nothing usable came back.
async function generateBotWord(lobby, botPlayer, rejectedWords = [], timeoutMs = 60000, config = getBotLevel(botPlayer)) {
  const modifier = lobby.modifier;
  const communityDice = lobby.communityDice;

  console.log(`[AI] ${botPlayer.name} (${config.name || config.model}) generating word: community=[${communityDice.map(d => d.letter).join(',')}] private=[${botPlayer.dice.map(d => d.letter).join(',')}] modifier=${modifier.shortName} on community-${modifier.dieIndex}`);

  let userPrompt = `Community letters: ${communityDice.map((d, i) => `${d.letter}${i === modifier.dieIndex ? ' [BONUS]' : ''}`).join(', ')}
Player letters: ${botPlayer.dice.map(d => d.letter).join(', ')}
Bonus on community letter "${communityDice[modifier.dieIndex].letter}": ${modifier.desc}`;

  // Feed rejections back so a retry does not repeat the same dead ends
  if (rejectedWords.length > 0) {
    userPrompt += '\n\nAlready rejected (do not repeat):';
    for (const rejected of rejectedWords) {
      userPrompt += `\n- ${rejected.word} — ${rejected.reason}`;
    }
    userPrompt += '\n\nTry different words.';
  }

  const result = await callOpenRouter([
    { role: 'system', content: BOT_SYSTEM_PROMPT },
    { role: 'user', content: userPrompt }
  ], {
    model: config.model,
    reasoning: config.reasoning,
    maxTokens: config.maxTokens,
    timeout: timeoutMs,
    provider: { sort: 'throughput' },
    label: `AI ${botPlayer.name}`,
  });

  if (result.error) {
    console.error(`[AI] ${botPlayer.name} LLM error:`, result.error);
    return null;
  }

  const content = result.content || '';
  console.log(`[AI] ${botPlayer.name} LLM response: "${content.substring(0, 200)}"`);

  // Scan objects from the end: models that narrate their thinking often restate
  // the JSON, and the last complete object is the final answer.
  const jsonObjects = content.match(/\{[\s\S]*?\}/g) || [];
  for (let i = jsonObjects.length - 1; i >= 0; i--) {
    let parsed;
    try {
      parsed = JSON.parse(jsonObjects[i]);
    } catch (e) {
      continue; // not the JSON we want, try the previous object
    }

    const raw = Array.isArray(parsed.words) ? parsed.words : (parsed.word ? [parsed.word] : []);
    const words = raw
      .map(w => String(w).trim().toUpperCase())
      .filter(w => /^[A-Z]{2,}$/.test(w));
    if (words.length > 0) return words;
  }

  console.log(`[AI] ${botPlayer.name} response had no usable words:`, content.substring(0, 100));
  return null;
}

// Word helpers in the (lobby, player) shape the bot code and the benchmark use.
// The logic lives in lib/words.js and public/js/scoring.js, shared with human
// submissions so every word is scored by the same rules.
function enumerateValidWordsForPlayer(lobby, player) {
  return Words.enumerateValidWords(lobby.communityDice, player?.dice, lobby.modifier);
}

function computeBestWordForPlayer(lobby, player) {
  // Ranking already applies the tie-breaks: highest score, then longest, then
  // alphabetical.
  const best = enumerateValidWordsForPlayer(lobby, player)[0];
  return best ? { word: best.word, score: best.score } : { word: null, score: 0 };
}

function resolveTilesForWord(lobby, player, word) {
  return Words.resolveTilesForWord(lobby.communityDice, player.dice, lobby.modifier, word);
}

// A word the bot can always fall back on when the LLM returns nothing usable in
// time. Aims for `target` × the optimal score so a bot that whiffs still plays
// at roughly its own strength instead of suddenly playing perfectly.
function pickFallbackWordForPlayer(lobby, player, target) {
  const candidates = enumerateValidWordsForPlayer(lobby, player);
  if (candidates.length === 0) return null;

  const wanted = candidates[0].score * target;
  let pick = candidates[0];
  let smallestGap = Infinity;
  for (const candidate of candidates) {
    const gap = Math.abs(candidate.score - wanted);
    if (gap < smallestGap) {
      smallestGap = gap;
      pick = candidate;
    }
  }

  return resolveTilesForWord(lobby, player, pick.word);
}

// Seconds of the round timer to keep in reserve, so a bot's request cannot still
// be in flight when the round is revealed.
const BOT_SUBMIT_MARGIN_SECONDS = 3;
// Below this there is no point starting another request; go straight to the
// fallback word instead.
const BOT_MIN_CALL_MS = 2000;
// Sentinel for "the round ran out of time while we were waiting".
const BOT_DEADLINE = Symbol('bot deadline');

// Race an in-flight bot request against the round clock. A request timeout alone
// is not enough: other players submitting halves the timer *during* the call, so
// a bot that started with a comfortable budget can still be left mid-thought.
// Resolving with BOT_DEADLINE lets the caller abandon the answer and fall back in
// time to still submit. The abandoned request finishes and is discarded.
function raceRoundDeadline(lobby, marginSeconds, promise) {
  let poll;
  const deadline = new Promise(resolve => {
    poll = setInterval(() => {
      if (lobby.revealed || lobby.timerRemaining <= marginSeconds) resolve(BOT_DEADLINE);
    }, 250);
  });
  return Promise.race([promise, deadline]).finally(() => clearInterval(poll));
}

// Pick the best-scoring legal word from an LLM's candidates. The model ranks by
// its own guess at the scores, which is often wrong, so re-rank server-side.
// Illegal candidates are added to rejectedWords with the reason, for the retry.
// Returns the winning validation, or null if no candidate is legal.
// Shared with the bot benchmark, so the benchmark scores bots the way games do.
function pickBestLegalWord(lobby, botPlayer, words, rejectedWords) {
  let best = null;
  for (const word of words) {
    if (Words.isBlocked(word)) {
      rejectedWords.push({ word, reason: 'not allowed' });
      continue;
    }
    const validation = resolveTilesForWord(lobby, botPlayer, word);
    if (validation.isValid) {
      if (!best || validation.score > best.score) best = validation;
    } else {
      rejectedWords.push({ word, reason: validation.reason });
    }
  }
  return best;
}

// Start bot word submission immediately. Runs concurrently with the round timer,
// so a bot gets the whole round to think.
function scheduleBotSubmission(lobby, botPlayer) {
  const level = getBotLevel(botPlayer);
  console.log(`[AI] ${botPlayer.name} starting word generation...`);

  // The round is over once it is revealed, or once the host ends the game or
  // starts a new one. A reset clears the dice and modifier, so carrying on
  // would validate against empty dice and then crash reading the null modifier.
  const roundId = lobby.roundId;
  const roundOver = () => lobby.revealed || lobby.roundId !== roundId;

  (async () => {

    if (roundOver()) {
      console.log(`[AI] ${botPlayer.name} skipped - round already over`);
      return;
    }

    const rejectedWords = []; // fed back so a retry avoids the same dead ends
    let attempts = 0;

    while (attempts < BOT_MAX_ATTEMPTS) {
      attempts++;

      // Never outlive the round. Other players submitting can halve the timer
      // mid-thought, so re-derive the budget on every attempt.
      const budgetMs = (lobby.timerRemaining - BOT_SUBMIT_MARGIN_SECONDS) * 1000;
      if (budgetMs < BOT_MIN_CALL_MS) {
        console.log(`[AI] ${botPlayer.name} not enough time left (${lobby.timerRemaining}s) - falling back`);
        break;
      }

      const words = await raceRoundDeadline(
        lobby,
        BOT_SUBMIT_MARGIN_SECONDS,
        generateBotWord(lobby, botPlayer, rejectedWords, budgetMs)
      );
      if (roundOver()) return;

      if (words === BOT_DEADLINE) {
        console.log(`[AI] ${botPlayer.name} out of time mid-request (${lobby.timerRemaining}s left) - falling back`);
        break;
      }

      if (!words) {
        console.log(`[AI] ${botPlayer.name} attempt ${attempts}: LLM returned no parseable result`);
        continue;
      }

      const best = pickBestLegalWord(lobby, botPlayer, words, rejectedWords);
      if (best) {
        submitBotWord(lobby, botPlayer, best);
        console.log(`[AI] ${botPlayer.name} submitted "${best.word}" (${best.score} pts) from candidates [${words.join(', ')}] after ${attempts} attempt(s)`);
        return;
      }

      console.log(`[AI] ${botPlayer.name} attempt ${attempts}: no legal word among [${words.join(', ')}]`);
    }

    // Safety net so a bot never misses a round. Only reached when the LLM gave
    // us nothing usable in the time available.
    if (roundOver()) return;
    const fallback = pickFallbackWordForPlayer(lobby, botPlayer, level.score);
    if (fallback?.isValid) {
      submitBotWord(lobby, botPlayer, fallback);
      console.log(`[AI] ${botPlayer.name} submitted fallback "${fallback.word}" (${fallback.score} pts) after ${attempts} attempt(s)`);
    } else {
      console.log(`[AI] ${botPlayer.name} has no legal word for these dice`);
    }
  })().catch(err => {
    // Nothing awaits this task, so an uncaught error here would take down the
    // whole server and every lobby on it. Lose this bot's turn instead.
    console.error(`[AI] ${botPlayer.name} word generation failed:`, err);
  });
}

// Submit a bot's word: recorded like a human's, but never halves the timer.
function submitBotWord(lobby, botPlayer, validation) {
  if (lobby.revealed || !lobby.players.has(botPlayer.visibleId)) return;
  recordSubmission(lobby, botPlayer, validation);
}

// ============================================================================
// HTTP routes
// ============================================================================

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime(), activeLobbies: lobbies.size });
});

// Lobby preview for the join screen (someone opening a share link).
app.get('/api/lobby/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const lobby = lobbies.get(code);
  if (!lobby) return res.json({ exists: false, code });
  res.json({
    exists: true,
    code: lobby.code,
    status: lobby.status,
    hostName: lobby.players.get(lobby.hostId)?.name || null,
    playerCount: lobby.players.size,
    roundNumber: lobby.roundNumber,
    totalRounds: lobby.settings.totalRounds,
    // Seats whose owner is disconnected, so someone coming back in a different
    // browser (a chat app's built-in one, another phone) can pick theirs up.
    awayPlayers: humanPlayers(lobby)
      .filter(p => !lobby.sockets.has(p.visibleId))
      .map(p => ({ visibleId: p.visibleId, name: p.name, colorIndex: p.colorIndex, totalPoints: p.totalPoints })),
  });
});

// QR code of a lobby's join link, so people in the room can scan the host's
// phone instead of typing the code. Colours come from the query (hex only).
app.get('/api/qr/:code.svg', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) return res.status(400).end();
  const hex = (v, fallback) => (/^[0-9a-f]{6}$/i.test(String(v || '')) ? `#${v}` : fallback);
  try {
    const svg = await QRCode.toString(`${req.protocol}://${req.get('host')}/play/${code}`, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: hex(req.query.fg, '#000000'), light: hex(req.query.bg, '#ffffff') },
    });
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('image/svg+xml').send(svg);
  } catch (err) {
    res.status(500).end();
  }
});

app.get('/api/images/:id', (req, res) => {
  const image = images.get(req.params.id);
  if (!image) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400, immutable');
  res.type(image.mimeType);
  res.send(image.buffer);
});

// Pages, with link-preview (Open Graph) tags filled in. An invite link names
// the host, so it previews as "Join Sam's game" in chat apps.
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function renderPage(req, res, file, code = null) {
  const origin = `${req.protocol}://${req.get('host')}`;
  const lobby = code ? lobbies.get(String(code).toUpperCase()) : null;
  const host = lobby ? lobby.players.get(lobby.hostId) : null;
  const vars = {
    ORIGIN: escapeHtml(origin),
    OG_URL: escapeHtml(origin + req.path),
    OG_TITLE: escapeHtml(host ? `Join ${host.name}'s game of Scrabble Hold'em` : "Scrabble Hold'em"),
  };
  fs.readFile(path.join(__dirname, 'public', file), 'utf8', (err, html) => {
    if (err) return res.status(500).send('Page unavailable');
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(html.replace(/\{\{(ORIGIN|OG_URL|OG_TITLE)\}\}/g, (_, key) => vars[key]));
  });
}

// The home page is the game's own start screen: name, create or join.
app.get('/', (req, res) => renderPage(req, res, 'player.html'));

// The game itself, with or without a lobby code in the path.
app.get('/play/:code?', (req, res) => renderPage(req, res, 'player.html', req.params.code));

// Legacy routes redirect to /play
app.get(['/board', '/player'], (req, res) => {
  res.redirect('/play');
});

// Anything else goes home.
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/socket.io/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.redirect('/');
});

// ============================================================================
// Socket.IO
// ============================================================================

// The lobby and player a socket currently plays as, or nulls. A socket that
// has been replaced by a newer connection for the same player is ignored.
function socketContext(socket) {
  const { lobbyCode, visibleId } = socket.data || {};
  const lobby = lobbyCode ? lobbies.get(lobbyCode) : null;
  const player = lobby ? lobby.players.get(visibleId) : null;
  if (!lobby || !player || lobby.sockets.get(visibleId) !== socket.id) return { lobby: null, player: null };
  return { lobby, player };
}

// Register an event that needs a seated player (and optionally the host).
function onPlayer(socket, event, { hostOnly = false } = {}, handler) {
  socket.on(event, (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const { lobby, player } = socketContext(socket);
    if (!lobby) {
      reply({ ok: false, message: 'Not in a lobby', resync: true });
      socket.emit('session:lost', { reason: 'not-in-lobby' });
      return;
    }
    if (hostOnly && !player.isHost) {
      reply({ ok: false, message: 'Only the host can do that' });
      return;
    }
    try {
      handler({ lobby, player, data: data || {}, reply });
    } catch (err) {
      console.error(`Handler ${event} failed in lobby ${lobby.code}:`, err);
      reply({ ok: false, message: 'Something went wrong' });
    }
  });
}

// Register an event that works without a seat. Payloads come from the network,
// so nothing about them is trusted: an uncaught error in a handler would take
// down the server, and every game on it.
function onAny(socket, event, handler) {
  socket.on(event, (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      handler(data && typeof data === 'object' ? data : {}, reply);
    } catch (err) {
      console.error(`Handler ${event} failed:`, err);
      reply({ ok: false, message: 'Something went wrong' });
    }
  });
}

// Attach a socket to a player's seat, replacing any older connection.
function seatSocket(socket, lobby, player) {
  // Leave the seat this connection had before, if any, or that game would
  // think the player is still there.
  const { lobby: oldLobby, player: oldPlayer } = socketContext(socket);
  if (oldPlayer && oldPlayer !== player) {
    oldLobby.sockets.delete(oldPlayer.visibleId);
    oldPlayer.disconnectedAt = Date.now();
    broadcastPlayerList(oldLobby);
  }

  const previous = lobby.sockets.get(player.visibleId);
  if (previous && previous !== socket.id) {
    const old = io.sockets.sockets.get(previous);
    if (old) {
      old.data = {};
      old.emit('session:replaced');
    }
  }
  lobby.sockets.set(player.visibleId, socket.id);
  socket.data = { lobbyCode: lobby.code, visibleId: player.visibleId };
  player.disconnectedAt = null;
  player.lastLabel = 'online';
  lobby.emptySince = null;
}

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  // Lets a page that isn't in a game tell a live connection from a dead one.
  onAny(socket, 'conn:check', (data, reply) => reply({ ok: true }));

  onAny(socket, 'lobby:create', (data, reply) => {
    reply({ ok: true });
    const name = cleanName(data.name, 'Host');
    const { lobby, hostId } = createLobby(null, name);
    seatSocket(socket, lobby, lobby.players.get(hostId));
    console.log(`Lobby ${lobby.code} created by ${name}`);
    sendSnapshot(socket, lobby, hostId);
  });

  // Join a lobby, or come back to a seat (after a reload, a dropped
  // connection, or the phone waking up). Always answers with a snapshot.
  // The ack only says the request arrived; the answer is a snapshot or an error.
  onAny(socket, 'lobby:join', (data, reply) => {
    reply({ ok: true });
    const code = String(data.code || '').toUpperCase().trim();
    const lobby = lobbies.get(code);
    if (!lobby) {
      socket.emit('lobby:error', {
        code: 'NOT_FOUND',
        lobbyCode: code,
        bootId: BOOT_ID,
        message: `Lobby ${code || '?'} doesn't exist anymore.`,
      });
      return;
    }

    const existing = data.existingId ? lobby.players.get(data.existingId) : null;
    if (existing && !existing.isBot && data.token && data.token === existing.token) {
      // A tab reconnecting in the background mustn't take the game from the tab
      // or phone being played on. (If the seat is still held by this same tab's
      // previous connection, it's simply coming back.)
      const holder = lobby.sockets.get(existing.visibleId);
      if (data.background && holder && holder !== socket.id && holder !== data.previousSocket) {
        socket.emit('session:replaced');
        return;
      }
      const wasAway = !lobby.sockets.has(existing.visibleId);
      seatSocket(socket, lobby, existing);
      if (data.name && wasAway) {
        // Allow a rename from the join screen, but not mid-game confusion.
        if (lobby.status === 'waiting') existing.name = uniqueName(lobby, cleanName(data.name, existing.name), existing.visibleId);
      }
      console.log(`${existing.name} back in lobby ${code} (${lobby.status})`);
      sendSnapshot(socket, lobby, existing.visibleId);
      broadcastPlayerList(lobby);
      return;
    }

    // Taking back a seat from another browser, which doesn't have its token.
    // Only while nobody is connected to it. The new token retires the old
    // browser's, so the two can't fight over the seat.
    if (data.claimId) {
      const seat = lobby.players.get(data.claimId);
      if (seat && !seat.isBot && !lobby.sockets.has(seat.visibleId)) {
        seat.token = crypto.randomBytes(16).toString('hex');
        seatSocket(socket, lobby, seat);
        console.log(`${seat.name} picked up their seat in lobby ${code} from another browser`);
        sendSnapshot(socket, lobby, seat.visibleId);
        broadcastPlayerList(lobby);
      } else {
        socket.emit('lobby:error', { code: 'SEAT_TAKEN', lobbyCode: code, message: 'That player is already back in the game.' });
      }
      return;
    }

    if (data.rejoinOnly && existing && !existing.isBot) {
      socket.emit('lobby:error', { code: 'SEAT_MOVED', lobbyCode: code, message: `${existing.name} is now playing from another browser.` });
      return;
    }
    if (data.rejoinOnly) {
      // An automatic rejoin whose seat is gone: let the client decide.
      socket.emit('lobby:error', { code: 'SEAT_GONE', lobbyCode: code, message: 'Your spot in this game is gone. Join again?' });
      return;
    }

    // The same join sent twice, because the first answer got lost: one player.
    const joinKey = typeof data.joinKey === 'string' && data.joinKey.length >= 16 ? data.joinKey : null;
    const repeat = joinKey && humanPlayers(lobby).find(p => p.joinKey === joinKey);
    if (repeat) {
      seatSocket(socket, lobby, repeat);
      sendSnapshot(socket, lobby, repeat.visibleId);
      broadcastPlayerList(lobby);
      return;
    }

    if (lobby.players.size >= MAX_PLAYERS) {
      socket.emit('lobby:error', { code: 'FULL', lobbyCode: code, message: `Lobby ${code} is full.` });
      return;
    }

    const name = uniqueName(lobby, cleanName(data.name, `Player ${lobby.players.size + 1}`));
    const player = createPlayer(lobby, { name });
    player.joinKey = joinKey;
    seatSocket(socket, lobby, player);
    // Joining mid-game: play from the current round with zero points.
    if (lobby.status === 'playing' && lobby.roundNumber > 0 && !lobby.revealed) dealPlayer(lobby, player);
    console.log(`${name} joined lobby ${code} (${lobby.status})`);
    applyAutoTimer(lobby);
    sendSnapshot(socket, lobby, player.visibleId);
    broadcastPlayerList(lobby);
    if (lobby.status !== 'waiting') notifyLobby(lobby, `${name} joined the game`);
  });

  // Client asks for a fresh snapshot (e.g. the phone woke up). The ack lets it
  // tell a live connection from one that only looks connected.
  onAny(socket, 'lobby:sync', (data, reply) => {
    const { lobby, player } = socketContext(socket);
    if (!lobby) {
      reply({ ok: false });
      socket.emit('session:lost', { reason: 'not-in-lobby' });
      return;
    }
    sendSnapshot(socket, lobby, player.visibleId);
    reply({ ok: true });
  });

  // Usually sent from the seat itself. If the connection was down when they
  // pressed Leave, it comes later from an unseated socket, with the token.
  onAny(socket, 'lobby:leave', (data, reply) => {
    let { lobby, player } = socketContext(socket);
    if (data.code) {
      lobby = lobbies.get(String(data.code)) || null;
      player = lobby?.players.get(data.existingId);
      if (!player || player.isBot || player.token !== data.token) return reply({ ok: true }); // already gone
    }
    if (!player) return reply({ ok: true });
    if (socketContext(socket).player === player) socket.data = {};
    lobby.sockets.delete(player.visibleId);
    const name = player.name;
    removePlayer(lobby, player.visibleId, 'left');
    if (lobbies.has(lobby.code)) notifyLobby(lobby, `${name} left`);
    reply({ ok: true });
  });

  onPlayer(socket, 'lobby:rename', {}, ({ lobby, player, data, reply }) => {
    if (lobby.status !== 'waiting') return reply({ ok: false, message: 'Names can be changed between games' });
    player.name = uniqueName(lobby, cleanName(data.name, player.name), player.visibleId);
    broadcastPlayerList(lobby);
    reply({ ok: true, name: player.name });
  });

  onPlayer(socket, 'lobby:kick', { hostOnly: true }, ({ lobby, player, data, reply }) => {
    const target = lobby.players.get(data.playerId);
    if (!target || target.visibleId === player.visibleId) return reply({ ok: false });
    const targetSocket = lobby.sockets.get(target.visibleId);
    if (targetSocket) {
      const s = io.sockets.sockets.get(targetSocket);
      if (s) {
        s.data = {};
        s.emit('lobby:kicked', { lobbyCode: lobby.code });
      }
    }
    removePlayer(lobby, target.visibleId, 'removed by host');
    if (!target.isBot && lobbies.has(lobby.code)) notifyLobby(lobby, `${target.name} was removed`);
    reply({ ok: true });
  });

  onPlayer(socket, 'lobby:updateSettings', { hostOnly: true }, ({ lobby, data, reply }) => {
    if (lobby.status !== 'waiting') return reply({ ok: false });
    if (data.totalRounds) {
      lobby.settings.totalRounds = Math.min(20, Math.max(3, Math.round(Number(data.totalRounds)) || 10));
    }
    if (data.timerMode === 'auto') {
      lobby.settings.timerMode = 'auto';
      lobby.settings.timerDuration = getRecommendedTimerSeconds(humanPlayers(lobby).length);
    } else if (data.timerDuration) {
      const maxTimer = getMaxTimer(humanPlayers(lobby).length);
      lobby.settings.timerMode = 'custom';
      lobby.settings.timerDuration = Math.min(maxTimer, Math.max(30, Math.round(Number(data.timerDuration)) || 75));
    }
    broadcastToLobby(lobby, 'lobby:settingsUpdated', lobby.settings);
    reply({ ok: true, settings: lobby.settings });
  });

  onPlayer(socket, 'lobby:addBot', { hostOnly: true }, ({ lobby, data, reply }) => {
    if (lobby.status !== 'waiting') return reply({ ok: false, message: 'Bots can only join between games' });
    if (lobby.players.size >= MAX_PLAYERS) return reply({ ok: false, message: 'Lobby is full' });

    // Difficulty level 1-5 (BOT_LEVELS). Older clients send 'easy'/'hard'.
    const requested = Number(data.level) || LEGACY_BOT_DIFFICULTY[data.difficulty] || DEFAULT_BOT_LEVEL;
    const level = getBotLevel({ botLevel: requested });

    // Pick a random name no other bot in the lobby has, at any level, so two
    // bots never differ only by their level emoji.
    const usedNames = Array.from(lobby.players.values()).filter(p => p.isBot).map(p => p.name);
    const availableNames = BOT_NAMES.filter(n => !usedNames.some(used => used.startsWith(`🤖 ${n} `)));
    const botName = availableNames.length > 0
      ? `🤖 ${availableNames[Math.floor(Math.random() * availableNames.length)]} ${level.emoji}`
      : `🤖 Bot ${usedNames.length + 1} ${level.emoji}`;

    const bot = createPlayer(lobby, { name: botName, isBot: true, botLevel: level.level });
    console.log(`[AI] Added AI player ${bot.visibleId} (level ${level.level} ${level.name}, ${level.model}) to lobby ${lobby.code}`);
    broadcastPlayerList(lobby);
    reply({ ok: true });
  });

  onPlayer(socket, 'lobby:removeBot', { hostOnly: true }, ({ lobby, data, reply }) => {
    const bot = lobby.players.get(data.botId);
    if (!bot?.isBot) return reply({ ok: false });
    if (lobby.status !== 'waiting') return reply({ ok: false, message: 'Bots can only leave between games' });
    removePlayer(lobby, bot.visibleId, 'bot removed');
    reply({ ok: true });
  });

  onPlayer(socket, 'game:start', { hostOnly: true }, ({ lobby, reply }) => {
    if (lobby.status !== 'waiting') return reply({ ok: false, message: 'Game already started' });

    lobby.status = 'playing';
    lobby.roundNumber = 0;
    lobby.roundHistory = [];
    lobby.finalResults = null;
    lobby.players.forEach(p => { p.totalPoints = 0; });
    lobby.countdownEndsAt = Date.now() + COUNTDOWN_MS;
    const startId = ++lobby.roundId;
    console.log(`Game starting in lobby ${lobby.code} with ${lobby.players.size} players`);

    broadcastToLobby(lobby, 'game:starting', { totalRounds: lobby.settings.totalRounds, countdownMs: COUNTDOWN_MS });
    broadcastPlayerList(lobby);
    reply({ ok: true });

    setTimeout(() => {
      // The host may have ended the game during the countdown.
      if (lobbies.get(lobby.code) !== lobby || lobby.roundId !== startId || lobby.status !== 'playing') return;
      lobby.countdownEndsAt = null;
      startNewRound(lobby);
    }, COUNTDOWN_MS);
  });

  onPlayer(socket, 'game:nextRound', { hostOnly: true }, ({ lobby, data, reply }) => {
    if (lobby.status !== 'playing' || !lobby.revealed) return reply({ ok: false });
    if (lobby.roundNumber >= lobby.settings.totalRounds) return reply({ ok: false });
    // Ignore a stale double-tap from the previous results screen.
    if (data.fromRound && Number(data.fromRound) !== lobby.roundNumber) return reply({ ok: false });
    moveOn(lobby);
    reply({ ok: true });
  });

  // "I've seen the results": see updateAutoNext.
  onPlayer(socket, 'player:ready', {}, ({ lobby, player, data, reply }) => {
    if (lobby.status !== 'playing' || !lobby.revealed) return reply({ ok: false });
    if (data.roundId && Number(data.roundId) !== lobby.roundId) return reply({ ok: false });
    if (data.ready === false) lobby.ready.delete(player.visibleId);
    else lobby.ready.add(player.visibleId);
    broadcastPlayerList(lobby);
    reply({ ok: true });
  });

  onPlayer(socket, 'player:submitWord', {}, ({ lobby, player, data, reply }) => {
    if (lobby.status !== 'playing' || lobby.roundNumber === 0) return reply({ ok: false, message: 'No round in progress' });
    if (lobby.revealed) return reply({ ok: false, message: 'Round already ended' });
    if (data.roundId && Number(data.roundId) !== lobby.roundId) return reply({ ok: false, message: 'That round is over', resync: true });

    const validation = Words.scoreSubmission(lobby.communityDice, player.dice, lobby.modifier, data.tileIds);
    if (!validation.isValid) {
      return reply({ ok: false, message: validation.reason === 'not in dictionary' ? `${validation.word} isn't in the dictionary` : `Can't submit: ${validation.reason}` });
    }
    const isNew = recordSubmission(lobby, player, validation);
    console.log(`${player.name} ${isNew ? 'submitted' : 'changed to'} "${validation.word}" (${validation.score} pts)`);
    reply({ ok: true, word: validation.word, score: validation.score, breakdown: validation.breakdown, tileIds: validation.tileIds });
  });

  // The word a player is building but hasn't submitted yet, so it can still
  // count if time runs out. Fire-and-forget; validated only at the buzzer.
  onAny(socket, 'player:draft', (data) => {
    const { lobby, player } = socketContext(socket);
    if (!lobby) return;
    if (lobby.status !== 'playing' || lobby.revealed || Number(data.roundId) !== lobby.roundId) return;
    const tileIds = Array.isArray(data.tileIds) ? data.tileIds.slice(0, 8).filter(id => typeof id === 'string' && id.length < 16) : [];
    if (tileIds.length >= 2) lobby.playerDrafts.set(player.visibleId, tileIds);
    else lobby.playerDrafts.delete(player.visibleId);
  });

  // Re-roll one private die (once per round, before submitting).
  onPlayer(socket, 'player:reroll', {}, ({ lobby, player, data, reply }) => {
    if (lobby.status !== 'playing' || lobby.roundNumber === 0 || lobby.revealed) return reply({ ok: false, message: 'Round already ended' });
    if (lobby.playerSubmissions.has(player.visibleId)) return reply({ ok: false, message: 'Already submitted' });
    if (player.hasRerolled) return reply({ ok: false, message: 'Re-roll already used this round' });
    const dieIndex = Number(data.dieIndex);
    if (![0, 1, 2].includes(dieIndex) || !player.dice[dieIndex]) return reply({ ok: false, message: 'Invalid die' });

    const oldLetter = player.dice[dieIndex].letter;
    let newDie = drawLetter(lobby);
    for (let tries = 0; newDie.letter === oldLetter && tries < 10; tries++) newDie = drawLetter(lobby);
    player.dice[dieIndex] = newDie;
    player.hasRerolled = true;
    // The word being spelled used the old letter there: don't count it as is.
    if (lobby.playerDrafts.get(player.visibleId)?.includes(`player-${dieIndex}`)) lobby.playerDrafts.delete(player.visibleId);
    updateBestWord(lobby, player);
    console.log(`${player.name} re-rolled die ${dieIndex}: ${oldLetter} → ${newDie.letter}`);
    reply({ ok: true, dieIndex, newDie: { letter: newDie.letter, points: newDie.points } });
  });

  onPlayer(socket, 'game:viewFinalResults', { hostOnly: true }, ({ lobby, reply }) => {
    if (lobby.status !== 'playing' || !lobby.revealed || lobby.roundNumber < lobby.settings.totalRounds) return reply({ ok: false });
    moveOn(lobby);
    reply({ ok: true });
  });

  onPlayer(socket, 'game:endEarly', { hostOnly: true }, ({ lobby, reply }) => {
    if (lobby.status !== 'playing') return reply({ ok: false });
    console.log(`Host ending game early in lobby ${lobby.code}`);
    resetGame(lobby);
    applyAutoTimer(lobby);
    sendSnapshotToAll(lobby);
    notifyLobby(lobby, 'The host ended the game');
    reply({ ok: true });
  });

  onPlayer(socket, 'game:playAgain', { hostOnly: true }, ({ lobby, reply }) => {
    if (lobby.status !== 'finished') return reply({ ok: false });
    resetGame(lobby);
    applyAutoTimer(lobby);
    sendSnapshotToAll(lobby);
    console.log(`Lobby ${lobby.code} reset for new game`);
    reply({ ok: true });
  });

  socket.on('disconnect', (reason) => {
    const { lobbyCode, visibleId } = socket.data || {};
    const lobby = lobbyCode ? lobbies.get(lobbyCode) : null;
    // Only the player's current connection counts. An old connection closing
    // after the player already reconnected (common on phones: the dead socket
    // times out seconds after the new one joins) must not unseat them.
    if (lobby && lobby.sockets.get(visibleId) === socket.id) {
      const player = lobby.players.get(visibleId);
      lobby.sockets.delete(visibleId);
      if (player) {
        player.disconnectedAt = Date.now();
        console.log(`${player.name} disconnected from lobby ${lobby.code} (${reason})`);
        broadcastPlayerList(lobby);
      }
    }
  });
});

// Get local IP address for display
function getLocalIP() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

const PORT = process.env.PORT || 3000;

// Listen only when run directly (`node server.js`). The bot benchmark
// (benchmark/run.js) requires this file for the bot functions below.
if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('\n🎲 Scrabble Hold\'em Server Started!\n');
    console.log(`🎮 Play:     http://${getLocalIP()}:${PORT}`);
    console.log(`⏰ Started:  ${new Date().toISOString()}`);
    console.log('Note: Lobbies are stored in memory. Server restart = lobbies lost.\n');
    // Slow on a small instance, so done now rather than before listening.
    setImmediate(() => {
      Words.warmUp();
      dictionaryFile.br().catch(() => {}); // the route reports failures
    });
  });
}

// Render sends SIGTERM before replacing the instance on a deploy. Games live
// in memory, so tell everyone rather than letting the game vanish silently.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, closing ${lobbies.size} lobbies`);
  for (const lobby of lobbies.values()) {
    notifyLobby(lobby, 'The server is restarting for an update. This game will end; start a new one in a minute.', 'error');
  }
  setTimeout(() => process.exit(0), 1500).unref();
  io.close();
}
if (require.main === module) {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  BOT_LEVELS,
  BOT_MAX_ATTEMPTS,
  BOT_SYSTEM_PROMPT,
  LETTERS,
  MODIFIERS,
  createLobby,
  resetDeck,
  rollCommunityDice,
  rollModifier,
  rollPlayerDice,
  computeBestWordForPlayer,
  generateBotWord,
  pickBestLegalWord,
  pickFallbackWordForPlayer,
};
