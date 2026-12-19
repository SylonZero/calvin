# Jarvis — CodePlans voice assistant (fireworks buildathon)

A voice-activated assistant that works with a CodePlans instance (via its MCP server): switch between products and assets by voice, and work through the My Work queue — including architect and engineering-manager lenses — with a confirmation gate before any mutation.

Jarvis connects to CodePlans' **voice toolset endpoint** (`/api/mcp/voice/mcp`) — a smaller MCP surface with voice instructions plus `get_spec_outline`, `get_spec_section`, `diff_spec`, `defer_review_item` and channel/lens-aware decisions — and its UI follows `docs/jarvis-mockup-1.html` (reactive state ring, conversation card, captions, up-next panel).

The repo is an **NX workspace** (Nx + pnpm workspaces, Node 24 ESM) with two apps that share the same libraries:

| Project | Path | What it is |
| --- | --- | --- |
| `@jarvis/jarvis` | `apps/jarvis` | **Jarvis** — the main product app an end user connects to their own CodePlans account (packaged by the desktop shell) |
| `@jarvis/jarvis-mvp` | `apps/jarvis-mvp` | **jarvis-mvp** — the original MVP voice assistant kept as a testing tool (demo keys file, demo-user picker, 29-beat demo script); browser/dev only |
| `@jarvis/desktop` | `apps/desktop` | Electron desktop shell — wraps **jarvis** only |
| `@jarvis/ui` | `libs/ui` | Shared UI: transcript, context bar, voice client + AudioWorklet, styles, settings/wizard views |
| `@jarvis/domain` | `libs/domain` | Pure domain logic: session context, deterministic intent router, skills, confirmation gate, orchestrator |
| `@jarvis/infrastructure` | `libs/infrastructure` | I/O: CodePlans MCP client, inference provider clients, config store, HTTP server transport |
| `@jarvis/voice` | `services/voice` | Python Pipecat speech service (Silero VAD, Smart Turn v3.2, Moonshine STT, Kokoro TTS) + bundled MLX inference |

Dependency direction (enforced by `pnpm lint:boundaries`): `apps/* → libs/*`; `libs/domain → libs/infrastructure`; `libs/infrastructure` imports nothing above it; apps never import another app; `libs/ui` is browser-only; `libs/domain` is pure logic.

Design lives in CodePlans (fireworks instance, product *CodePlans Voice Assistant*): monorepo architecture spec `9eabec63`, account settings `ef4cdb08`, inference providers `f7a2ecca`, voice settings `558a6fae`.

`codeplans-local/` (the local seeded CodePlans instance used for destructive testing) is **not** part of this repo — it is a separate clone with its own SQLite database and local dev keys. See `apps/jarvis-mvp/README.md` for how to stand it up on port 4123.

## Quick start

From the repo root:

```bash
pnpm install              # Nx + workspace links
pnpm setup            # one-time: Python 3.11 voice venv + desktop (Electron) deps
pnpm dev              # jarvis-mvp test harness: Node :4177 + speech service :4180
pnpm dev:jarvis       # jarvis product app: Node :4177 + speech service :4180
pnpm desktop          # desktop app around jarvis (spawns both sidecars itself — don't run dev at the same time)
```

| Command | What it does |
| --- | --- |
| `pnpm setup` | `setup:voice` (venv + `services/voice/requirements.txt`) and `setup:desktop` (`apps/desktop` pnpm install) |
| `pnpm setup:voice` | Create `services/voice/.venv` and install Pipecat deps (`PYTHON_BIN` picks the interpreter, 3.11 recommended) |
| `pnpm dev` / `pnpm dev:mvp` | Start **jarvis-mvp** (orchestrator :4177 + speech service :4180) with prefixed logs; Ctrl+C stops both (text-only if no venv) |
| `pnpm dev:jarvis` | Start **jarvis** (orchestrator :4177 + speech service :4180) |
| `pnpm dev:inference` | `dev` with optional local MLX inference enabled (defaults to Gemma 4 12B; override with `INFERENCE_MODEL`) |
| `pnpm dev:assistant` / `pnpm dev:voice` | Start one service on its own (jarvis-mvp server / speech service) |
| `pnpm dev:codeplans` | Start the local seeded CodePlans test instance on :4123 (needs `codeplans-local/` clone; seeds on first run) |
| `pnpm desktop` | Launch the Electron desktop app around **jarvis** (owns its own sidecars) |
| `pnpm desktop:inference` | Launch the desktop app with optional local MLX inference turned on (`--inference`) |
| `pnpm desktop:smoke` / `desktop:smoke:inference` | `electron . --smoke-test` (with/without inference) — sidecars healthy → window loaded → SMOKE OK |
| `pnpm desktop:harness` / `desktop:harness:inference` | Launch the desktop app in **test-harness mode** (`--harness`): the shell wraps **jarvis-mvp** (demo keys + demo-user picker) instead of jarvis; with inference on, the harness defaults to Gemma 4 12B (`mlx-community/gemma-4-12B-it-OptiQ-4bit`; set `INFERENCE_MODEL=mlx-community/gemma-4-e2b-it-4bit` for the faster 3.6 GB variant); dev-only, ignored when packaged |
| `pnpm desktop:smoke:harness` | `electron . --smoke-test --harness` — harness-mode smoke check |
| `pnpm desktop:build` | electron-builder unsigned macOS `.app` → `apps/desktop/dist/` |
| Account settings / wizard | In Jarvis: **Settings** (topbar) or the automatic first-run wizard; stored in `config.json` `account` block (0600) — see [apps/jarvis/README.md](apps/jarvis/README.md) |
| `pnpm test` | `nx run-many -t test` — all JS test targets (domain, infrastructure, jarvis, jarvis-mvp, desktop) |
| `pnpm test:voice` | Python inference + voice-settings unit checks (`services/voice/test_inference_unit.py`) |
| `pnpm lint:boundaries` | Dependency-direction lint for the monorepo |
| `pnpm graph` | `nx graph` — the project graph |
| `pnpm demo` / `pnpm demo:dry` | Demo script against the local instance (full / without the mutating beat) |
| `pnpm voice:check --say "What's on my plate?" --expect "My Work"` | Headless speech-stack check |
| `pnpm eval:routing` | Routing eval over 39 golden utterances through the deterministic + model pipeline; per-category accuracy, latency stats, misses (`-- --min 0.8 --verbose --json`) |

## Rituals

Ritual skill files live in `rituals/*.md` — plain markdown with a small front-matter block and numbered steps. Each step can name a deterministic `action:` that runs as soon as the step begins, a `prompt:` for a choice, the MCP `tools:` that complete it, and an `exit:` criterion; `allowedTools:` limits what MCP calls the ritual may make while it is running (anything else is refused before it reaches CodePlans). Built-in actions: `queue_top` (top 3 specs with clickable choices), `diff`, `outline` (sections as choices), `discussion`, `decide`, `needs_you`, `blocking`, `panel`. Starting a ritual runs its first action immediately — Spec review opens with the top three unreviewed or in-progress specs, not instructions — and picking one reads the spec (with an inference-written brief and key points when inference is on), runs `diff_spec`, and offers the sections to read. Three ship today: **Spec review** (architect), **Morning triage** (code owner) and **Release check** (eng manager). Add your own file and restart.

```bash
# in the harness / product app
"start the spec review ritual"   # runs step 1 at once: top 3 specs, with choices in the card
"the second one"                 # pick a choice (or click it); the next steps run automatically
"next step"                      # advance manually
"where are we in the ritual"     # status
"stop the ritual"
```

The parser and loader live in `libs/infrastructure/rituals.mjs`; `libs/domain/src/orchestrator.mjs` runs the active ritual, enforces `allowedTools`, advances a step when one of its tools runs, and suggests the current step's prompt in Up next. `JARVIS_RITUALS_DIR` overrides the folder.

## Tests

```bash
pnpm test                 # 83 JS tests across the workspace (domain, infrastructure, jarvis, jarvis-mvp, desktop)
pnpm test:voice       # 6 Python inference unit checks
pnpm lint:boundaries  # 0 violations expected
pnpm demo --dry    # demo script without the mutating beat (needs a fresh local seed)
```

App details: [apps/jarvis-mvp/README.md](apps/jarvis-mvp/README.md) (MVP test harness, demo script, local inference), [apps/jarvis/README.md](apps/jarvis/README.md) (product app: account settings, first-run wizard, inference providers, voice settings).
