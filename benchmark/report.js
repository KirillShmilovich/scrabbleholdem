// Summarises benchmark results as a Markdown table, strongest candidate first.
// Rows marked with a level are the settings BOT_LEVELS in server.js uses now.
//
// Usage: node benchmark/report.js [results.jsonl ...]   (default: newest file in results/)
const fs = require('fs');
const path = require('path');

const resultsDir = path.join(__dirname, 'results');
let files = process.argv.slice(2);
if (!files.length) {
  const newest = fs.readdirSync(resultsDir).filter(f => f.endsWith('.jsonl')).sort().pop();
  if (!newest) { console.error('No results in benchmark/results/'); process.exit(1); }
  files = [path.join(resultsDir, newest)];
}

// Latest row wins if a candidate played a scenario more than once.
const rows = new Map();
for (const f of files) {
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (/credits/i.test(r.error || '')) continue; // refused for billing, not a real attempt
    rows.set(`${r.candidate}\u0000${r.scenario}`, r);
  }
}

const log = console.log;
console.log = console.warn = () => {};
const { BOT_LEVELS } = require('../server.js');
console.log = log;
const sameSettings = (a, b) => a.model === b.model && JSON.stringify(a.reasoning) === JSON.stringify(b.reasoning);

const byCandidate = new Map();
for (const r of rows.values()) {
  if (!byCandidate.has(r.candidate)) byCandidate.set(r.candidate, []);
  byCandidate.get(r.candidate).push(r);
}

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
const summary = [...byCandidate.entries()].map(([candidate, rs]) => {
  const n = rs.length;
  const mean = rs.reduce((s, r) => s + r.share, 0) / n;
  const sd = Math.sqrt(rs.reduce((s, r) => s + (r.share - mean) ** 2, 0) / Math.max(n - 1, 1));
  const ms = rs.map(r => r.ms).sort((a, b) => a - b);
  const level = BOT_LEVELS.find(l => sameSettings(l, rs[0]));
  return {
    candidate, model: rs[0].model, reasoning: rs[0].reasoning, n, mean,
    ci: 1.96 * sd / Math.sqrt(n),
    found: rs.filter(r => r.word).length / n,
    p50: pct(ms, 0.5) / 1000, p90: pct(ms, 0.9) / 1000,
    cost: rs.reduce((s, r) => s + r.cost, 0) / n,
    level,
  };
}).sort((a, b) => b.mean - a.mean);

const reasoningText = r => (r?.enabled === false ? 'off' : r?.effort ? `effort ${r.effort}` : JSON.stringify(r));
const out = [
  '| Level | Candidate | Model | Reasoning | Rounds | Score (95% CI) | Found a word | Turn p50 / p90 | $ per turn |',
  '|---|---|---|---|---|---|---|---|---|',
  ...summary.map(s => `| ${s.level ? `${s.level.level} ${s.level.name}` : ''} | ${s.candidate} | \`${s.model}\` | ${reasoningText(s.reasoning)} | ${s.n} | ` +
    `**${(s.mean * 100).toFixed(1)}%** ± ${(s.ci * 100).toFixed(1)} | ${(s.found * 100).toFixed(0)}% | ${s.p50.toFixed(1)}s / ${s.p90.toFixed(1)}s | $${s.cost.toFixed(5)} |`),
];
log(out.join('\n'));
