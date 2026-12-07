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
exactly what a bot gets in a game: the same prompt and modifier, one call for
five candidate words, the server re-ranking them to keep the best legal one,
and retries with the rejected words fed back, up to the game's limit of LLM
calls per round (`BOT_MAX_ATTEMPTS`, currently 4).

- **Score**: the share of the round's best possible score that the bot's word
  was worth, averaged over all rounds. 100% means it always found the best word.
  A round where the LLM produced no legal word scores 0 (in a game the
  brute-force fallback covers it, which would hide a weak model).
- **95% CI**: the uncertainty on that average. With 200 rounds it is about ±1.5
  points for weak models and ±1 for strong ones, small next to the gaps between
  levels.
- **Found a word**: rounds where the LLM came up with a legal word within the
  call limit. Levels should be at 100%: anything less is a round the fallback
  plays instead of the model.
- **Tries**: the call limit the candidate was run with. Runs can use a higher
  limit (`--attempts`) to see how many calls a model needs; the report still
  scores them at the game's limit.
- **Turn p50 / p90 / max**: wall time for a whole bot turn, retries included:
  the typical turn, the slowest 10%, and the slowest of all rounds. This is how
  long players wait on the bot. Levels should stay well inside the round timer
  (30s at the shortest setting). It depends on OpenRouter's providers that day,
  so treat it as a rough guide.
- **$ per turn / $ per game**: OpenRouter's reported cost of one bot turn, and
  of one bot over a 10-round game. RESULTS.md also estimates what a whole game
  costs, images and flavour text included.

Each round is played once per candidate, so a single round is noisy (one
model's share swings by ±15-20 points from round to round); the average over
200 is what to compare.

## Running it

Needs `OPENROUTER_API_KEY`. A full run of the default candidates costs about
$1 and takes about 10 minutes; the cheap models cost about a cent each.

```bash
node benchmark/run.js                                # all candidates, all 200 rounds
node benchmark/run.js --only "glm-5.4 low" --rounds 20   # quick look at one candidate
node benchmark/run.js --only "llama-3.1-8b" --attempts 6 # how many calls does it need?
node benchmark/report.js                             # Markdown table of the newest results file
node benchmark/report.js results/a.jsonl results/b.jsonl # several runs; later files win
```

Candidates live in `candidates.json` (`label`, `model`, `reasoning`, `maxTokens`).
Results append to `results/<date>.jsonl`, one line per round, so a candidate
added later the same day lands in the same file. The runner stops at `--budget`
dollars (default 2), when OpenRouter runs out of credit, and gives up on any
candidate whose median turn is over 15 seconds, since that is too slow to play.

## Changing a level

For example, when a new model comes out:

1. Add it to `candidates.json` and run it on all 200 rounds:
   `node benchmark/run.js --only "new-model off"`. The current levels don't
   need re-running: the rounds are fixed, so their earlier results still count.
2. Compare it with the current levels, which the table marks:
   `node benchmark/report.js results/<older>.jsonl ... results/<today>.jsonl`.
   It needs 100% "Found a word", a fast turn, and a score that fits the ladder
   (see [Choosing levels](#choosing-levels)).
3. Update the level in `BOT_LEVELS` in `server.js`: `model`, `reasoning`,
   `maxTokens`, and `score` (the benchmark score as a fraction; it also sets
   the fallback's strength). Players never see scores or models, only the level
   names on a weakest-to-strongest scale.
4. Add a dated entry to `RESULTS.md` with the table and what changed, and
   update the bot levels table in the main [README](../README.md).

Re-run every level, not just the new candidate, if the bot prompt, the word
picking, the scoring rules or `scenarios.json` change: scores from before and
after are not comparable.

## Choosing levels

- Levels should be well separated, roughly 5-10 points apart, so a player can
  tell them apart over a game. Scores bunch up below 100% at the top, so the
  last step can be a little smaller as long as it is clearly measurable.
- Prefer fast models: a typical turn under ~3s and p90 under ~5s. A slow bot
  makes players wait at the end of a round, or runs out of round and falls back.
- A level's model must find its own legal word in every round within the call
  limit (100% "Found a word" over 200 rounds), so the fallback never plays for
  it. Weaker models tend to miss more, which is what limits how weak Rookie can be.
- Cost per game barely matters next to images (about $0.07 a game), but between
  two similar candidates take the cheaper one.
