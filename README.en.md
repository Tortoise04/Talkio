<div align="center">

# Dyu

**An AI persona living in a real QQ account — a single-repo conversational engineering build**

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%E2%89%A522.6-339933.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6.svg)
![Runtime deps](https://img.shields.io/badge/runtime%20deps-2-success.svg)
![Vibe coding](https://img.shields.io/badge/vibe%20coded-with%20AI-ff69b4.svg)

[中文](README.md) · [English](README.en.md) · [Architecture (zh)](docs/架构说明.md) · [Manual (zh)](docs/使用手册.md)

</div>

A single Node process. On one side it speaks OneBot v11 to a real QQ client (NapCat injects into the local QQNT), on the other it calls any OpenAI-compatible model. In between, a 900 ms batching window decides *whether to reply, what to say, and how to send it*. A small HTTP console reads and writes the same state. Backend and frontend live in one repo; the frontend is not built.

- **Runtime code**: 6,521 lines of TypeScript (`src/`) + one 124 KB single-file frontend (`src/console/ui.html`)
- **Runtime dependencies**: 2 (`ws`, `sharp`)
- **Console API**: 11 endpoints (token auth, whitelisted hot-reload)
- **Offline testable**: the whole conversation loop runs without QQ (`scripts/mock-onebot.mjs`)

## Screenshots

![Console](docs/screenshots/console.png)

Left: chats. Middle: transcript (you can send as the account itself). Right: status, remembered facts, and the live decision trace — why it replied, or why it stayed silent.

![Sticker library](docs/screenshots/stickers.jpg)

340 stickers indexed by emotion. Tags come from a vision model looking at each image, not from filenames.

## Problems this solves

Every row below is a real incident from running it, not a feature pitch.

| Symptom | Fix | Where |
| --- | --- | --- |
| In group chats it answered A while replying to B | Messages batched within 900 ms keep their speaker: `A: … / B: … (@you)` | `src/agent/runner.ts` |
| The model's reasoning text leaked into chats as a reply | Empty `content` raises; never falls back to `reasoning_content` | `src/agent/llm.ts` |
| Human-like pacing was baked into prompts and hard to tune | Bubble splitting, typing delay, typos, night slowdown moved after generation | `src/agent/humanize.ts` |
| Every incoming message cost a model call | `Gate` decides first; skipped messages cost zero tokens | `src/agent/decide.ts` |
| A failed TTS left an unlistenable voice message | Fallback to plain text for that message | `src/agent/voice.ts` |
| Wrong sticker for the emotion | Vision model labels `emotions` + `desc` from the middle frame | `scripts/label-stickers.mjs` |
| A disconnected account went unnoticed | Log line + red console banner + Windows toast, reconnects itself | `src/health.ts` |

These rules are frozen as [invariants](docs/架构说明.md#10-不变量改代码时别破坏) in the architecture doc.

## Architecture

```mermaid
flowchart LR
  Q[QQ account<br/>QQNT] -->|NapCat injects| OB[OneBot v11<br/>forward WS :3001]
  OB --> C[onebot/client.ts]
  C --> R[agent/runner.ts<br/>900ms batching · scheduling · sending]
  R --> D[decide.ts<br/>reply or not]
  R --> P[prompt.ts<br/>persona + memory + context]
  P --> L[llm.ts<br/>OpenAI-compatible + vision]
  L --> H[humanize.ts<br/>bubbles · delay · typos]
  H --> C
  R --> V[voice.ts<br/>Volcengine / Edge TTS]
  R --> S[stickers.ts<br/>emotion-tagged stickers]
  R <--> M[(store<br/>JSON memory)]
  K[console/server.ts<br/>:8788] <--> R
  SP[supervisor.mjs<br/>backoff restart] --> R
```

Layers, the full lifecycle of one message (sequence diagram), data files and their caps, the three configuration layers, and extension points live in **[docs/架构说明.md](docs/架构说明.md)** (Chinese).

## Quick start

```bash
node scripts/setup-napcat.mjs      # 1. fetch NapCat into ./napcat
node scripts/enable-ws.mjs         # 2. write the :3001 forward WS into its config
# 3. double-click login-qq.bat and scan the QR code with the alt account
cp .env.example .env               # 4. fill LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
npm start                          # 5. supervisor + core, console at http://127.0.0.1:8788
```

Walk the whole loop without QQ:

```bash
node scripts/mock-onebot.mjs       # terminal A: fake protocol side + fake model
LLM_BASE_URL=http://127.0.0.1:3002/v1 LLM_API_KEY=mock node src/index.ts   # terminal B
```

Windows only, for now: NapCat injects the local QQ client. Step-by-step install, tuning and troubleshooting are in **[docs/使用手册.md](docs/使用手册.md)** (Chinese).

## Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Runtime | Node ≥ 22.6, running `.ts` natively | No build chain: `node src/index.ts` |
| Protocol | OneBot v11 over WebSocket, via NapCat | Talks to a real QQ client, not a mock account |
| Model | Any OpenAI-compatible endpoint | Switching models is three lines of `.env` |
| Backend | hand-rolled `node:http` router | 11 endpoints do not justify a framework |
| Frontend | single `ui.html`, vanilla JS + CSS | Served fresh per request; restyle without restart |
| Voice | Volcengine TTS 2.0 with Edge fallback | Natural primary, free fallback |
| Images | `sharp` | Normalise to JPEG before vision; middle frame for GIFs |

## Quality gates

```bash
npm run check            # tsc --noEmit
node scripts/smoke.ts    # offline assertions: time parsing, commands, reminders, proactive schedule, sticker inventory, voice permissions
npm run doctor           # read-only health report
npm run voice:check      # synthesise one real sentence and report which step fails
```

CI runs `npm ci` + `npm run check`.

## How this was built

Pair-programmed with AI: a human sets the constraints (protocol semantics, state machine, acceptance points), the AI writes the implementation, and `tsc --noEmit` plus offline assertions decide whether it is right. Incidents that survived review became the invariants listed above — that list is the actual output of this workflow.

## License

[MIT](LICENSE)

## Disclaimer

This project attaches to QQ through NapCat, an unofficial protocol. Use a throwaway alt account and judge the risk yourself. The repository ships no credentials and no chat data: `.env`, `config.json`, `data/` and `napcat/` are all ignored, and QQ numbers in screenshots are blurred.
