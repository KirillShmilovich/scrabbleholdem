// Dictionary, word search and server-side word scoring.
const fs = require('fs');
const path = require('path');
const Scoring = require('../public/js/scoring.js');

const WORDS_PATH = path.join(__dirname, '..', 'data', 'words.txt');

// NWL2023, uppercase.
const dictionary = new Set();
// The same words in order, for prefix lookups in the word search. Sorted on
// first use (or by `warmUp` once the server is listening) to keep cold starts
// short on a small instance.
let sortedWords = null;
try {
  for (const line of fs.readFileSync(WORDS_PATH, 'utf8').split('\n')) {
    const word = line.trim().toUpperCase();
    if (word.length >= 2) dictionary.add(word);
  }
  console.log(`📚 Dictionary loaded: ${dictionary.size} words`);
} catch (err) {
  console.error('Failed to load dictionary:', err.message);
}

function warmUp() {
  sortedWords ||= Array.from(dictionary).sort();
}

// True if some dictionary word starts with `prefix` (binary search).
function hasPrefix(prefix) {
  if (!sortedWords) warmUp();
  let lo = 0;
  let hi = sortedWords.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedWords[mid] < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo < sortedWords.length && sortedWords[lo].startsWith(prefix);
}

// Words bots never play and the results never suggest as "best possible":
// slurs and the crudest vulgarities. People can still play them; the server
// just won't put them on everyone's screen unprompted.
const BLOCKED_PREFIXES = ['FUCK', 'SHIT', 'CUNT', 'BITCH', 'WHORE', 'SLUT', 'FAGGOT', 'TWAT', 'WANK', 'JIZZ', 'DILDO', 'PORN', 'NIGG'];
const BLOCKED_WORDS = new Set([
  'NAZI', 'NAZIS', 'FAG', 'FAGS', 'FAGGED', 'FAGGING', 'DYKE', 'DYKES', 'DYKED', 'CHINK', 'CHINKS', 'GOOK', 'GOOKS', 'GOOKY',
  'KRAUT', 'KRAUTS', 'COON', 'COONS', 'COONSHIT', 'COONSHITS', 'RETARD', 'RETARDS', 'RETARDED', 'TRANNY', 'TRANNIE', 'TRANNIES',
  'SPAZ', 'SPAZZ', 'SPAZES', 'SPAZZES', 'SPAZZED', 'SPAZZING', 'SPASTIC', 'SPASTICS', 'GYP', 'GYPS', 'GYPPED', 'GYPPING',
  'RAPE', 'RAPED', 'RAPES', 'RAPER', 'RAPERS', 'RAPING', 'RAPIST', 'RAPISTS', 'CUM', 'CUMS', 'CUMMING', 'CLIT', 'CLITS',
  'SHAT', 'SHITE', 'SHITES', 'COCKS', 'DICKS', 'TITS', 'BOOBS', 'ANUS', 'ANAL', 'INCEST', 'HITLER',
]);
function isBlocked(word) {
  const w = String(word || '').toUpperCase();
  return BLOCKED_WORDS.has(w) || BLOCKED_PREFIXES.some(p => w.startsWith(p));
}

// A player's full tile set: the 5 community dice plus their 3 private dice.
function buildTiles(communityDice, playerDice, modifier) {
  const tiles = [];
  const add = (die, source, index) => {
    if (!die || !die.letter) return;
    const letter = String(die.letter);
    tiles.push({
      id: `${source}-${index}`,
      source,
      index,
      letter,
      upper: letter.toUpperCase(),
      points: Number(die.points) || 0,
      isModifier: source === 'community' && !!modifier && index === modifier.dieIndex,
    });
  };
  (communityDice || []).forEach((die, i) => add(die, 'community', i));
  (playerDice || []).forEach((die, i) => add(die, 'player', i));
  return tiles;
}

// Every word a player could legally make with its best achievable score,
// highest first (ties: longer, then alphabetical). Depth-first over tile
// orderings, pruning any prefix no dictionary word starts with.
function enumerateValidWords(communityDice, playerDice, modifier) {
  const tiles = buildTiles(communityDice, playerDice, modifier);
  const used = new Array(tiles.length).fill(false);
  const sequence = [];
  const bestByWord = new Map();

  const dfs = (word, usedPlayerTile) => {
    for (let i = 0; i < tiles.length; i++) {
      if (used[i]) continue;
      const tile = tiles[i];
      const next = word + tile.upper;
      if (!hasPrefix(next)) continue;

      used[i] = true;
      sequence.push(tile);
      const nextUsedPlayer = usedPlayerTile || tile.source === 'player';

      if (nextUsedPlayer && next.length >= 2 && dictionary.has(next)) {
        const { score } = Scoring.scoreTiles(sequence, modifier);
        if (!bestByWord.has(next) || score > bestByWord.get(next)) bestByWord.set(next, score);
      }
      if (sequence.length < tiles.length) dfs(next, nextUsedPlayer);

      sequence.pop();
      used[i] = false;
    }
  };
  dfs('', false);

  return Array.from(bestByWord, ([word, score]) => ({ word, score }))
    .filter(w => !isBlocked(w.word))
    .sort((a, b) => b.score - a.score || b.word.length - a.word.length || a.word.localeCompare(b.word));
}

// Validate and score a word spelled with specific tiles. Shared by human and
// bot submissions, so both are scored by exactly the same rules.
// Returns { isValid: true, word, score, breakdown, tileIds } or { isValid: false, reason }.
function scoreSubmission(communityDice, playerDice, modifier, tileIds) {
  const tiles = Scoring.tilesFromIds(tileIds, communityDice, playerDice, modifier);
  if (!tiles || tiles.length === 0) return { isValid: false, reason: 'invalid tiles' };

  const word = tiles.map(t => t.letter).join('').toUpperCase();
  if (word.length < 2) return { isValid: false, reason: 'too short' };
  if (!dictionary.has(word)) return { isValid: false, reason: 'not in dictionary', word };
  if (!tiles.some(t => t.source === 'player')) return { isValid: false, reason: 'must use player die', word };

  const result = Scoring.scoreTiles(tiles, modifier);
  return {
    isValid: true,
    word,
    score: result.score,
    breakdown: Scoring.breakdownText(result),
    tileIds: tiles.map(t => t.id),
  };
}

// Find the highest-scoring way to spell `word` from a player's tiles.
// Returns the same shape as scoreSubmission.
function resolveTilesForWord(communityDice, playerDice, modifier, word) {
  const target = String(word || '').toUpperCase();
  if (!target || !dictionary.has(target)) return { isValid: false, reason: 'not in dictionary' };

  const tiles = buildTiles(communityDice, playerDice, modifier);
  const used = new Array(tiles.length).fill(false);
  const sequence = [];
  let bestIds = null;
  let bestScore = -Infinity;

  const dfs = (pos, usedPlayerTile) => {
    if (pos === target.length) {
      if (!usedPlayerTile) return; // must use at least one private die
      const { score } = Scoring.scoreTiles(sequence, modifier);
      if (score > bestScore) {
        bestScore = score;
        bestIds = sequence.map(t => t.id);
      }
      return;
    }
    for (let i = 0; i < tiles.length; i++) {
      if (used[i]) continue;
      const tile = tiles[i];
      if (!target.startsWith(tile.upper, pos)) continue; // "Qu" covers two letters
      used[i] = true;
      sequence.push(tile);
      dfs(pos + tile.upper.length, usedPlayerTile || tile.source === 'player');
      sequence.pop();
      used[i] = false;
    }
  };
  dfs(0, false);

  if (!bestIds) return { isValid: false, reason: 'cannot be spelled from available letters' };
  return scoreSubmission(communityDice, playerDice, modifier, bestIds);
}

module.exports = {
  dictionary,
  WORDS_PATH,
  hasPrefix,
  warmUp,
  isBlocked,
  enumerateValidWords,
  scoreSubmission,
  resolveTilesForWord,
};
