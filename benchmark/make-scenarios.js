// Generates benchmark/scenarios.json: the fixed rounds every bot candidate plays.
//
// Rounds are dealt by the game's own code (deck, balancing, modifier rotation),
// played out as consecutive rounds of simulated games so the deck runs down the
// way it does in real play. Math.random is swapped for a seeded generator, so the
// same seed always deals the same rounds.
//
// The committed scenarios.json is the benchmark. Regenerating it (new seed, more
// rounds, or after a rule change) makes new results incomparable with old ones,
// so note it in RESULTS.md and re-run every level.
//
// Usage: node benchmark/make-scenarios.js [games=20] [roundsPerGame=10] [seed=20261207]
const fs = require('fs');
const path = require('path');

const games = Number(process.argv[2] || 20);
const roundsPerGame = Number(process.argv[3] || 10);
const seed = Number(process.argv[4] || 20261207);

// mulberry32: small, fast, good enough for dealing dice
function seeded(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

console.log = () => {}; // server.js logs on load
const game = require('../server.js');

const realRandom = Math.random;
Math.random = seeded(seed);
const scenarios = [];
for (let g = 0; g < games; g++) {
  const { lobby } = game.createLobby('benchmark', 'benchmark');
  game.resetDeck(lobby);
  for (let r = 0; r < roundsPerGame; r++) {
    const community = game.rollCommunityDice(lobby);
    const modifier = game.rollModifier(lobby);
    const player = game.rollPlayerDice(lobby);
    scenarios.push({
      id: scenarios.length,
      community: community.map(d => d.letter),
      player: player.map(d => d.letter),
      bonus: { die: modifier.dieIndex, modifier: modifier.name },
    });
  }
}
Math.random = realRandom;

const out = path.join(__dirname, 'scenarios.json');
fs.writeFileSync(out, JSON.stringify({ seed, games, roundsPerGame, scenarios }, null, 0)
  .replace(/\{"id"/g, '\n{"id"') + '\n');
process.stdout.write(`Wrote ${scenarios.length} scenarios to ${path.relative(process.cwd(), out)}\n`);
process.exit(0);
