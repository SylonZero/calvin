# Calvin roadmap

19 December 2026 · @Sai Prakash

Calvin (named after Susan Calvin, Asimov's robopsychologist) is a desktop assistant for a builder who is new to AI-assisted coding: it helps them plan, hands work to a coding harness such as Claude Code, explains what the harness did, and keeps the architecture and design record current in CodePlans. Voice, typing and card clicks are three ways into one conversation engine. Calvin never writes code.

## Where it stands

The repo ([SylonZero/calvin](https://github.com/SylonZero/calvin)) is at **v0.10.0**:

- **v0.8.0** — wired to the CodePlans voice endpoint, new mockup UI, rituals engine (action-driven, inference review brief).
- **PR #18** — local inference baseline moved to **Gemma 4 12B** (`mlx-community/gemma-4-12B-it-OptiQ-4bit`), default timeout 12 s → 20 s; routing eval 51/51.
- **PR #19** — **pending offers**: a reply's closing yes/no question is deterministic and stored as the intent + args a "yes" runs; offers never mutate; bare yes/no asks a clarifying question; repeat guard; 51/51 eval.
- **v0.9.0 (plan 1)** — **rename to Calvin**: workspace, packages (`@calvin/*`), desktop identity, UI copy, docs and links; one-time import of the old desktop `config.json`. No behaviour change.
- **v0.10.0 (plan 2)** — **one conversation engine, three ways in**: modality-neutral turn contract and `/api/turn`, engine-owned session state, paste-safe typed composer, card/suggestion clicks as card turns, speech service as a voice modality adapter, spoken-form and card toggles.

The design round for the Calvin round is in CodePlans (product **Calvin**): 9 specs (v2, review decisions recorded) and 10 code plans with tasks, target assets and dependency edges. Plans 1 and 2 are delivered; plans 3–10 are next.

## Who it is for now

A builder who is new to AI-assisted coding. They can describe what they want, but they do not yet know how to drive a harness such as Claude Code, Codex or OpenCode, and they lose track of architecture and design decisions as the code grows. Calvin helps them plan, hands work to a harness, explains what the harness did, and keeps the design record current.

## What we are building

1. **Rename to Calvin** — UI, window titles, docs, package and app names, CodePlans product and assets. Own first plan and PR, no behaviour change. Proposed repo name `calvin` (owner renames on GitHub).
2. **One conversation engine, three ways in** — voice, typing and card clicks produce the same turn and go through the same pipeline; every reply has a short spoken form and a richer card, each switchable; typed input is first-class; session state belongs to the engine.
3. **Connector model** — code spec registry (CodePlans first), code host (GitHub first), harness (Claude Code first); each with a small contract, declared capabilities and a curated toolset; existing CodePlans integration refactored into the first registry connector with no behaviour change.
4. **Calvin's own database** — SQLite + Drizzle in userData, owned by the orchestrator: project registry, connector config (no secrets), ritual/decision log with modality and timestamp, migrated settings. Secrets in the OS keychain. Driver decision recorded in a design note (proposed: `node:sqlite` + Drizzle 1.0 RC, verified in Electron 45.7 / Node 24.24).
5. **Setup wizard for a beginner** — what are you building and where is the repo; registry (connect existing or local CodePlans); model (local or own key for Claude/OpenAI/OpenAI-compatible); harness (detect and connect); voice optional. Local CodePlans installs, starts, creates the account, key and first product with no terminal.
6. **Model providers and conversation tiers** — Claude and OpenAI BYOK beside the local providers; *routed* (deterministic router leads, model never calls tools) and *model-led* (tool-calling loop over curated toolsets; reads free, writes become proposals through the same gate); same turn output, validator and gate; streaming and spoken acknowledgement; clear UI notice when content leaves the machine.
7. **Claude Code harness** — phase 1 read-only (sessions, activity, changes); phase 2 hand a task from a code plan after read-back and explicit yes. Uses the documented Agent SDK / headless interface; never passes a permission-skipping flag.
8. **Beginner rituals** — keep spec review; add start a project, plan a feature, hand off to the harness, review what the harness did, record a design note; lenses and pattern cards apply inside rituals; allowed tools per connector kind in both tiers.

## Plan map

Each plan is its own branch, PR, tests + eval, design notes, release and journey entry. Releases continue from v0.9.0; the round closes with v1.0.0.

| # | Plan | Type | Depends on | Release |
| --- | --- | --- | --- | --- |
| 1 | Rename to Calvin — **done (PR #20)** | refactor | — | v0.9.0 |
| 2 | One conversation engine: three ways in — **done (PR #21)** | feature | 1 | v0.10.0 |
| 3 | Calvin's own database and secrets | feature | 1, 2 | v0.11.0 |
| 4 | Connector model + CodePlans registry connector | refactor | 2, 3 | v0.12.0 |
| 5 | Model providers: Claude, OpenAI, model-led tier | feature | 2, 4 | v0.13.0 |
| 6 | Claude Code harness connector (read-only → hand-off) | feature | 4 | v0.14.0 |
| 7 | GitHub code host connector | feature | 3, 4 | v0.15.0 |
| 8 | Registry writes and the universal confirmation gate | feature | 4 | v0.16.0 |
| 9 | Beginner setup wizard and local CodePlans runtime | feature | 3, 4, 5, 6 + PyInstaller voice packaging | v0.17.0 |
| 10 | Beginner rituals, lenses and patterns + done-when walkthrough | feature | 5, 6, 7, 8, 9 | v1.0.0 |

**Prerequisite (met):** CodePlans **v0.7.16** is shipped, pinned and live on Railway. It includes the voice endpoint (`/api/mcp/voice/mcp`, review-only) and the write tools (`create_spec`, `update_spec`, `create_code_plan`, `create_task`, `record_design_note`) on `/api/mcp/mcp`. Still needed for plan 9: pin the v0.7.16 standalone tarball URL and SHA-256 for the local runtime.

**Carried-over work:** the open plan *Final packaging work for the desktop app* (PyInstaller voice bundling, work item `b5b5c4c0`) is a prerequisite for the "once by voice" clean-machine walkthrough; the open follow-up work item `3d690168` (8 refinements) stays open for review.

## Decisions and constraints

- **Safety contract.** Every write is read back and needs an explicit yes, whichever tier and modality produced it. Calvin never deletes, archives, activates or ships anything, and never passes a harness a flag that skips its own permission prompts.
- **Two tiers, one assistant.** Routed for small local models (today's design); model-led for cloud models and large local ones. Both emit the same turn output and pass the same validator and gate. Default tier per provider/model with a user override (routed for the 12B baseline; model-led for Claude and OpenAI).
- **Secrets out of the database.** API keys live in the OS keychain (Electron `safeStorage`); the database keeps only references.
- **Local CodePlans for a beginner.** Download the pinned v0.7.16 tarball on first use, cache it in userData, verify its SHA-256 hash before running it; run on loopback by the Desktop Shell with the app's Node runtime; restart reuses data, upgrade runs migrations, uninstall offers to keep data. Cloning the repo and containers were rejected (need git/Node/pnpm or Docker).
- **Database driver.** Stable Drizzle + `better-sqlite3` (the same pairing CodePlans runs on SQLite), wrapped behind one module (`libs/infrastructure/db/driver.mjs`).
- **Harness auth.** The Claude Agent SDK docs do not allow third-party products to offer claude.ai login without approval; the harness uses the user's Anthropic API key (same key as the Claude model provider). Calvin manages the sessions it starts and observes external sessions best-effort; the optional `http` hook is opt-in and off by default.
- **Writes and keys.** Writes go through `/api/mcp/mcp` (the voice endpoint stays review-only). Existing CodePlans instances use a new **`author` scope** (`lib/mcp/tool-scopes.ts`): create/update only, never delete/archive/activate/complete/ship, enforced server-side. The local instance gets a full write key that never leaves the machine.
- **Eval.** Model-led eval runs in CI on recorded fixtures; a manual/nightly live run against Claude and OpenAI refreshes them. Routed eval stays at 100%.
- **Out of scope this round:** work-management stores, cloud voice services, other registries, GitLab, a Tauri shell.

## Decisions (review, 19 Dec)

1. **Repo name:** `calvin`.
2. **CodePlans release:** v0.7.16 (shipped, pinned in enterprise, live on Railway). Write tools are already on master and exposed on `/api/mcp/mcp`; the voice endpoint is review-only, so Calvin uses `/api/mcp/mcp` for writes.
3. **Local distribution:** download the pinned tarball on first use, cache it, verify its hash.
4. **SQLite driver:** stable Drizzle + `better-sqlite3`, wrapped behind one module.
5. **Harness:** Anthropic API key for Claude Code sessions; Calvin manages the sessions it starts and observes external ones best-effort; the `http` hook is opt-in, off by default.
6. **Tier defaults:** routed for the 12B baseline and any local model under ~30B; model-led for Claude/OpenAI; user override; confirm the threshold with the eval.
7. **Writes/keys:** add an `author` scope to CodePlans (`lib/mcp/tool-scopes.ts`): create/update only, never delete/archive/activate/complete/ship, enforced server-side; used for existing instances. The local instance gets a full write key that never leaves the machine.
8. **Model-led eval:** recorded fixtures in CI, plus a manual/nightly live run against Claude and OpenAI that refreshes them.
9. **Start a project:** Calvin proposes assets from the repo structure; the user confirms or edits.
10. **Old data:** import an existing desktop `config.json` once on first launch, keep the original, log what was imported, and have the user re-enter any keys.

## Open items

- Pin the v0.7.16 standalone tarball URL and SHA-256 for the Local CodePlans Runtime (plan 9).
- CodePlans: add the `author` scope in `lib/mcp/tool-scopes.ts` (work item `d1180bfe`, plan 8 consumes it).
- Confirm the local-model size threshold (~30B) for the model-led tier with the model-led eval.

## Done when

On a clean machine, a new user installs the packaged app, completes the wizard with a local CodePlans and their own model key, starts a project, plans one feature, hands it to Claude Code, hears or reads what changed, and confirms a design note, with no terminal and no help. The same walkthrough passes once by voice and once by typing only.
