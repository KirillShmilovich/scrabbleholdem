// Summarises benchmark results as a Markdown table, strongest candidate first.
// Rows marked with a level are the settings BOT_LEVELS in server.js uses now.
//
// Rounds are scored at the game's attempt limit (BOT_MAX_ATTEMPTS), or --attempts:
// a round whose first legal word came on a later attempt counts as a miss, as it
// would in a game. Rounds played under a lower limit than that can't be
// re-scored upward; the Tries column shows the limit a candidate actually had.
//
// Usage: node benchmark/report.js [--attempts n] [results.jsonl ...]
//   With no files, reads the newest file in results/. With several, a later
//   file's row replaces an earlier one for the same candidate and scenario.
const fs = require('fs');
const path = require('path');

const log = console.log;
console.log = console.warn = () => {};
const { BOT_LEVELS, BOT_MAX_ATTEMPTS } = require('../server.js');
console.log = log;

const argv = process.argv.slice(2);
let limit = BOT_MAX_ATTEMPTS;
const files = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--attempts') limit = Number(argv[++i]);
  // Paths can be given from the current directory or from benchmark/, so
  // `results/x.jsonl` works from the repo root as well as from benchmark/.
  else files.push(fs.existsSync(argv[i]) ? argv[i] : path.join(__dirname, argv[i]));
}
const resultsDir = path.join(__dirname, 'results');
if (!files.length) {
  const newest = fs.readdirSync(resultsDir).filter(f => f.endsWith('.jsonl')).sort().pop();
  if (!newest) { console.error('No results in benchmark/results/'); process.exit(1); }
  files.push(path.join(resultsDir, newest));
}

// Rounds in a default game, for the cost-per-game column.
const ROUNDS_PER_GAME = 10;

const rows = new Map();
for (const f of files) {
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (/credits/i.test(r.error || '')) continue; // refused for billing, not a real attempt
    rows.set(`${r.candidate}\u0000${r.scenario}`, r);
  }
}

const sameSettings = (a, b) => a.model === b.model && JSON.stringify(a.reasoning) === JSON.stringify(b.reasoning);
const byCandidate = new Map();
for (const r of rows.values()) {
  if (!byCandidate.has(r.candidate)) byCandidate.set(r.candidate, []);
  byCandidate.get(r.candidate).push(r);
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
const summary = [...byCandidate.entries()].map(([candidate, rs]) => {
  const n = rs.length;
  // Score each round as the game would at `limit` attempts. Rows from before
  // runs recorded their limit were played with 2.
  const counted = rs.map(r => {
    const found = r.word && r.attempts <= limit;
    // Calls past the limit would not have been made; scale their cost out.
    const cost = r.attempts > limit ? r.cost * limit / r.attempts : r.cost;
    return { share: found ? r.share : 0, found, cost, ms: r.ms };
  });
  const mean = counted.reduce((s, r) => s + r.share, 0) / n;
  const sd = Math.sqrt(counted.reduce((s, r) => s + (r.share - mean) ** 2, 0) / Math.max(n - 1, 1));
  const ms = counted.map(r => r.ms).sort((a, b) => a - b);
  const costPerTurn = counted.reduce((s, r) => s + r.cost, 0) / n;
  return {
    candidate, model: rs[0].model, reasoning: rs[0].reasoning, n, mean,
    ci: 1.96 * sd / Math.sqrt(n),
    found: counted.filter(r => r.found).length / n,
    tries: Math.min(limit, ...rs.map(r => r.maxAttempts || 2)),
    p50: pct(ms, 0.5) / 1000, p90: pct(ms, 0.9) / 1000, max: ms[ms.length - 1] / 1000,
    costPerTurn,
    costPerGame: costPerTurn * ROUNDS_PER_GAME,
    level: BOT_LEVELS.find(l => sameSettings(l, rs[0])),
  };
}).sort((a, b) => b.mean - a.mean);

const reasoningText = r => (r?.enabled === false ? 'off' : r?.effort ? `effort ${r.effort}` : JSON.stringify(r));
const out = [
  `Scored at up to ${limit} LLM calls per round. "$ per game" is one bot over a ${ROUNDS_PER_GAME}-round game.`,
  '',
  '| Level | Candidate | Model | Reasoning | Rounds | Tries | Score (95% CI) | Found a word | Turn p50 / p90 / max | $ per turn | $ per game |',
  '|---|---|---|---|---|---|---|---|---|---|---|',
  ...summary.map(s => `| ${s.level ? `${s.level.level} ${s.level.name}` : ''} | ${s.candidate} | \`${s.model}\` | ${reasoningText(s.reasoning)} | ${s.n} | ${s.tries} | ` +
    `**${(s.mean * 100).toFixed(1)}%** ± ${(s.ci * 100).toFixed(1)} | ${(s.found * 100).toFixed(1)}% | ${s.p50.toFixed(1)}s / ${s.p90.toFixed(1)}s / ${s.max.toFixed(1)}s | ` +
    `$${s.costPerTurn.toFixed(5)} | $${s.costPerGame.toFixed(4)} |`),
];
log(out.join('\n'));
