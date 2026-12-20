# Calvin roadmap

19 December 2026 · @Sai Prakash

Calvin (named after Susan Calvin, Asimov's robopsychologist) is a desktop assistant for a builder who is new to AI-assisted coding: it helps them plan, hands work to a coding harness such as Claude Code, explains what the harness did, and keeps the architecture and design record current in CodePlans. Voice, typing and card clicks are three ways into one conversation engine. Calvin never writes code.

## Where it stands

The repo ([SylonZero/calvin](https://github.com/SylonZero/calvin)) is at **v1.5.0** — all ten Calvin plans are built and shipped, BYOK inference is integrated end to end, and Calvin now walks the review queue like a chief of staff:

- **v0.8.0** — wired to the CodePlans voice endpoint, new mockup UI, rituals engine (action-driven, inference review brief).
- **PR #18** — local inference baseline moved to **Gemma 4 12B** (`mlx-community/gemma-4-12B-it-OptiQ-4bit`), default timeout 12 s → 20 s; routing eval 51/51.
- **PR #19** — **pending offers**: a reply's closing yes/no question is deterministic and stored as the intent + args a "yes" runs; offers never mutate; bare yes/no asks a clarifying question; repeat guard; 51/51 eval.
- **v0.9.0 (plan 1)** — **rename to Calvin**: workspace, packages (`@calvin/*`), desktop identity, UI copy, docs and links; one-time import of the old desktop `config.json`. No behaviour change.
- **v0.10.0 (plan 2)** — **one conversation engine, three ways in**: modality-neutral turn contract and `/api/turn`, engine-owned session state, paste-safe typed composer, card/suggestion clicks as card turns, speech service as a voice modality adapter, spoken-form and card toggles.
- **v0.11.0 (plan 3)** — **database and secrets**: stable Drizzle + better-sqlite3 behind one module, migrations, legacy `config.json` import, audit log with modality, safeStorage keychain secrets.
- **v0.12.0 (plan 4)** — **connector model**: kinds, capabilities, curated toolsets, forbidden-name rejection, registry with degradation, CodePlans voice toolset behind the contract.
- **v0.13.0 (plan 5)** — **Claude/OpenAI and the model-led tier**: BYOK providers, tier defaults and disclosure, tool-calling loop with write proposals behind the gate, model-led eval (fixtures 5/5).
- **v0.14.0 (plan 6)** — **Claude Code harness**: read-only sessions/changes and gated hand-off, transcript adapter, permission-safe.
- **v0.15.0 (plan 7)** — **GitHub code host**: read-only curated toolset.
- **v0.16.0 (plan 8)** — **registry writes and the gate**: author-scoped create/update tools over `/api/mcp/mcp`, explicit-yes gate, audit.
- **v0.17.0 (plan 9)** — **beginner wizard and local CodePlans runtime**: pinned tarball download/cache/SHA-256 verify, lifecycle, wizard steps, harness detection, project registry.
- **v1.0.0 (plan 10)** — **beginner rituals, lenses and patterns**: five new rituals, lens and pattern cards, done-when walkthrough E2E by typing and by voice.
- **v1.5.0** — **three parallel builds** (sub-agents in worktrees on `feat/fireworks-provider`, `feat/foreman`, `feat/learning-loop`; merged 1 → 2 → 3 with the migrations renumbered, 0001 foreman + 0002 learning-loop):
  - **Fireworks / Nexus provider** (PR #40): `FireworksProvider` (OpenAI-format, `https://api.fireworks.ai/inference/v1`, `accounts/fireworks/models/...` ids) and `NexusProvider` (Fireworks' Anthropic-format endpoint via base-URL override), wired through factory, Settings/wizard and the keychain; Anthropic-only request fields (`cache_control`, `output_config.effort`, `fallbacks` + beta header, `providerContent`/thinking replay) gated per provider capability (Claude all four; Nexus effort only; Fireworks/OpenAI none); OpenAI-format path brought up to the Claude fixes (`finish_reason: length` → cut-off retry then fallback, `content_filter` → refusal, parallel tool calls as separate tool messages in order, errors flagged). Eval support (`tools/eval-provider.mjs`, per-provider fixtures/pricing, turn latency median/p90). **Measured (live): Claude Sonnet 5.5 — model-led 5/5, sitting 2/2, $0.0179 avg per sitting, 11 model rounds, model-led turn latency median 3.2 s / p90 3.5 s. Fireworks `auto` (nexus endpoint, key exported in the env; `auto` only — never specific model ids) — sitting 2/2, $0.0042 avg per sitting, 12 model rounds, model-led turn latency median 1.5 s / p90 1.9 s; model-led eval 2–3/5 live (the router over-explores and does not converge on single-task prompts: it searches/reads before proposing and does not decline the forbidden delete plainly).** Fixtures: `tools/eval-sitting-fixtures.nexus.json` recorded from the auto run; the eval prefers Fireworks-reported `usage.cost` and has an `auto` fallback price.
  - **Proactive foreman** (PR #39): `libs/domain/src/foreman.mjs` with three watchers — harness finished (handed-off Claude Code sessions), review became blocking (polls `get_review_queue`), scheduled morning triage at a Settings time; each event becomes an existing pending offer (intent + args a yes runs) with a card, spoken via preview TTS, and an Electron `Notification` when unfocused; quiet rules (queue while a turn or confirmation is active, dedupe by kind+ref, snooze), one Settings switch (default on), `foreman_events` table so a restart never re-fires.
  - **Learning loop** (PR #38): memory — `memories` table (scope user/project, source, validFrom/validTo/supersededBy), propose/forget/supersede through the read-back + explicit-yes gate, caps 30 user / 50 project, Settings → Memory, facts in force sent in the segment-start dynamic context; FTS5 `session_search` over turns, ritual runs and decisions with a read-only `search_past_sessions(query)` tool; learned rituals — "Save this as a ritual?" after a completed ritual or ≥3 tool steps, markdown generated into userData, validated with `parseRitual`, allowedTools must be a subset of the curated toolset, read back + explicit yes, listed as learned; "Improve ritual X" through the same gate keeps the previous version.
  - **Verification:** 315 JS tests across 6 projects + 20 Python, boundary lint clean (57 files, 138 imports), sitting eval 2/2 and model-led 5/5 in fixture mode and live.
- **v1.4.3** — **append-only model history**: the model-led conversation is a segment per walkthrough item (`ctx.modelSegment = { key, startIndex, system }`; free conversation outside a walkthrough, capped at 12 user turns). A segment only ever appends — nothing sent is removed, reordered or shortened — and the system prompt (stable + per-item dynamic) is fixed when the segment starts. The first request of a new segment has no history. The sitting eval reports per-round token numbers and cache reads and checks they grow within an item. Cold live sitting: in=34 · cacheWrite=7,725 · cacheRead=38,016 · out=1,361 · $0.0368 (each item falls back to 3,051 cache-read tokens for tools + fixed prompt, then grows to 3,891–3,974); warm: $0.0181/$0.0177.
- **v1.4.2** — **model-led eval live fixtures**: live run 5/5 on Claude Sonnet 5.5; fixtures re-recorded from the live model (5/5 in fixture mode); eval stub registry made realistic and a plain-refusal counts for forbidden actions.
- **v1.4.1** — **Claude provider fixes**: `chatWithTools` returns `stopReason` (and `stopDetails` on a refusal); `max_tokens` cut-offs never speak a partial reply or run half-formed tool calls (one retry with more room, then a short fallback), refusals say so plainly and log the category; `max_tokens` raised to 8000 and thinking effort set explicitly (`output_config: { effort: 'low' }` by default, medium/high available); server-side fallback on refusals (`anthropic-beta: server-side-fallback-2026-07-01`, `fallbacks: 'default'`); the model's own content blocks (thinking + signatures) are sent back untouched via `providerContent`, and the model-led exchange (tool rounds included) is kept in the history; parallel tool results are merged into one user message with `is_error` on failures. Live sitting: 11 model rounds per sitting (down from 16–18), cost ~$0.019 at effort low vs $0.026 at medium; low kept.
- **v1.4.0** — **Anthropic prompt caching**: the Claude provider caches the tool list (breakpoint on the last tool, tools sorted by name so the prefix is byte-identical), a split `{ stable, dynamic }` system prompt (the fixed prompt cached, the walkthrough's per-item context after it), and the growing conversation via top-level automatic caching (5-minute default TTL). The sitting eval reports the four token numbers (uncached input, cache write, cache read, output) and cost, and checks the cache stays working: two identical requests (second reads > 0) and monotonic cache reads across tool rounds within a turn. Live sitting cost drops from $0.1920 to ~$0.04–0.08 per sitting (uncached input ~46 tokens per sitting; ~82–86K tokens read from cache).
- **v1.3.1** — **walkthrough review fixes**: the brief reports `summary.deferred` as still deferred (hidden) and detects items back from a deferral from the row or My Work; undecided v1 specs open with their outline instead of a "v1 → v1" diff; a sitting is the `suggestedPass` (top 12) with "N more in your queue" at the close; unknown/missing decisions and empty comments are refused, `approve_spec` on a plan maps to `decide_review`, deferrals with both a date and `untilChanged` read back both; CodePlans connector tools now carry JSON input schemas so the model calls them with the right arguments; local-instance walkthrough e2e added; sitting fixtures recorded live from Claude (`--record`), live run 2/2 (typed + voice).
- **v1.2.0** — **author-scope close-out**: `update_task_status` and `update_work_item_status` in the gated write toolset, `CODEPLANS_API_KEY` review-scoped and `CODEPLANS_WRITE_API_KEY` author-scoped, Settings and the wizard take both keys.
- **v1.3.0** — **queue walkthrough and sitting eval**: new `queue-walkthrough` ritual (engine-owned agenda from `suggestedPass`, cursor, outcomes, `checkedAt`; model-led conversation per item; read-back + explicit yes with `expectedVersion` and `channel`; `untilChanged` deferral default; next-item offers; interruption/resume; closing summary), modality-aware decision channel, and `pnpm eval:sitting` (typed + voice sittings over a seeded 12-item queue scoring brief, order, momentum, change awareness, safety, defer, close, and turns/tokens per item; fixtures for CI, `--live`/`--record` with Claude or OpenAI). Fixture sitting 2/2; live run pending an API key.
- **v1.1.0** — **BYOK integration**: model-led turns share the engine post-processing (rituals, offers, audit, repeat guard), cloud providers default to their own model and are always model-led, keys move into the OS keychain at save time, the real Claude Code CLI runner is wired for hand-off, and `/api/turn` streams acknowledgement lines (token-level reply streaming still open).

The design round lives in CodePlans (product **Calvin**): 9 specs (v2, review decisions recorded) and 10 code plans — all ten are now completed and shipped as v0.9.0 through v1.0.0.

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
| 3 | Calvin's own database and secrets — **done (PR #22)** | feature | 1, 2 | v0.11.0 |
| 4 | Connector model + CodePlans registry connector — **done (PR #23)** | refactor | 2, 3 | v0.12.0 |
| 5 | Model providers: Claude, OpenAI, model-led tier — **done (PR #24)** | feature | 2, 4 | v0.13.0 |
| 6 | Claude Code harness connector — **done (PR #25)** | feature | 4 | v0.14.0 |
| 7 | GitHub code host connector — **done (PR #26)** | feature | 3, 4 | v0.15.0 |
| 8 | Registry writes and the universal confirmation gate — **done (PR #27)** | feature | 4 | v0.16.0 |
| 9 | Beginner setup wizard and local CodePlans runtime — **done (PR #28)** | feature | 3, 4, 5, 6 + PyInstaller voice packaging | v0.17.0 |
| 10 | Beginner rituals, lenses and patterns + done-when walkthrough — **done (PR #29)** | feature | 5, 6, 7, 8, 9 | v1.0.0 |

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

- **Pin the CodePlans standalone tarball** URL and SHA-256 in `CODE_PLANS_RELEASE` and wire the bootstrap handler (account/key/first product) for the local runtime; the GitHub release v0.7.16 has no binary assets yet and v0.7.17/v0.7.18 are repo tags, so a published artifact is still needed. Until then the wizard's local path returns a clear "not configured" message.
- **CodePlans `author` scope — shipped** (work item `d1180bfe` resolved): **v0.7.17** added the author scope (PR #138 `47bbaa6` + release PR #139); **v0.7.18** lets author keys close out their own work (PR #140 `42505ac` + release PR #141): mark a task done (`update_task_status`) and set a work item to resolved (`update_work_item_status`, `update_work_item`). Still refused: work item `wont_do`, triage decline, spec `active`/`archived`; completing plans and graduating work items still need a write key. Author keys never decide or approve reviews.
- **Two keys, both in the product:** `CODEPLANS_API_KEY` is a **review-scoped** key on `/api/mcp/voice/mcp` (reads + review decisions); `CODEPLANS_WRITE_API_KEY` is an **author-scoped** key on `/api/mcp/mcp` (writes). Settings → CodePlans account takes both keys (stored in the OS keychain as references), and the wizard's local CodePlans setup mints a review key and an author key on the local instance. Local dev keys: review keys in `codeplans-local/local-api-keys.json`, author keys in `codeplans-local/local-author-keys.json`.
- **PyInstaller voice bundling** (work item `b5b5c4c0`, plan 7888b900) so the packaged app has voice out of the box.
- **Model-led eval live run — done (v1.4.2)**: `pnpm eval:model-led --live` passes 5/5 on Claude Sonnet 5.5 and the fixtures in `tools/eval-model-led-fixtures.json` are now recorded from the live model (`--record`); fixture replay passes 5/5. The eval's stub registry returns realistic products, assets, queue and search results, the draft-spec prompt includes the content to draft, and a model that declines a forbidden action in words (no tool call) counts as a refusal. The routing eval on Gemma 4 12B already passes 51/51.
- **Token-level reply streaming** for model-led turns (acknowledgement streaming is in place).
- **Packaged-app check**: build the unsigned .app with the new native modules and migrations, then run the clean-machine wizard E2E.
- Open follow-up work item `3d690168` (8 refinements) remains for review.

## Done when

On a clean machine, a new user installs the packaged app, completes the wizard with a local CodePlans and their own model key, starts a project, plans one feature, hands it to Claude Code, hears or reads what changed, and confirms a design note, with no terminal and no help. The same walkthrough passes once by voice and once by typing only.
