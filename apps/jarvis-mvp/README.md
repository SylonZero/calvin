# CodePlans Voice Assistant — MVP test harness (`jarvis-mvp`)

The original MVP voice assistant, kept as the **test harness** for the monorepo: demo keys file, demo-user picker and the 29-beat demo script. It shares `libs/ui`, `libs/domain` and `libs/infrastructure` with the product app (`apps/jarvis`) so the logic under test is the same code. Runs in the browser/dev server only; the desktop shell packages `jarvis`.

A coding assistant with a voice-activated interface that works with a CodePlans instance (via its MCP server): switch between products and assets by voice, and work through the My Work queue — including architect and engineering-manager lenses — with a confirmation gate before any mutation.

Iteration 1 of the fireworks buildathon MVP. The design lives in CodePlans: product **CodePlans Voice Assistant**, architecture spec `b5b25ca8-3ee9-4847-9984-10a985b7aac9` (v4), code plan `64964c8c-99c5-4e9d-92b5-85b1a50e698a`.

## What works in iteration 2

- **Voice stack (Pipecat local/laptop profile — spec §10):** microphone audio is streamed over WebSocket to a Python Pipecat service (`services/voice/server.py`): **Silero VAD** (`stop_secs=0.2`) → **Moonshine** ONNX streaming-capable STT (`small-streaming`, CPU) → **Smart Turn v3.2** end-of-turn (`LocalSmartTurnAnalyzerV3`, bundled ONNX) → the Node orchestrator → **Kokoro-82M** TTS (`af_heart`, 24 kHz). Replies come back as 24 kHz PCM over the same WebSocket; starting to speak while the assistant is talking interrupts TTS (barge-in).
- **Voice front-end** (browser): "Start voice" connects the mic (AudioWorklet → 16 kHz PCM) and plays the TTS audio; transcript bubbles show interim/final transcripts, assistant replies, expandable detail and every CodePlans tool call with args, duration and result preview. Text input and quick-phrase chips do the same thing without a microphone.
- **Session context**: user, lens (default from CodePlans, switchable within the role's lenses), active product, active asset, focused review subject, pending confirmation.
- **Product / asset switching**: "switch to Codeplans API", "open API Gateway", "list products", "list assets", "where am I", "who owns this", "what depends on this", fuzzy matching + spoken disambiguation ("the first one"), search.
- **My Work**: role-aware summary of `get_my_work` bands (`needsYou`, `inFlight`, `watching`) and all eight lens panels; product-scoped by default, "across all products" to widen.
- **Review queue**: summary with sections + suggested pass, drilldown by section (blocking / look again / catch up / requested / unrequested / optional), read a subject (`get_spec`/`get_code_plan` + `get_review`), explain why it is ranked where it is.
- **Review decision (the only mutation)**: `approve_spec` / `decide_review` with `expectedVersion` — always behind a read-back and an explicit "yes". Changes requested / comments require a note. Pending confirmations expire (2 min) and are discarded by any unrelated command. A non-reviewer is refused.
- **Test-first demo script**: `apps/jarvis-mvp/demo/demo-script.json` + `tools/run-demo.mjs` (see below) — 29 beats across 4 sessions, run against the local seeded instance.

### Implementation choices

- Iteration 1 used the browser Web Speech API; iteration 2 replaced it with the Pipecat pipeline above (the browser is now only a thin audio transport: PCM capture/playback + UI). The Node orchestrator, skills and confirmation gate are unchanged and transport-agnostic.
- The intent router is deterministic and offline (regex/synonym vocabulary + context), so tests and the demo script are reproducible without an LLM key. It returns `{ intent, args }`, which is the same contract an LLM classifier would return.
- No user API keys are stored server-side: the server reads the local demo keys file (or a pasted key), and every tool call carries that user's `cpk_…` key.

## Running it

Prereqs: the local seeded CodePlans instance on port 4123 (see `../codeplans-local`), Node 20+.

```bash
# 1. Local CodePlans (once)
cd ../codeplans-local
pnpm install
cp .env.example .env.local   # DATABASE_URL=file:data/codeplans.db, PORT=4123
pnpm db:migrate && pnpm db:seed && pnpm db:seed-demo
node --env-file=.env.local --import=tsx scripts/mint-local-keys.ts   # writes local-api-keys.json
PORT=4123 pnpm dev

# 2. Voice assistant (Node UI + orchestrator)
cd apps/jarvis-mvp
pnpm start                    # → http://localhost:4177

# 3. Speech service (Pipecat) — one-time setup, then start
cd ../../services/voice
~/.pyenv/versions/3.11.14/bin/python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python server.py   # → ws://localhost:4180 (health: http://localhost:4180/health)
```

First start downloads models into caches (~400 MB total): Moonshine `small-streaming` (Moonshine model hub) and Kokoro `kokoro-v1.0.onnx` + `voices-v1.0.bin` (`~/.cache/pipecat/kokoro-onnx`). Silero VAD and Smart Turn v3.2 are bundled with Pipecat.

Open http://localhost:4177, pick a demo user (Alex Chen is the primary presenter), click **Start session**, then click **Start voice** and speak (Chrome/Edge; needs microphone permission). Text input works without the speech service.

Environment: Node — `PORT` (default 4177), `CODEPLANS_MCP_URL` (default `http://localhost:4123/api/mcp/mcp`), `CODEPLANS_KEYS_FILE` (default `../codeplans-local/local-api-keys.json`), `VOICE_WS_URL` (default `ws://localhost:4180`). Voice — `VOICE_PORT` (default 4180), `NODE_URL` (default `http://localhost:4177`), `STT_MODEL` (default `small-streaming`), `KOKORO_VOICE` (default `af_heart`), `VAD_STOP_SECS` (default `0.2`).

### Headless voice check

```bash
cd ../../services/voice
.venv/bin/python test_voice_e2e.py --say "What's on my plate?" --user alex-chen --expect "My Work"
```

Synthesizes an utterance with macOS `say`, streams it to the voice WebSocket in real time like the browser does, and reports the transcript, assistant result and TTS audio it gets back.

## Desktop app (Electron)

`desktop/` wraps the assistant as a desktop app (spec: *Desktop app — Electron shell wrapping the voice assistant* in CodePlans). The Electron main process owns the lifecycle of both sidecars — the Node orchestrator (run with Electron's embedded Node via `ELECTRON_RUN_AS_NODE=1`) and the Python speech service — waits for them to be healthy, then opens the existing UI in a BrowserWindow at `http://127.0.0.1:<nodePort>`.

```bash
cd apps/desktop
pnpm install          # electron + electron-builder (downloads the Electron binary once)
pnpm start            # launches the app (spawns both sidecars itself — stop any dev servers on 4177/4180 first)
pnpm smoke        # --smoke-test: start → sidecars healthy → window loaded → SMOKE OK, exit 0
pnpm build        # electron-builder unsigned macOS .app → apps/desktop/dist/
```

**Test-harness mode in the desktop shell (dev only)** — `pnpm desktop:harness` (or `cd apps/desktop && pnpm start:harness`, `electron . --harness`, `CODEPLANS_DESKTOP_HARNESS=1 pnpm desktop`, or `"harness": true` in `config.json`) makes the desktop app spawn `apps/jarvis-mvp/src/server.mjs` and load the harness UI (demo-user picker + demo keys from `codeplans-local/local-api-keys.json`) instead of the jarvis product app. Add `--inference` (`pnpm desktop:harness:inference`) to turn on local inference through the desktop config path; harness inference defaults to **Gemma 4 E2B** (`mlx-community/gemma-4-e2b-it-4bit`) unless `INFERENCE_MODEL` or a non-default model in `config.json` overrides it (`pnpm dev:inference` uses the same default). The packaged app always runs jarvis; harness mode is ignored when packaged.

**Config** — created on first launch with mode 0600. When running from source (`pnpm desktop` / `pnpm start`) it is `~/Library/Application Support/codeplans-voice-assistant-desktop/config.json`; the packaged app uses `~/Library/Application Support/CodePlans Voice Assistant/config.json`. Set `DESKTOP_CONFIG_DIR` to use another folder.

```json
{
  "mcpUrl": "http://localhost:4123/api/mcp/mcp",
  "apiKey": "",
  "nodePort": 4177,
  "voicePort": 4180,
  "voiceEnabled": true
}
```

- `apiKey` — a CodePlans API key (`cpk_…`). When set, the orchestrator exposes an **API key user** session in the user picker (`CODEPLANS_API_KEY` → `/api/config` + `/api/session`), so the app works against a real CodePlans instance without any demo keys file. Optional `userName` / `userEmail` set the display name.
- `keysFile` — optional path to a demo keys file; in dev the local `codeplans-local/local-api-keys.json` is picked up automatically when it exists.
- Menu → **Open config file** opens it in the default editor (restart the app after editing); **Open logs folder** opens `userData/logs/` (`orchestrator.log`, `voice.log`).
- **Voice → Start / Stop Voice** (`CmdOrCtrl+Shift+V`) toggles the microphone from anywhere in the app.
- If the speech service is unavailable the window still opens in text-only mode; if the orchestrator fails to start the app shows an error with the log tail.
- Microphone permission: the shell allows `media` only for the local app origin; packaged builds declare `NSMicrophoneUsageDescription` and the audio-input entitlement (`apps/desktop/entitlements.mac.plist`).
- Packaging note: the packaged `.app` currently expects the speech service from `extraResources` (a PyInstaller bundle is the planned follow-up); dev mode uses `voice/.venv/bin/python`. Signing/notarization and auto-update are out of scope for iteration 3.

## Testing

```bash
pnpm test                        # 60 tests: router, MCP client, orchestrator (fake client), local e2e (skipped if local instance down)
pnpm demo --dry           # run the demo script without the mutating beat
pnpm demo                    # full demo script, including the confirmed approval
pnpm demo --verbose       # print every tool call
pnpm demo --json          # machine-readable report
```

The full demo script records an approval on the seeded review, so **reset the local instance before re-running it**:

```bash
cd ../codeplans-local
# stop the server on :4123, then:
rm -f data/codeplans.db*
pnpm db:migrate && pnpm db:seed && pnpm db:seed-demo
node --env-file=.env.local --import=tsx scripts/mint-local-keys.ts
PORT=4123 pnpm dev
```

## Demo script (also the shot list for the recorded video)

`apps/jarvis-mvp/demo/demo-script.json` — each beat is `{ id, title, say, expect }` where `expect` checks intent, tools called, tool args, speech phrases, pending state, and context.

| Session | Who | What it shows |
| --- | --- | --- |
| `alex-guardrails` | Alex Chen (Owner, architect, eng manager) | Review queue → blocking → read → "request changes" asks for a note → read-back → "no" cancels; queue unchanged |
| `alex` | Alex Chen | My Work → switch product → product-scoped My Work → open asset → who owns → dependencies → where am I → needs me → review queue → blocking → read → why ranked → approve read-back → **yes records `decide_review`** → queue reflects it |
| `mike` | Mike Jones (contributor, code owner) | code-owner default lens; architect lens refused |
| `lisa` | Lisa Wang (architect, eng manager, code owner) | needs-you, in-flight, plans at risk, owned assets panels |

The runner prints each beat's utterance, the assistant's reply, the tools called, and PASS/FAIL with the reason.

## Local inference (optional — v0.2.0)

On an Apple Silicon Mac, the voice sidecar can run a local MLX model (via `mlx-lm`) to make the two weakest parts smarter, while keeping the deterministic path as the safe default:

1. **Intent routing** — free-form utterances that the deterministic router would answer with "I didn't understand" are sent to `POST /infer/route`; the returned `{intent, args, confidence}` is accepted only if the intent is in the allow-list, the args match the contract (section / panel / lens enums, string query, integer index) and confidence ≥ 0.55. Otherwise the deterministic router result stands.
2. **Response phrasing** — for non-mutating replies, `POST /infer/respond` rewrites the template speech into 1–3 natural spoken sentences (facts preserved, ≤ 600 chars, no markdown/JSON); the raw `detail` panel is never rewritten.

The confirmation gate is untouched: `confirm`, `cancel`, `decide` and `provide_note` are never inferred, read-backs stay template-exact, and the model never calls MCP tools or records decisions. Everything runs on-device; the API key is never sent to the inference prompts.

**Enable it:**
- Desktop (easiest): `pnpm desktop:inference` from the repo root — launches the desktop app with `--inference` and local inference turned on, without editing `config.json`. Equivalent: `cd apps/desktop && pnpm start:inference` (or `electron . --inference`, or `CODEPLANS_DESKTOP_INFERENCE=1 pnpm desktop`). Override the model with `INFERENCE_MODEL=mlx-community/Qwen2.5-7B-Instruct-4bit pnpm desktop:inference`.
- Desktop via config: add `"inference": { "enabled": true, "model": "mlx-community/Qwen2.5-3B-Instruct-4bit" }` to `config.json` (menu → Open config file) and restart. The shell passes `LOCAL_INFERENCE=1` / `INFERENCE_MODEL` to the speech sidecar and `INFERENCE_ENABLED=1` / `INFERENCE_URL` / `INFERENCE_MODEL` to the orchestrator.
- Dev: `pnpm dev:inference` from the repo root (or set `LOCAL_INFERENCE=1 INFERENCE_ENABLED=1` before `pnpm dev`).

**Model & performance:** default `mlx-community/Qwen2.5-3B-Instruct-4bit` (~1.8 GB, 4-bit, loads lazily on the first inference request and is cached by Hugging Face; first run downloads it). Set `INFERENCE_MODEL=mlx-community/Qwen2.5-7B-Instruct-4bit` (or another `mlx-lm` model) for a heavier, smarter option. Tune with `INFERENCE_MAX_TOKENS` (default 160), `INFERENCE_TIMEOUT` seconds (default 30) and `INFERENCE_TIMEOUT_MS` on the Node side (default 12000). If the model is unavailable, slow or returns something invalid, the assistant silently falls back to the deterministic reply. The UI shows `Inference: local (<model>)` or `off` in the context bar and a `local inference` badge on replies that were rewritten.

## Layout

```
apps/jarvis-mvp/          (this app — the MVP test harness)
  src/server.mjs          entry: shared HTTP server in demo mode (keys file + user picker)
  public/index.html       harness markup (demo-user picker)
  demo/demo-script.json   test-first demo script / shot list
  tests/e2e.local.test.mjs
libs/
  domain/src/             context.mjs, intent-router.mjs, orchestrator.mjs, skills/{navigation,my-work,review}.mjs
  infrastructure/         mcp-client.mjs, inference/{policy,client}.mjs, server/http-server.mjs, config/
  ui/public/              app.js, voice-client.js, pcm-worklet.js, styles.css (shared by both apps)
services/voice/           Python Pipecat speech service (server.py, inference.py, requirements.txt, tests)
apps/desktop/             Electron shell around apps/jarvis
tools/                    dev runner, demo runner, token-usage, setup scripts, boundary lint
```

## Known limits / next iteration

- Voice needs Chrome/Edge with microphone permission (AudioWorklet + WebSocket); text input and quick-phrase chips always work without the speech service.
- Voice models load on the first WebSocket connection of a process (~seconds from cache; first run downloads them).
- No LLM in the loop yet: utterances outside the vocabulary get a "say help" fallback. Swapping the router for an LLM classifier is the main next step.
- Only review decisions are mutations. Work item triage, comments and plan/spec edits are out of scope for the MVP (per spec §8).
- Demo script needs a fresh seed to re-run (the approval consumes the blocking review).
- Recording the submission video (task 8) is pending user review of iteration 1.
