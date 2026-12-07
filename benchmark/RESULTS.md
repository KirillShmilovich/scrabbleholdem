# Bot benchmark results

Newest run first. Each entry records the run, the table from `report.js`, and
which candidates became levels and why. Scores are only comparable between runs
that used the same `scenarios.json`, bot prompt and scoring rules; see
[README.md](README.md) for what the columns mean.

## 2026-12-07 (second run): a reliable Rookie, and 4 tries per round

The first calibration's Rookie (nemotron-3.5-lightning) came up with no legal
word in 7 of 200 rounds, so in a game the fallback word would have played for
it. The aim of this run: every level should find its own word every round.

- Screened 25 cheap, fast models (20 never tried before) on the first 40 rounds
  with up to 6 LLM calls per round ($0.06), to see how many retries each needs.
- Ran the four Rookie finalists, plus Casual and Skilled again, on all 200
  rounds with up to 6 calls ($0.05). Results: [`results/2026-12-07b.jsonl`](results/2026-12-07b.jsonl)

Rounds where the model still had no legal word after k calls (200 rounds):

| Candidate | k=1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| gpt-5.6-luna off | 0 | 0 | 0 | 0 | 0 | 0 |
| particle-1 off | 2 | 1 | 1 | 0 | 0 | 0 |
| nemotron-3-super off | 24 | 5 | 2 | 0 | 0 | 0 |
| nemotron-3.5-lightning off | 15 | 5 | 2 | 1 | 1 | 1 |
| llama-3.1-8b | 20 | 5 | 2 | 1 | 1 | 1 |
| qwen3.5-9b off | 62 | 28 | 20 | 13 | 8 | 6 |

The hands weak models miss are not unusually hard: each has everyday words
available (YOKE, in the round nemotron-3.5-lightning missed both times).

Changes:

- **`BOT_MAX_ATTEMPTS` 2 → 4.** No reliable candidate improved past 4 calls,
  and the levels that need retries answer in well under a second, so 4 calls
  still take only a couple of seconds.
- **Rookie → nemotron-3-super (off).** Needs a retry in 12% of rounds but
  always finds a word within 4 calls. nemotron-3.5-lightning and llama-3.1-8b
  are weaker but still miss a round even with 6 calls; qwen3.5-9b misses many.
- **Casual → gemini-3.1-flash-lite (off).** The new Rookie scores within 2-3
  points of the old Casual (gpt-5.6-luna off), too close to tell apart, so
  Casual moved up. This also evens out the ladder: the old Casual → Skilled
  step was 12 points.
- Expert and Master are unchanged. They never needed more than 2 calls, so
  their scores from the first run stand under the new limit.

All five levels now found their own word in all 200 rounds (1,000 bot turns,
no fallback). Steps between levels, round by round on the same rounds:

| Step | Gain |
|---|---|
| Rookie → Casual | +7.8 ± 3.4 |
| Casual → Skilled | +6.5 ± 3.0 |
| Skilled → Expert | +6.4 ± 2.3 |
| Expert → Master | +4.9 ± 1.7 |

`node benchmark/report.js results/2026-12-07.jsonl results/2026-12-07b.jsonl`,
scored at 4 calls ("Tries" is the limit a candidate was actually run with):

| Level | Candidate | Model | Reasoning | Rounds | Tries | Score (95% CI) | Found a word | Turn p50 / p90 / max | $ per turn | $ per game |
|---|---|---|---|---|---|---|---|---|---|---|
| 5 Master | gpt-6.2-sol low | `openai/gpt-6.2-sol` | effort low | 200 | 2 | **93.8%** ± 1.5 | 100.0% | 2.3s / 3.2s / 6.3s | $0.00164 | $0.0164 |
|  | gpt-5.6-luna low | `openai/gpt-5.6-luna` | effort low | 200 | 2 | **91.8%** ± 1.4 | 100.0% | 5.8s / 11.9s / 15.4s | $0.00090 | $0.0090 |
| 4 Expert | glm-5.4 low | `z-ai/glm-5.4` | effort low | 200 | 2 | **88.8%** ± 1.8 | 100.0% | 1.3s / 2.6s / 7.1s | $0.00156 | $0.0156 |
|  | deepseek-v4-pro off | `deepseek/deepseek-v4-pro-0813` | off | 200 | 2 | **85.7%** ± 2.0 | 100.0% | 0.7s / 1.0s / 10.9s | $0.00031 | $0.0031 |
|  | glm-5.3-flash low | `z-ai/glm-5.3-flash` | effort low | 200 | 2 | **84.7%** ± 2.3 | 99.0% | 2.0s / 4.5s / 17.2s | $0.00030 | $0.0030 |
| 3 Skilled | particle-1 off | `particle-ai/particle-1` | off | 200 | 4 | **82.4%** ± 2.1 | 100.0% | 0.3s / 0.9s / 2.7s | $0.00003 | $0.0003 |
|  | deepseek-v4.1-flash off | `deepseek/deepseek-v4.1-flash-1017` | off | 200 | 2 | **81.6%** ± 2.2 | 100.0% | 0.4s / 0.6s / 2.4s | $0.00015 | $0.0015 |
| 2 Casual | gemini-3.1-flash-lite off | `google/gemini-3.1-flash-lite` | off | 200 | 2 | **75.9%** ± 2.5 | 100.0% | 0.5s / 0.7s / 2.4s | $0.00009 | $0.0009 |
|  | mistral-small-2603 off | `mistralai/mistral-small-2603` | off | 200 | 2 | **74.0%** ± 2.8 | 99.0% | 0.6s / 1.3s / 2.1s | $0.00003 | $0.0003 |
|  | gpt-5.6-luna off | `openai/gpt-5.6-luna` | off | 200 | 4 | **70.4%** ± 2.7 | 100.0% | 0.4s / 0.8s / 1.5s | $0.00007 | $0.0007 |
|  | hy4-flash off | `tencent/hy4-flash` | off | 200 | 2 | **69.4%** ± 2.8 | 98.5% | 0.5s / 1.2s / 8.2s | $0.00003 | $0.0003 |
| 1 Rookie | nemotron-3-super off | `nvidia/nemotron-3-super-120b-a12b` | off | 200 | 4 | **68.1%** ± 2.8 | 100.0% | 0.6s / 1.2s / 2.8s | $0.00004 | $0.0004 |
|  | qwen3.5-9b off | `qwen/qwen3.5-9b` | off | 200 | 4 | **66.2%** ± 3.5 | 93.5% | 0.7s / 2.9s / 6.2s | $0.00008 | $0.0008 |
|  | nemotron-3.5-lightning off | `nvidia/nemotron-3.5-lightning` | off | 200 | 4 | **65.1%** ± 2.7 | 99.5% | 0.3s / 0.9s / 2.9s | $0.00002 | $0.0002 |
|  | llama-3.1-8b | `meta-llama/llama-3.1-8b-instruct` | off | 200 | 4 | **57.6%** ± 2.7 | 99.5% | 0.3s / 0.5s / 3.4s | $0.00002 | $0.0002 |

The 40-round screen also ruled out, as Rookie: gemma-3-27b, gemma-4-26b,
gpt-4o-mini and deepseek-v4-flash (never missed, but 73-78%, Casual strength);
gemma-3-12b, gpt-4.1-nano, gemini-2.5-flash-lite and nova-lite (69-74%, too close
to Casual); and nova-micro, mistral-small-3.2, nemotron-3-nano, glm-4.7-flash,
qwen3.7-flash, phi-4, mistral-nemo, llama-4-scout, ministral-8b and
ministral-14b, which still missed rounds after 6 calls or were too slow.

### Latency

How long a bot turn takes, retries included (from the table above):

| Level | Typical (p50) | Slow (p90) | Slowest of 200 |
|---|---|---|---|
| Rookie | 0.6s | 1.2s | 2.8s |
| Casual | 0.5s | 0.7s | 2.4s |
| Skilled | 0.3s | 0.9s | 2.7s |
| Expert | 1.3s | 2.6s | 7.1s |
| Master | 2.3s | 3.2s | 6.3s |

All five are fast next to the round timer (75s by default, 30s at the
shortest setting). Rookie's retries cost little because each call is quick:
its slowest turn across the 200 rounds, 4 calls included, was 2.8s. Expert and
Master are the slowest because they reason briefly before answering. Latency
was part of the choice: gpt-5.6-luna (low) scored close to Master but took 5.8s
typically and 11.9s at p90, and a few candidates were dropped for median turns
over 15s.

### Cost per game

What a 10-round game costs at these settings (OpenRouter prices on this date):

| Per bot, 10 rounds | |
|---|---|
| Rookie | $0.0004 |
| Casual | $0.0009 |
| Skilled | $0.0003 |
| Expert | $0.016 |
| Master | $0.016 |

The rest of the AI in a game does not depend on bots: per round, one image
($0.007), its prompt and the fun fact (~$0.0007 together), and a definition per
player (~$0.0002 each). For 10 rounds with 4 players that is about $0.085, of
which images are $0.07. So a game with 2 humans and 2 bots costs about
**$0.09-0.12**, depending on the bots' levels: two Rookies add under a tenth of
a cent, two Masters about $0.03.

## 2026-12-07: first calibration, five levels

Replaces the old Easy/Hard pair (both `openai/gpt-5.6-luna`, reasoning off and
`effort: low`) with five levels.

- Scenarios: `scenarios.json`, 200 rounds, seed 20261207
- Results: [`results/2026-12-07.jsonl`](results/2026-12-07.jsonl)
- 12 candidates × 200 rounds, no failed calls, $1.03 in total

| Level | Candidate | Model | Reasoning | Rounds | Score (95% CI) | Found a word | Turn p50 / p90 | $ per turn |
|---|---|---|---|---|---|---|---|---|
| 5 Master | gpt-6.2-sol low | `openai/gpt-6.2-sol` | effort low | 200 | **93.8%** ± 1.5 | 100% | 2.3s / 3.2s | $0.00164 |
|  | gpt-5.6-luna low | `openai/gpt-5.6-luna` | effort low | 200 | **91.8%** ± 1.4 | 100% | 5.8s / 11.9s | $0.00090 |
| 4 Expert | glm-5.4 low | `z-ai/glm-5.4` | effort low | 200 | **88.8%** ± 1.8 | 100% | 1.3s / 2.6s | $0.00156 |
|  | deepseek-v4-pro off | `deepseek/deepseek-v4-pro-0813` | off | 200 | **85.7%** ± 2.0 | 100% | 0.7s / 1.0s | $0.00031 |
|  | glm-5.3-flash low | `z-ai/glm-5.3-flash` | effort low | 200 | **84.7%** ± 2.3 | 99% | 2.0s / 4.5s | $0.00030 |
|  | deepseek-v4.1-flash off | `deepseek/deepseek-v4.1-flash-1017` | off | 200 | **81.6%** ± 2.2 | 100% | 0.4s / 0.6s | $0.00015 |
| 3 Skilled | particle-1 off | `particle-ai/particle-1` | off | 200 | **81.6%** ± 2.4 | 100% | 0.3s / 0.4s | $0.00003 |
|  | gemini-3.1-flash-lite off | `google/gemini-3.1-flash-lite` | off | 200 | **75.9%** ± 2.5 | 100% | 0.5s / 0.7s | $0.00009 |
|  | mistral-small-2603 off | `mistralai/mistral-small-2603` | off | 200 | **74.0%** ± 2.8 | 99% | 0.6s / 1.3s | $0.00003 |
| 2 Casual | gpt-5.6-luna off | `openai/gpt-5.6-luna` | off | 200 | **72.1%** ± 2.6 | 100% | 0.5s / 0.9s | $0.00007 |
|  | hy4-flash off | `tencent/hy4-flash` | off | 200 | **69.4%** ± 2.8 | 99% | 0.5s / 1.2s | $0.00003 |
| 1 Rookie | nemotron-3.5-lightning off | `nvidia/nemotron-3.5-lightning` | off | 200 | **64.5%** ± 3.1 | 97% | 0.4s / 1.3s | $0.00002 |

Gaps between the chosen levels, measured round by round on the same 200
rounds (so luck of the deal cancels out), with 95% intervals:

| Step | Gain |
|---|---|
| Rookie → Casual | +7.7 ± 3.8 |
| Casual → Skilled | +9.5 ± 3.2 |
| Skilled → Expert | +7.2 ± 2.4 |
| Expert → Master | +4.9 ± 1.7 |

Why these:

- **Five levels.** Fast, reliable models land in clusters about 5-10 points
  apart from ~65% to ~94%. More levels would put neighbours within noise of
  each other, and a player would not feel the difference over a game.
- **Rookie, nemotron-3.5-lightning:** the weakest model that still almost
  always finds a legal word (97%); the fallback covers the rest. Weaker models
  tried earlier missed a legal word in 10-40% of rounds, so they would often
  have played the fallback rather than themselves.
- **Casual, gpt-5.6-luna off:** the old Easy bot, unchanged.
- **Skilled, particle-1 off:** ties DeepSeek V4.1 Flash (the flavour-text
  model) and is faster and 5x cheaper. DeepSeek V4.1 Flash is the drop-in
  replacement if Particle-1 goes away.
- **Expert, glm-5.4 low:** sits evenly between Skilled and Master and answers
  in ~1.3s. DeepSeek V4 Pro (off) is faster still but only 4 points above
  Skilled; the old Hard bot (gpt-5.6-luna low) is within 2 points of Master
  and the slowest candidate, at ~6s a turn and 12s on slow turns.
- **Master, gpt-6.2-sol low:** the strongest fast candidate. Its reasoning
  cannot be switched off, but at `effort: low` it thinks briefly (~100
  reasoning tokens), which keeps turns around 2-3s.

Before this run, an exploratory sweep of about 55 models over 20-60 rounds
picked the candidates. It ruled out reasoning models with typical turns of
8-25s (e.g. Gemini 3.7/3.8 Flash, GPT-6.1 Terra Pro and Grok 4.3 at low effort,
scoring 93-95%), models that kept running out of tokens mid-thought, and small
models that found a legal word in only 60-90% of rounds.
