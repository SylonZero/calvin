# CodePlans Voice Assistant — fireworks buildathon

A coding assistant with a smart voice-activated interface that works with a CodePlans instance (via its MCP server): switch between products and assets by voice, and work through the My Work queue — including architect and engineering-manager lenses — with a confirmation gate before any mutation.

- **Design & decisions:** CodePlans product *CodePlans Voice Assistant* (fireworks instance), architecture spec `b5b25ca8-3ee9-4847-9984-10a985b7aac9`.
- **App docs:** [voice-assistant/README.md](voice-assistant/README.md) — architecture, run instructions, tests, demo script.

## Layout

```
voice-assistant/      the assistant
  src/                Node orchestrator: CodePlans MCP client, intent router, skills, confirmation gate
  public/             browser UI: PCM mic capture/playback over WebSocket + transcript/tool-call panel
  voice/              Python Pipecat speech service (Silero VAD, Smart Turn v3.2, Moonshine STT, Kokoro TTS)
  desktop/            Electron desktop shell (main process, sidecars, config, permissions, packaging)
  demo/               test-first demo script (29 beats, 4 sessions)
  scripts/            demo script runner
  tests/              unit + local e2e tests
scripts/token-usage.mjs   token usage from the Claude Code session transcript
```

`codeplans-local/` (the local seeded CodePlans instance used for destructive testing) is **not** part of this repo — it is a separate clone with its own SQLite database and local dev keys. See `voice-assistant/README.md` for how to stand it up on port 4123.

## Quick start

From the repo root:

```bash
npm run setup            # one-time: Python 3.11 voice venv + desktop (Electron) deps
npm run dev              # Node orchestrator :4177 + speech service :4180 together
npm run desktop          # desktop app (spawns both sidecars itself — don't run `npm run dev` at the same time)
```

Open http://localhost:4177 (or the desktop window), pick a user, Start session, then Start voice (Chrome/Edge or the desktop app) or type.

| Command | What it does |
| --- | --- |
| `npm run setup` | `setup:voice` (venv + `requirements.txt`) and `setup:desktop` (`desktop/npm install`) |
| `npm run setup:voice` | Create `voice-assistant/voice/.venv` and install Pipecat deps (`PYTHON_BIN` picks the interpreter, 3.11 recommended) |
| `npm run dev` | Start orchestrator (:4177) + speech service (:4180) with prefixed logs; Ctrl+C stops both (text-only if no venv) |
| `npm run dev:inference` | Same as `dev` with optional local MLX inference enabled (see voice-assistant README) |
| `npm run dev:assistant` / `npm run dev:voice` | Start one service on its own |
| `npm run dev:codeplans` | Start the local seeded CodePlans test instance on :4123 (needs `codeplans-local/` clone; seeds on first run) |
| `npm run desktop` | Launch the Electron desktop app (owns its own sidecars) |
| `npm run desktop:inference` | Launch the desktop app with optional local MLX inference turned on (`--inference`) |
| `npm run desktop:smoke` / `desktop:smoke:inference` | `electron . --smoke-test` (with/without inference) — sidecars healthy → window loaded → SMOKE OK |
| `npm run desktop:build` | electron-builder unsigned macOS `.app` → `voice-assistant/desktop/dist/` |
| `npm test` | 68 tests (router, MCP client, orchestrator, desktop config, API-key session, local e2e) |
| `npm run demo` / `npm run demo:dry` | Demo script against the local instance (full / without the mutating beat) |
| `npm run voice:check -- --say "What's on my plate?" --expect "My Work"` | Headless speech-stack check |

## Tests

```bash
npm test                 # 68 tests: router, MCP client, orchestrator, desktop config, API-key session, local e2e
npm run demo -- --dry    # demo script without the mutating beat
cd voice-assistant/voice && .venv/bin/python test_voice_e2e.py --say "What's on my plate?" --expect "My Work"
```
