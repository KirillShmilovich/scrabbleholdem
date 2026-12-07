# Scrabble Hold'em

A local multiplayer word game combining Scrabble-style letter scoring with Texas Hold'em-inspired shared dice. Players join from their phones and compete to form the highest-scoring words.

## How It Works

1. **Host creates a lobby** and gets a 4-character code
2. **Players join** by entering the code on their phones
3. Each round, everyone sees **5 shared community dice** plus their own **3 private dice**
4. **Form the best word** using any combination of community + personal letters
5. **Placement scoring**: 1st place = 3 pts, 2nd = 2 pts, 3rd = 1 pt
6. After all rounds, highest total points wins

## Quick Start

```bash
npm install
npm start
```

Open the URL shown in terminal on all devices. One person creates a lobby, others join with the code.

## Game Flow

1. **Lobby**: Host configures rounds (3-20) and timer, optionally adds AI players (five levels, Rookie to Master), then starts
2. **Round**: Timer counts down. First submission halves remaining time. All submitted = round ends early
3. **Results**: See everyone's words and scores, plus an AI-generated fun fact connecting the words
4. **Repeat** until all rounds complete, then view final standings

## Modifiers

Each round, one community die gets a random modifier:

- **Letter multipliers**: ×2, ×3, ×4 on that letter
- **Position bonuses**: Extra points if the modified letter is first, last, middle, etc.
- **Length bonuses**: Rewards for specific word lengths (3, 4, 5, or 6+ letters)
- **Composition bonuses**: Balanced vowels/consonants, vowel-rich words, odd/even length

## Letter Point Values

| Points | Letters |
|--------|---------|
| 1 | A, E, I, O, U, L, N, R, S, T |
| 2 | B, C, D, G, H, M, P |
| 3 | F, K, V, W, Y |
| 4 | J, Qu, X, Z |

## Tech Stack

- **Backend**: Node.js + Express + Socket.IO
- **Frontend**: Vanilla HTML/CSS/JS
- **Real-time sync**: WebSockets
- **AI**: OpenRouter for everything — bot players, fun facts, word definitions, images

## AI Models

All LLM calls go through OpenRouter. Flavour text and image defaults live in
`LLM_CONFIG` in `server.js` and can be overridden without editing code:

| Slot | Env var | Default | Used for |
|------|---------|---------|----------|
| Flavour text | `LLM_FLAVOUR_MODEL` | `deepseek/deepseek-v4.1-flash-1017` | Fun facts, definitions, image prompts |
| Images | `LLM_IMAGE_MODEL` | `recraft/recraft-v4.1-flash` | Fun fact illustrations |

Bots use a different model per difficulty level (`BOT_LEVELS` in `server.js`):

| Level | Model | Reasoning | Benchmark score | Turn time, typical / slowest | Cost per 10-round game |
|-------|-------|-----------|-----------------|------------------------------|------------------------|
| 1 Rookie 🐣 | `nvidia/nemotron-3-super-120b-a12b` | off | 68.1% | 0.6s / 2.8s | $0.0004 |
| 2 Casual 🌱 | `google/gemini-3.1-flash-lite` | off | 75.9% | 0.5s / 2.4s | $0.0009 |
| 3 Skilled 🎯 | `particle-ai/particle-1` | off | 82.4% | 0.3s / 2.7s | $0.0003 |
| 4 Expert 🔥 | `z-ai/glm-5.4` | effort low | 88.8% | 1.3s / 7.1s | $0.016 |
| 5 Master 👑 | `openai/gpt-6.2-sol` | effort low | 93.8% | 2.3s / 6.3s | $0.016 |

The score is the average share of each round's best possible score that the
bot's word was worth, over the 200 fixed rounds of the bot benchmark
([benchmark/](benchmark/README.md)). Levels were picked from that benchmark to
be evenly spread, fast (typical turns 0.3-2.3s, none over 7.1s in 200
rounds, where a round lasts at least 30s) and reliable: each found its
own legal word in every one of the 200 rounds. [benchmark/RESULTS.md](benchmark/RESULTS.md)
keeps the history of runs and why each level uses its model. Players see only
the level names on a weakest-to-strongest scale.

Flavour text runs with reasoning off — it appears on the results screen while
players are reading, so latency beats polish. DeepSeek V4.1 Flash was the
fastest model tested for this (~0.7s a call) and the most accurate on obscure
Scrabble words; GPT-5.6/6 Luna made up definitions for words like FUGIO or KHI.
It is served by many third-party hosts, so the odd call can be slower.

Recraft v4.1 Flash makes an image in ~1.4s for $0.007, against ~3.2s and $0.014
for `black-forest-labs/flux.2-klein-4b`, which follows prompts slightly more
closely. Recraft's WebP images are ~1.2 MB (Flux's JPEGs ~350 KB) and are sent
to every player, so on slow mobile data Flux can arrive first.

**Bot difficulty is the model, not the prompt.** Every level sends the identical
prompt (`BOT_SYSTEM_PROMPT`). The bot asks for five ranked candidate words and
the server picks the best legal one, working out the tile assignment itself.
If none is legal it asks again, telling the model what was rejected and why, up
to 4 calls a round (`BOT_MAX_ATTEMPTS`). Only if that fails, or the round clock
runs out, does the server play a brute-forced fallback word scaled to that
level's benchmark score, so **a bot never misses a round**.

Rough cost for a 10-round game with 2 humans and 2 bots: **~$0.09-0.12**
depending on bot level. Images are $0.07 of that; two Rookie bots add under a
tenth of a cent, two Master bots about $0.03. See [benchmark/RESULTS.md](benchmark/RESULTS.md)
for the breakdown.

## Word List

Uses **NWL2023** (North American Scrabble Players Association Word List) with ~196k official Scrabble words.

**Source:** [scrabblewords/scrabblewords](https://github.com/scrabblewords/scrabblewords/blob/main/words/North-American/NWL2023.txt)

```bash
# Update word list
curl -sL "https://raw.githubusercontent.com/scrabblewords/scrabblewords/main/words/North-American/NWL2023.txt" | awk '{print $1}' > data/words.txt
```

## Environment Variables

```
PORT                   # Server port (default: 3000)
OPENROUTER_API_KEY     # Required. Bots, fun facts, definitions, and images all
                       # go through OpenRouter (see LLM_CONFIG in server.js)
```

## Remote Play

For friends not on local WiFi: set up port forwarding (port 3000) or deploy to a cloud host like Render.




