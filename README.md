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

```bash
# 1. Local CodePlans test instance on :4123 (see voice-assistant/README.md)
# 2. Assistant (Node, :4177)
cd voice-assistant && npm start
# 3. Speech service (Pipecat, :4180)
cd voice/ && .venv/bin/python server.py
```

Open http://localhost:4177, pick a demo user, Start session, then Start voice (Chrome/Edge) or type.

## Tests

```bash
cd voice-assistant
npm test                 # 60 tests: router, MCP client, orchestrator, local e2e
npm run demo -- --dry    # demo script without the mutating beat
cd voice && .venv/bin/python test_voice_e2e.py --say "What's on my plate?" --expect "My Work"
```
