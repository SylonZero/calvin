# CodePlans Voice Assistant

A coding assistant with a voice-activated interface that works with a CodePlans instance (via its MCP server): switch between products and assets by voice, and work through the My Work queue — including architect and engineering-manager lenses — with a confirmation gate before any mutation.

Iteration 1 of the fireworks buildathon MVP. The design lives in CodePlans: product **CodePlans Voice Assistant**, architecture spec `b5b25ca8-3ee9-4847-9984-10a985b7aac9` (v4), code plan `64964c8c-99c5-4e9d-92b5-85b1a50e698a`.

## What works in iteration 2

- **Voice stack (Pipecat local/laptop profile — spec §10):** microphone audio is streamed over WebSocket to a Python Pipecat service (`voice/server.py`): **Silero VAD** (`stop_secs=0.2`) → **Moonshine** ONNX streaming-capable STT (`small-streaming`, CPU) → **Smart Turn v3.2** end-of-turn (`LocalSmartTurnAnalyzerV3`, bundled ONNX) → the Node orchestrator → **Kokoro-82M** TTS (`af_heart`, 24 kHz). Replies come back as 24 kHz PCM over the same WebSocket; starting to speak while the assistant is talking interrupts TTS (barge-in).
- **Voice front-end** (browser): "Start voice" connects the mic (AudioWorklet → 16 kHz PCM) and plays the TTS audio; transcript bubbles show interim/final transcripts, assistant replies, expandable detail and every CodePlans tool call with args, duration and result preview. Text input and quick-phrase chips do the same thing without a microphone.
- **Session context**: user, lens (default from CodePlans, switchable within the role's lenses), active product, active asset, focused review subject, pending confirmation.
- **Product / asset switching**: "switch to Codeplans API", "open API Gateway", "list products", "list assets", "where am I", "who owns this", "what depends on this", fuzzy matching + spoken disambiguation ("the first one"), search.
- **My Work**: role-aware summary of `get_my_work` bands (`needsYou`, `inFlight`, `watching`) and all eight lens panels; product-scoped by default, "across all products" to widen.
- **Review queue**: summary with sections + suggested pass, drilldown by section (blocking / look again / catch up / requested / unrequested / optional), read a subject (`get_spec`/`get_code_plan` + `get_review`), explain why it is ranked where it is.
- **Review decision (the only mutation)**: `approve_spec` / `decide_review` with `expectedVersion` — always behind a read-back and an explicit "yes". Changes requested / comments require a note. Pending confirmations expire (2 min) and are discarded by any unrelated command. A non-reviewer is refused.
- **Test-first demo script**: `demo/demo-script.json` + `scripts/run-demo.mjs` (see below) — 29 beats across 4 sessions, run against the local seeded instance.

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
cd ../voice-assistant
npm start                    # → http://localhost:4177

# 3. Speech service (Pipecat) — one-time setup, then start
cd voice
~/.pyenv/versions/3.11.14/bin/python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python server.py   # → ws://localhost:4180 (health: http://localhost:4180/health)
```

First start downloads models into caches (~400 MB total): Moonshine `small-streaming` (Moonshine model hub) and Kokoro `kokoro-v1.0.onnx` + `voices-v1.0.bin` (`~/.cache/pipecat/kokoro-onnx`). Silero VAD and Smart Turn v3.2 are bundled with Pipecat.

Open http://localhost:4177, pick a demo user (Alex Chen is the primary presenter), click **Start session**, then click **Start voice** and speak (Chrome/Edge; needs microphone permission). Text input works without the speech service.

Environment: Node — `PORT` (default 4177), `CODEPLANS_MCP_URL` (default `http://localhost:4123/api/mcp/mcp`), `CODEPLANS_KEYS_FILE` (default `../codeplans-local/local-api-keys.json`), `VOICE_WS_URL` (default `ws://localhost:4180`). Voice — `VOICE_PORT` (default 4180), `NODE_URL` (default `http://localhost:4177`), `STT_MODEL` (default `small-streaming`), `KOKORO_VOICE` (default `af_heart`), `VAD_STOP_SECS` (default `0.2`).

### Headless voice check

```bash
cd voice
.venv/bin/python test_voice_e2e.py --say "What's on my plate?" --user alex-chen --expect "My Work"
```

Synthesizes an utterance with macOS `say`, streams it to the voice WebSocket in real time like the browser does, and reports the transcript, assistant result and TTS audio it gets back.

## Testing

```bash
npm test                        # 60 tests: router, MCP client, orchestrator (fake client), local e2e (skipped if local instance down)
npm run demo -- --dry           # run the demo script without the mutating beat
npm run demo                    # full demo script, including the confirmed approval
npm run demo -- --verbose       # print every tool call
npm run demo -- --json          # machine-readable report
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

`demo/demo-script.json` — each beat is `{ id, title, say, expect }` where `expect` checks intent, tools called, tool args, speech phrases, pending state, and context.

| Session | Who | What it shows |
| --- | --- | --- |
| `alex-guardrails` | Alex Chen (Owner, architect, eng manager) | Review queue → blocking → read → "request changes" asks for a note → read-back → "no" cancels; queue unchanged |
| `alex` | Alex Chen | My Work → switch product → product-scoped My Work → open asset → who owns → dependencies → where am I → needs me → review queue → blocking → read → why ranked → approve read-back → **yes records `decide_review`** → queue reflects it |
| `mike` | Mike Jones (contributor, code owner) | code-owner default lens; architect lens refused |
| `lisa` | Lisa Wang (architect, eng manager, code owner) | needs-you, in-flight, plans at risk, owned assets panels |

The runner prints each beat's utterance, the assistant's reply, the tools called, and PASS/FAIL with the reason.

## Layout

```
voice-assistant/
  src/
    mcp-client.mjs        JSON-RPC over CodePlans streamable HTTP (Bearer cpk_ key; SSE + JSON)
    context.mjs           session context + pending confirmation (expiry, readback)
    intent-router.mjs     deterministic utterance → { intent, args }
    orchestrator.mjs      routes intents to skills, records tool-call trace
    skills/
      navigation.mjs      products, assets, ownership, dependencies, search
      my-work.mjs         My Work bands + lens panels
      review.mjs          review queue, reading a subject, decision + confirmation gate
    server.mjs            HTTP server + JSON API + static UI
  public/                 index.html, app.js, voice-client.js, pcm-worklet.js, styles.css
  voice/                  Python Pipecat speech service (server.py, requirements.txt, test_voice_e2e.py)
  demo/demo-script.json   test-first demo script / shot list
  scripts/run-demo.mjs    demo script runner / acceptance test
  tests/                  unit + local e2e tests
```

## Known limits / next iteration

- Voice needs Chrome/Edge with microphone permission (AudioWorklet + WebSocket); text input and quick-phrase chips always work without the speech service.
- Voice models load on the first WebSocket connection of a process (~seconds from cache; first run downloads them).
- No LLM in the loop yet: utterances outside the vocabulary get a "say help" fallback. Swapping the router for an LLM classifier is the main next step.
- Only review decisions are mutations. Work item triage, comments and plan/spec edits are out of scope for the MVP (per spec §8).
- Demo script needs a fresh seed to re-run (the approval consumes the blocking review).
- Recording the submission video (task 8) is pending user review of iteration 1.
