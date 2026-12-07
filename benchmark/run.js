// Bot benchmark runner. Plays each candidate (model + reasoning setting) through
// every round in scenarios.json using the game's own bot code: the same prompt
// (generateBotWord), the same re-ranking of candidates (pickBestLegalWord), and
// the same retries with rejected words fed back (BOT_MAX_ATTEMPTS). A round scores the share
// of that round's best possible score the bot's word was worth, or 0 if the LLM
// never produced a legal word (in a game the fallback would cover that).
//
// Writes one JSON line per round to the results file (appending, so candidates
// can be added to a run later); summarise with report.js.
//
// Needs OPENROUTER_API_KEY. Costs real money: see README.md for rough costs.
//
// Usage: node benchmark/run.js [options]
//   --candidates <file>  candidate list (default benchmark/candidates.json)
//   --only <labels>      comma-separated candidate labels to run
//   --rounds <n>         play only the first n scenarios
//   --budget <usd>       stop starting rounds once this much is spent (default 2)
//   --parallel <n>       candidates run at the same time (default 4)
//   --concurrency <n>    rounds in flight per candidate (default 4)
//   --out <file>         results file (default benchmark/results/<today>.jsonl)
//   --attempts <n>       LLM calls per round (default: the game's BOT_MAX_ATTEMPTS).
//                        Each row records attempts used, so one run at a high
//                        limit shows how any lower limit would have done.
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const today = new Date().toISOString().slice(0, 10);
const opts = {
  candidates: args.candidates || path.join(__dirname, 'candidates.json'),
  only: args.only ? args.only.split(',').map(s => s.trim()) : null,
  rounds: args.rounds ? Number(args.rounds) : Infinity,
  budget: Number(args.budget || 2),
  parallel: Number(args.parallel || 4),
  concurrency: Number(args.concurrency || 4),
  out: args.out || path.join(__dirname, 'results', `${today}.jsonl`),
  attempts: args.attempts ? Number(args.attempts) : null,
};
// Per-call timeout. Real rounds give a bot up to the round timer (75s by default)
// minus a margin; a candidate this slow would be unplayable anyway.
const CALL_TIMEOUT_MS = 45000;
// Give up on a candidate whose median turn is slower than this after 8 rounds.
const MAX_MEDIAN_MS = 15000;

if (!process.env.OPENROUTER_API_KEY) {
  console.error('OPENROUTER_API_KEY is not set');
  process.exit(1);
}

// Record the usage of every OpenRouter call made while playing a round.
const als = new AsyncLocalStorage();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  const calls = als.getStore();
  if (calls && String(url).includes('openrouter.ai')) {
    try {
      const body = await res.clone().json();
      calls.push({
        cost: body.usage?.cost || 0,
        finish: body.choices?.[0]?.finish_reason || null,
        error: body.error ? String(body.error.message || body.error) : null,
      });
    } catch {
      calls.push({ cost: 0, finish: null, error: `HTTP ${res.status}` });
    }
  }
  return res;
};

// The game logs every bot step; keep the benchmark's output readable.
const log = console.log.bind(console);
console.log = console.warn = console.error = () => {};
const game = require('../server.js');
const maxAttempts = opts.attempts || game.BOT_MAX_ATTEMPTS;

const { scenarios } = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));
let candidates = JSON.parse(fs.readFileSync(opts.candidates, 'utf8'));
if (opts.only) candidates = candidates.filter(c => opts.only.includes(c.label));
if (!candidates.length) { log('No candidates selected'); process.exit(1); }

function buildRound(s) {
  const die = letter => ({ ...game.LETTERS.find(l => l.letter === letter) });
  const lobby = {
    communityDice: s.community.map(die),
    modifier: { ...game.MODIFIERS.find(m => m.name === s.bonus.modifier), dieIndex: s.bonus.die },
  };
  const bot = { visibleId: 'benchmark', name: 'Benchmark', isBot: true, dice: s.player.map(die) };
  const best = game.computeBestWordForPlayer(lobby, bot);
  return { id: s.id, lobby, bot, best };
}
const rounds = scenarios.slice(0, opts.rounds).map(buildRound);

// One bot turn, as scheduleBotSubmission plays it minus the round clock.
async function playRound(candidate, round) {
  const rejected = [];
  let pick = null, attempts = 0;
  while (attempts < maxAttempts && !pick) {
    attempts++;
    const words = await game.generateBotWord(round.lobby, round.bot, rejected, CALL_TIMEOUT_MS, candidate);
    if (words) pick = game.pickBestLegalWord(round.lobby, round.bot, words, rejected);
  }
  return { pick, attempts };
}

let spent = 0;
let stopAll = null;
fs.mkdirSync(path.dirname(opts.out), { recursive: true });

async function runCandidate(candidate) {
  const done = [];
  let next = 0, stop = null, cost = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: opts.concurrency }, async () => {
    while (next < rounds.length && !stop && !stopAll) {
      if (spent >= opts.budget) { stopAll = `budget of $${opts.budget} reached`; break; }
      const round = rounds[next++];
      const calls = [];
      const t0 = Date.now();
      const { pick, attempts } = await als.run(calls, () => playRound(candidate, round));
      const ms = Date.now() - t0;
      const roundCost = calls.reduce((s, c) => s + c.cost, 0);
      spent += roundCost; cost += roundCost;
      const row = {
        candidate: candidate.label, model: candidate.model, reasoning: candidate.reasoning,
        scenario: round.id, word: pick?.word || null, score: pick?.score || 0,
        best: round.best.score, bestWord: round.best.word,
        share: round.best.score ? (pick?.score || 0) / round.best.score : 0,
        attempts, maxAttempts, ms, cost: roundCost,
        truncated: calls.filter(c => c.finish === 'length').length,
        error: calls.find(c => c.error)?.error || null,
      };
      done.push(row);
      fs.appendFileSync(opts.out, JSON.stringify(row) + '\n');
      if (/credits/i.test(row.error || '')) stopAll = 'out of OpenRouter credits';
      if (done.length >= 8 && !stop) {
        const sorted = done.map(r => r.ms).sort((a, b) => a - b);
        if (sorted[Math.floor(sorted.length / 2)] > MAX_MEDIAN_MS) stop = `median turn over ${MAX_MEDIAN_MS / 1000}s`;
      }
    }
  }));
  const mean = done.reduce((s, r) => s + r.share, 0) / Math.max(done.length, 1);
  log(`${candidate.label.padEnd(30)} ${String(done.length).padStart(3)} rounds  score ${(mean * 100).toFixed(1)}%  ` +
    `$${cost.toFixed(3)}  ${((Date.now() - started) / 1000).toFixed(0)}s` + (stop || stopAll ? `  STOPPED: ${stop || stopAll}` : ''));
}

(async () => {
  log(`${candidates.length} candidates x ${rounds.length} rounds, up to ${maxAttempts} attempts ->${path.relative(process.cwd(), opts.out)} (budget $${opts.budget})`);
  let i = 0;
  await Promise.all(Array.from({ length: opts.parallel }, async () => {
    while (i < candidates.length) await runCandidate(candidates[i++]);
  }));
  log(`Done. Spent $${spent.toFixed(3)}.` + (stopAll ? ` Stopped early: ${stopAll}.` : ''));
  process.exit(0);
})();
