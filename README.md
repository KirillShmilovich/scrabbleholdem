# Scrabble Hold'em

A party word game for phones that combines Scrabble-style letter scoring with Texas Hold'em-style shared cards. Everyone plays on their own phone and tries to spell the highest-scoring word.

## How It Works

1. **The host creates a game** and gets a 4-character code, a share link and a QR code
2. **Players join** from the link, the QR code or by typing the code
3. Each round, everyone sees **5 shared table letters** plus their own **3 private letters**
4. **Spell the best word** with any of them; it must use at least one of your own letters
5. **Placement points**: with N players, 1st earns N, 2nd N−1, and so on (ties share the average). No word, no points
6. After the last round, the most points wins

## Quick Start

```bash
npm install
npm start
```

Open the URL shown in the terminal on every phone. One person creates a game; the others join with the code or link.

## Game Flow

1. **Lobby**: Host configures rounds (3-20) and timer, optionally adds AI players (five levels, Rookie to Master), then starts
2. **Round**: Tap letters to spell; drag them in the word to reorder, tap one to put it back, Clear to start over, or shuffle the letters for a fresh look. A keyboard works too. The timer counts down. Each player's first word halves the remaining time (bots don't). Words can be changed until time's up, and a valid word you've spelled but not submitted counts at the buzzer. Once everyone has a word in, the round ends early
3. **Results**: Words are revealed from last place to first (tap to skip), with scores, the best word each player could have made, definitions, and an AI-generated fun fact and picture about the round's words. The host starts the next round whenever they like; if all the other players tap Ready, it starts by itself 10 seconds later
4. **Repeat** until all rounds complete, then see the podium and final standings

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
- **Frontend**: Vanilla HTML/CSS/JS, no build step
- **AI**: OpenRouter for everything — bot players, fun facts, word definitions, images

| File | What it does |
|------|--------------|
| `server.js` | Lobbies, rounds, bots, sockets and HTTP routes |
| `lib/words.js` | Dictionary, best-word search, server-side validation and scoring |
| `lib/llm.js` | OpenRouter calls: fun facts, images, definitions |
| `public/js/scoring.js` | The scoring rules, shared by the server and the browser |
| `public/js/app.js` | The game client |
| `public/js/sound.js` | Sound effects, made in the browser (switch in the menu) |
| `public/css/app.css` | Styles |
| `public/fonts/` | The two fonts (OFL), served from here so a slow font host can't hold up the page |
| `public/player.html` | The page (served at `/` and `/play/CODE`) |

## Connections and reconnecting

Phones drop connections all the time: the screen locks, someone switches apps,
Wi-Fi hands over to mobile data. The game is built so this never needs a manual
reload:

- **The server owns the game.** Whenever a phone connects, comes back to the
  foreground or comes back online, it asks for a snapshot (`lobby:sync`) and
  redraws the right screen from it: lobby, round (with its letters, timer and the
  word being spelled or already submitted), results or final standings.
- **Seats are kept for the whole game.** A player who drops out is shown as
  reconnecting, then away; their score is kept and they can rejoin at any time.
  Away players don't hold up the round. Each seat has a secret token, so nobody
  can take over the seat of someone who is connected. Players are only removed
  after 10 minutes away while the game is *not* running and someone else is there.
- **Coming back from another browser or phone.** The token lives in the browser
  that joined. If a link opens somewhere else (a messaging app's built-in
  browser, say), the join screen lists the players who have dropped out, and
  tapping your name picks up your seat, score and word. Anyone with the code can
  do this, but only for a seat nobody is connected to.
- **An empty lobby is kept for 30 minutes**, so a host can leave the app to send
  the invite. (A free Render instance goes to sleep when it has no visitors,
  which ends it sooner.)
- **Create, Join, Submit and Leave survive a dead connection**: they are sent
  again after the reconnect.
- **The host role moves** to another player if the host is gone for 20s during a
  game (60s in the lobby), so a game never gets stuck.
- **A stale connection can't unseat a player.** On phones, the old connection
  often times out seconds after the new one has joined; only the current
  connection counts.
- **Opening the game in a second tab** moves the seat there and tells the
  first tab, which can take it back. A tab in the background never takes it.
- The screen is kept awake during a game (Wake Lock API), and every action has
  an acknowledgement with a timeout, so a dead connection is noticed within
  seconds and replaced.

Lobbies live in memory, so a server restart or deploy ends running games.
Players land back on the start screen with their name kept and a note that the
server was restarted: every server start has its own id (`bootId` in the
snapshot), so the app can tell a restart from a game that simply ended. On
Render, connections move to the new server as soon as it is live, before the
old one is told to stop, so there is no way to warn players beforehand.

## AI Models

All LLM calls go through OpenRouter. Flavour text and image defaults live in
`LLM_CONFIG` in `lib/llm.js` and can be overridden without editing code:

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
closely. Recraft returns ~1.2 MB images; the server re-encodes them to 768px
WebP (typically 100-250 KB, with `sharp`) and players load them by URL from
`/api/images/:id`, so the live connection never carries image data.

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

The browser downloads the word list once (pre-compressed with Brotli, ~600 KB)
to show "valid word" while you build; the server re-checks every word.

Bots never play, and results never suggest, a short list of slurs and crude
words (`isBlocked` in `lib/words.js`). Players can still play any word in the
list.

## Environment Variables

```
PORT                   # Server port (default: 3000)
OPENROUTER_API_KEY     # Required. Bots, fun facts, definitions, and images all
                       # go through OpenRouter (see LLM_CONFIG in lib/llm.js)
```

## Remote Play

For friends not on local WiFi: set up port forwarding (port 3000) or deploy to a cloud host like Render.




