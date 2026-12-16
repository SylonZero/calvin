# CodePlans Voice Assistant roadmap

Dec 16, 2026 · @Sai Prakash

By Sunday evening, 20 December, Jarvis should run a full spoken review ritual against a voice-ready CodePlans, with lenses, pattern suggestions and a GitHub adapter, packaged so others can install it.

## Where it stands

Jarvis is at **v0.6.0** in [SylonZero/codeplans-voice-assistant](https://github.com/SylonZero/codeplans-voice-assistant):

- an NX monorepo, with the Jarvis app, a test harness, shared libraries and a Pipecat speech service (Silero VAD, Moonshine STT, Smart Turn, Kokoro TTS);
- an Electron desktop shell;
- a first-run wizard and account settings;
- local inference providers: bundled MLX with Qwen2.5-3B as the default, plus Ollama, LM Studio and any OpenAI-compatible server;
- voice and language settings;
- a review-decision confirmation gate;
- 110 JS tests and 13 Python checks.

Two things are still open. The packaged app has no voice until the Python speech service is bundled with PyInstaller. And nobody has user-tested iteration 5 yet.

On the CodePlans side, the draft plan *MCP readiness for the CodePlans Voice Assistant* (10 tasks) and its spec *MCP readiness for voice clients* (v3) cover the server changes a voice client needs. CodePlans is open source and Sai owns it, so both sides can move this week.

## Goal for the week

The goal is to make Jarvis a reason to adopt CodePlans: a useful daily tool and a strong demo. Success is one recorded session, run start to finish on a local model, with no hand-holding:

1. It opens with the queue.
2. It reads a spec section by section.
3. It says what changed since your last approval.
4. It critiques the spec through a named lens.
5. It suggests a pattern.
6. It records a confirmed decision.

## Principles and decisions

These were settled in the design conversation on 16 December, and they shape every day below.

- **CodePlans stays the first-class source.** Other tools plug in through one small work-queue contract: queue items, a read-back, and a decision. The confirmation gate already roughly is that contract. Ship exactly one adapter, for GitHub pull-request reviews: everyone has them, and they lead people to CodePlans.
- **Habit before settings.** The daily loop matters most: open Jarvis in the morning, hear the queue, clear reviews by voice. That loop decides whether this is a product or a demo.
- **Rituals are plain skill files in the repo.** Each one lists its steps and the MCP calls it may make, so open-source users can write their own. Spec review is the first ritual and the demo centrepiece.
- **Lenses are review lenses, not personas.** They are built only from rule files people actually published. Each is credited and linked, and pinned to a commit. Jarvis never speaks as the person. Teams can publish their own lens.
- **Patterns are cards in our own words.** Each card links to its source (Fowler and others), never copies it. Start with 20 to 30 integration, data and migration patterns. Pattern detection only suggests, never applies. Each decision is recorded as a design note on the asset.
- **The visuals show the data, not a face.** A reactive orb or waveform shows the states: listening, thinking, calling a tool, speaking. A card for the spec or review being read slides in beside it. There is no avatar.
- **Voice can only do safe things.** A review-only CodePlans key can read, comment, manage your own queue, and decide on reviews you’re already on. Every decision is pinned to a version. It can never activate a spec. It can approve at most 5 specs per call. And every approval still goes through the spoken read-back and an explicit yes.
- **Latency beats raw intelligence.** A small, tool-reliable model is the default, and larger local models are an option. A 27B model on a laptop is the quality setting, not the default.
- **CodePlans changes come first.** The server work runs alongside the assistant work, because the assistant’s best features depend on it.

### Lens sources and licenses

| Lens | Source | License | Ship as |
| --- | --- | --- | --- |
| Addy Osmani, Agent Skills | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | MIT, © 2025 Addy Osmani | Bundled, with notice |
| Matt Pocock, skills | [mattpocock/skills](https://github.com/mattpocock/skills) | MIT, © 2026 Matt Pocock | Bundled, with notice |
| Jesse Vincent, Superpowers | [obra/superpowers](https://github.com/obra/superpowers) | MIT, © 2025 Jesse Vincent | Bundled, with notice |
| Kent Beck, augmented coding | [KentBeck/BPlusTree3](https://github.com/KentBeck/BPlusTree3) | MIT, © 2025 Kent Beck (repo-wide) | Bundled, with notice |
| Karpathy-inspired guidelines, by Forrest Chang | [forrestchang/andrej-karpathy-skills](https://github.com/forrestchang/andrej-karpathy-skills) | Unclear: no license file found | Link only, until the license is confirmed |

Label the last one *Karpathy-inspired*: Forrest Chang wrote it from Karpathy’s posts, and it isn’t Karpathy’s own. Re-check every license against the live repo when pinning the commit. Some of the pages checked were cached copies.

## Day by day

Each day pairs CodePlans server work with the Jarvis feature that depends on it. The server lane always runs a step ahead.

*Diagram: Server access lands first; the demo ships Sunday (day-by-day plan · Wed 16 to Sun 20 December · two lanes)*

There are two gates. On Thursday, if the 3B model can’t run the spec review ritual reliably, move the demo default to a 7B to 9B model. On Saturday afternoon, try voice drafting only if workstreams 1 to 7 are done.

## Workstreams

The week has eight workstreams. Two are on the CodePlans server; the other six are in Jarvis.

| Workstream | What ships | Lives in | Done when |
| --- | --- | --- | --- |
| 1. CodePlans: voice access | Voice toolset with server instructions (T1); review-only key scope (T2) | CodePlans: MCP Server, Identity & Access | Jarvis connects to the voice endpoint with a review key; anything outside review scope is refused cleanly |
| 2. CodePlans: voice reads | `diff_spec` (T3); spec outline and section reads (T4); speakable headlines and compact JSON (T5); `since` (T6); snooze and defer (T7); decision channel (T8) | CodePlans: MCP Server, Data & Schema | “What changed since I approved v2” takes one call; a spec can be walked section by section |
| 3. Ritual engine | A loader for ritual skill files (steps, allowed MCP calls, exit criteria) and three rituals: **spec review** (architect), **morning triage** (code owner), **release check** | Jarvis: `libs/domain`, a `rituals/` folder | Each ritual runs end to end by voice; users can add their own file |
| 4. Lenses | A lens loader with pinned commits and attribution. Four bundled MIT lenses, plus the Karpathy-inspired one linked. “Look at this through Kent Beck’s lens” in spec review. Team-published lenses | Jarvis: a `lenses/` folder; CodePlans: lens on comments and decisions (T10) | A critique names its lens and source, and the lens is recorded with the comment |
| 5. Patterns | 20 to 30 pattern cards in our own words, with source links. Explain, talk through, apply (drafts a change for confirmation), and detect (suggests during spec review). Decisions recorded on the asset | Jarvis: a `patterns/` folder; CodePlans: pattern decisions on design notes (T9) | Spec review suggests a pattern with a reason, and the decision shows on the asset |
| 6. Work-queue contract and GitHub adapter | A small source interface: queue items, read-back, decision. A GitHub pull-request review adapter | Jarvis: `libs/infrastructure` | PR reviews appear in the queue beside CodePlans items, and a review can be submitted by voice |
| 7. Visuals | A reactive orb or waveform for listen, think, tool and speak. A slide-in card for the spec or review being read. Lens and pattern badges on the card | Jarvis: `libs/ui` | Each state is obvious without sound, and the card follows the conversation |
| 8. Packaging and demo | The speech service bundled with PyInstaller (the open plan *Final packaging work for the desktop app*). A demo script, and the demo video | Jarvis: `apps/desktop`, `services/voice` | A fresh install has voice out of the box; the demo runs clean on the bundled 3B model |

**Stretch: voice drafting.** This is the Saturday “big swing”: talk through a design out loud, and Jarvis drafts the spec and code plan in CodePlans for you to confirm. It needs a write-scope key, and a separate confirmation for every create. Attempt it only if workstreams 1 to 7 are done by Saturday afternoon.

## Demo script and done criteria

The demo is one spec-review session, about five minutes long. It runs on the bundled 3B model against a seeded CodePlans instance, with a review-only key on the voice endpoint. Each beat is also an acceptance test.

1. “Good morning”: Jarvis runs morning triage. It says what’s new since yesterday, with a count per section of the review queue, and proposes a pass.
2. “Start with the auth spec”: Jarvis says it’s two versions past your last approval. Then it says what changed: the auth section changed, and a rollout section was added.
3. “Read me the rollout section”: the card slides in, and Jarvis reads one section.
4. “Look at it through Kent Beck’s lens”: Jarvis critiques the section test-first, and names the lens and its source.
5. Pattern suggestion: Jarvis notices the spec writes to two datastores, and suggests the outbox pattern, with a reason.
6. “Comment on the rollout section: we need a feature flag”: Jarvis adds a section-anchored comment, tagged with the voice channel and the lens.
7. “Defer the billing spec until tomorrow”: the item leaves today’s pass.
8. “Approve the auth spec”: Jarvis reads back the spec, the version and the decision, then waits for a spoken yes. The approval is recorded as voice-made.
9. “Activate it too”: CodePlans refuses cleanly, and Jarvis explains that activation happens in the app.
10. A GitHub pull request in the same queue, reviewed by voice through the adapter.

**Done means all of these:**

- [ ] All 10 beats pass on the bundled 3B model, from a fresh install of the packaged app.
- [ ] In CodePlans, the review history shows the voice channel and the lens on the right decisions and comments.
- [ ] The CodePlans CLI test suite passes unchanged.
- [ ] The demo video is recorded, and the README links it.
- [ ] Each bundled lens ships with its license and copyright notice.

## Risks, open questions and later

The biggest risk is that the 3B model can’t run rituals reliably, even with a narrow toolset.

| Risk | What it would look like | Fallback |
| --- | --- | --- |
| A small model fumbles ritual steps | Wrong tool calls, or a lost place in the spec | Rituals drive the steps deterministically, and the model only phrases and routes. Measure on Thursday. If it fails, make a 7B to 9B model the demo default |
| Lens and pattern prompts overflow a small context | Critiques that ignore the spec, or truncated sections | Feed one section at a time, plus a condensed lens of 10 to 15 rules. Keep the full lens files for larger models |
| CodePlans server work slips | No diff or section reads by Friday | Jarvis computes the diff and the sections on its own side as a stopgap. The server keeps the review key and the voice toolset as the minimum |
| PyInstaller bundling of the speech stack fails | The packaged app has no voice on Sunday | Ship with a one-command speech-service install, and record the demo from the dev build |
| A lens license can’t be confirmed | The Karpathy-inspired file has no license file | Keep it link-only. Never bundle a file whose license can’t be opened |
| Scope: eight workstreams in five days | Saturday arrives with workstreams 4 to 6 half done | Cut in this order: the GitHub adapter, then the pattern “apply” mode, then the release-check ritual. Spec review, lenses, the diff and packaging are the demo |

### Open questions

- **CodePlans spec:** should a toolset be selected by path only, or should a key also carry a default toolset?
- **CodePlans spec:** should deferring a review be visible to others?
- **CodePlans spec:** should a product be able to block voice decisions?
- **CodePlans spec:** should a review key be able to record a pattern decision directly?
- Who is the first outside user to test Jarvis after Sunday?
- Should the pattern catalog and the lens files live in the Jarvis repo, or in a separate open repo that other tools can use?

### Later, after Sunday

- Voice drafting, if it was not reached as the stretch goal.
- More adapters through the work-queue contract, such as GitLab merge requests or Linear.
- More languages for speech recognition and voices.
- An opt-in extended key scope for marking tasks done and requesting reviews by voice.
- A Tauri shell to shrink the 258 MB Electron app.
