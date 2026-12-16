# Jarvis — CodePlans voice assistant (fireworks buildathon)

A voice-activated assistant that works with a CodePlans instance (via its MCP server): switch between products and assets by voice, and work through the My Work queue — including architect and engineering-manager lenses — with a confirmation gate before any mutation.

The repo is an **NX workspace** (Nx + npm workspaces, Node 24 ESM) with two apps that share the same libraries:

| Project | Path | What it is |
| --- | --- | --- |
| `@jarvis/jarvis` | `apps/jarvis` | **Jarvis** — the main product app an end user connects to their own CodePlans account (packaged by the desktop shell) |
| `@jarvis/jarvis-mvp` | `apps/jarvis-mvp` | **jarvis-mvp** — the original MVP voice assistant kept as a testing tool (demo keys file, demo-user picker, 29-beat demo script); browser/dev only |
| `@jarvis/desktop` | `apps/desktop` | Electron desktop shell — wraps **jarvis** only |
| `@jarvis/ui` | `libs/ui` | Shared UI: transcript, context bar, voice client + AudioWorklet, styles, settings/wizard views |
| `@jarvis/domain` | `libs/domain` | Pure domain logic: session context, deterministic intent router, skills, confirmation gate, orchestrator |
| `@jarvis/infrastructure` | `libs/infrastructure` | I/O: CodePlans MCP client, inference provider clients, config store, HTTP server transport |
| `@jarvis/voice` | `services/voice` | Python Pipecat speech service (Silero VAD, Smart Turn v3.2, Moonshine STT, Kokoro TTS) + bundled MLX inference |

Dependency direction (enforced by `npm run lint:boundaries`): `apps/* → libs/*`; `libs/domain → libs/infrastructure`; `libs/infrastructure` imports nothing above it; apps never import another app; `libs/ui` is browser-only; `libs/domain` is pure logic.

Design lives in CodePlans (fireworks instance, product *CodePlans Voice Assistant*): monorepo architecture spec `9eabec63`, account settings `ef4cdb08`, inference providers `f7a2ecca`, voice settings `558a6fae`.

`codeplans-local/` (the local seeded CodePlans instance used for destructive testing) is **not** part of this repo — it is a separate clone with its own SQLite database and local dev keys. See `apps/jarvis-mvp/README.md` for how to stand it up on port 4123.

## Quick start

From the repo root:

```bash
npm install              # Nx + workspace links
npm run setup            # one-time: Python 3.11 voice venv + desktop (Electron) deps
npm run dev              # jarvis-mvp test harness: Node :4177 + speech service :4180
npm run dev:jarvis       # jarvis product app: Node :4177 + speech service :4180
npm run desktop          # desktop app around jarvis (spawns both sidecars itself — don't run dev at the same time)
```

| Command | What it does |
| --- | --- |
| `npm run setup` | `setup:voice` (venv + `services/voice/requirements.txt`) and `setup:desktop` (`apps/desktop` npm install) |
| `npm run setup:voice` | Create `services/voice/.venv` and install Pipecat deps (`PYTHON_BIN` picks the interpreter, 3.11 recommended) |
| `npm run dev` / `npm run dev:mvp` | Start **jarvis-mvp** (orchestrator :4177 + speech service :4180) with prefixed logs; Ctrl+C stops both (text-only if no venv) |
| `npm run dev:jarvis` | Start **jarvis** (orchestrator :4177 + speech service :4180) |
| `npm run dev:inference` | `dev` with optional local MLX inference enabled |
| `npm run dev:assistant` / `npm run dev:voice` | Start one service on its own (jarvis-mvp server / speech service) |
| `npm run dev:codeplans` | Start the local seeded CodePlans test instance on :4123 (needs `codeplans-local/` clone; seeds on first run) |
| `npm run desktop` | Launch the Electron desktop app around **jarvis** (owns its own sidecars) |
| `npm run desktop:inference` | Launch the desktop app with optional local MLX inference turned on (`--inference`) |
| `npm run desktop:smoke` / `desktop:smoke:inference` | `electron . --smoke-test` (with/without inference) — sidecars healthy → window loaded → SMOKE OK |
| `npm run desktop:build` | electron-builder unsigned macOS `.app` → `apps/desktop/dist/` |
| Account settings / wizard | In Jarvis: **Settings** (topbar) or the automatic first-run wizard; stored in `config.json` `account` block (0600) — see [apps/jarvis/README.md](apps/jarvis/README.md) |
| `npm test` | `nx run-many -t test` — all JS test targets (domain, infrastructure, jarvis, jarvis-mvp, desktop) |
| `npm run test:voice` | Python inference + voice-settings unit checks (`services/voice/test_inference_unit.py`) |
| `npm run lint:boundaries` | Dependency-direction lint for the monorepo |
| `npm run graph` | `nx graph` — the project graph |
| `npm run demo` / `npm run demo:dry` | Demo script against the local instance (full / without the mutating beat) |
| `npm run voice:check -- --say "What's on my plate?" --expect "My Work"` | Headless speech-stack check |

## Tests

```bash
npm test                 # 83 JS tests across the workspace (domain, infrastructure, jarvis, jarvis-mvp, desktop)
npm run test:voice       # 6 Python inference unit checks
npm run lint:boundaries  # 0 violations expected
npm run demo -- --dry    # demo script without the mutating beat (needs a fresh local seed)
```

App details: [apps/jarvis-mvp/README.md](apps/jarvis-mvp/README.md) (MVP test harness, demo script, local inference), [apps/jarvis/README.md](apps/jarvis/README.md) (product app: account settings, first-run wizard, inference providers, voice settings).
