# Bot benchmark results

Newest run first. Each entry records the run, the table from `report.js`, and
which candidates became levels and why. Scores are only comparable between runs
that used the same `scenarios.json`, bot prompt and scoring rules; see
[README.md](README.md) for what the columns mean.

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
