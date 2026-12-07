# Bot benchmark

Bots come in five difficulty levels (`BOT_LEVELS` in `server.js`). Each level is
an LLM plus a reasoning setting; the prompt is the same for all of them. This
benchmark is how levels are chosen: it plays candidate models through a fixed
set of rounds and measures how good their words are, so each level's strength is
a measured number rather than a guess.

[RESULTS.md](RESULTS.md) has the history of runs and why each level uses the
model it does.

## What it measures

`scenarios.json` holds 200 rounds, dealt by the game's own dice code from a
fixed seed (20 simulated games of 10 rounds). For each round a candidate gets
exactly what a bot gets in a game: the same prompt, one call for five candidate
words, the server re-ranking them to keep the best legal one, and one retry
with the rejected words fed back.

- **Score**: the share of the round's best possible score that the bot's word
  was worth, averaged over all rounds. 100% means it always found the best word.
  A round where the LLM produced no legal word scores 0 (in a game the
  brute-force fallback covers it, which would hide a weak model).
- **95% CI**: the uncertainty on that average. With 200 rounds it is about ±1.5
  points for weak models and ±1 for strong ones, small next to the gaps between
  levels.
- **Found a word**: rounds where the LLM came up with at least one legal word.
  A level should be close to 100%, or it leans on the fallback.
- **Turn p50 / p90**: wall time for a whole bot turn, retry included. This is
  how long players wait on the bot. It depends on OpenRouter's providers that
  day, so treat it as a rough guide.
- **$ per turn**: OpenRouter's reported cost.

Each round is played once per candidate, so a single round is noisy (one
model's share swings by ±15-20 points from round to round); the average over
200 is what to compare.

## Running it

Needs `OPENROUTER_API_KEY`. A full run of the 12 default candidates costs about
$1 and takes about 10 minutes.

```bash
node benchmark/run.js                                # all candidates, all 200 rounds
node benchmark/run.js --only "glm-5.4 low" --rounds 20   # quick look at one candidate
node benchmark/report.js                             # Markdown table of the newest results file
```

Candidates live in `candidates.json` (`label`, `model`, `reasoning`, `maxTokens`).
Results append to `results/<date>.jsonl`, one line per round, so a candidate
added later the same day lands in the same file. The runner stops at `--budget`
dollars (default 2), when OpenRouter runs out of credit, and gives up on any
candidate whose median turn is over 15 seconds, since that is too slow to play.

## Changing a level

1. Add the candidate to `candidates.json` and run it on all 200 rounds.
2. Run `report.js` and compare it with the current levels, which the table marks.
3. Update the level in `BOT_LEVELS`: `model`, `reasoning`, `maxTokens`, and
   `score` (the benchmark score as a fraction; it also sets the fallback's
   strength). Players never see scores or models, only the level names on a
   weakest-to-strongest scale.
4. Add a dated entry to `RESULTS.md` with the table and what changed.

Re-run every level, not just the new candidate, if the bot prompt, the word
picking, the scoring rules or `scenarios.json` change: scores from before and
after are not comparable.

## Choosing levels

- Levels should be well separated, roughly 5-10 points apart, so a player can
  tell them apart over a game. Scores bunch up below 100% at the top, so the
  last step can be a little smaller as long as it is clearly measurable.
- Prefer fast models: a turn over ~5s makes players wait at the end of a round.
- Prefer models that almost always find a legal word (95%+).
- Cost per turn barely matters at these prices, but between two similar
  candidates take the cheaper one.
