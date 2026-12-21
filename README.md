# Calvin

**A personal agent that runs a solo builder's software factory.**

If you build alone with coding agents, you are the bottleneck: you write the specs, review the plans, hand off the work, and remember what you decided. Calvin does that with you. It plans features from a sentence, walks you through what's waiting for review, hands work to a coding agent, and keeps every spec, plan and decision on record. You can type, click or talk.

Built for the **Fireworks Ultra-fast Buildathon** (Indie track, open-weight models) by [Sai Prakash](https://www.linkedin.com/in/saips/).

**Demo video:** [Calvin demo](https://youtu.be/lvqfwKgwJK0)

**Presentation:** [Calvin demo deck](https://artifacts.mindstaq.ai/p/51ac88fd34af13e5ba000005/b0b197b7f1962413757e4b862851be79)

![My Desk, Calvin's opening screen](docs/my-desk/my-desk.png)

## What it does

| | |
| --- | --- |
| **Plan** | Say "plan a feature: let customers export their invoices as CSV". Calvin drafts the spec (goal, in scope, out of scope, done when), then a code plan with concrete tasks. |
| **Review** | "Start a review pass" walks you through what's waiting, most important first, and tells you what changed and why it matters. |
| **Hand off** | Gives the spec and plan to a coding agent (Claude Code today) and follows the session. |
| **Remember** | Every spec, plan and decision is saved in a spec registry, marked as done by Calvin. |

Two rules hold everywhere:

- **Nothing is written until you say yes.** Every write appears as a draft card with Yes, Edit and Not now.
- **It tells you what it can't do.** If you aren't allowed to approve something, Calvin doesn't offer to.

**A review pass**, most important item first, with what changed and why it matters:

![A review pass in Calvin](calvin-review-pass.png)

**A draft spec** written from one sentence, waiting for a yes:

![A draft spec card in Calvin](calvin-draft-spec.png)

## How it fits together

```
You  ──►  Calvin  ──►  Spec registry  ──►  Coding agent
(type,    (plans,      (CodePlans         (Claude Code)
 click,    reviews,     today)
 talk)     hands off)
```

Calvin keeps specs, plans and decisions in a spec registry. CodePlans is the registry supported today; GitHub folder, local folder and Notion are planned.

Calvin's own thinking runs on open-weight models through Fireworks Nexus. Claude Code is the coding agent it delegates to; other agents are planned.

## Fireworks

**In the product.** Every model reply goes through **Fireworks Nexus with Auto routing**, which picks an ultra-fast open-weight model per request (DeepSeek, GLM and Kimi in our usage). Each reply shows its model and cost, and the top bar shows the session total.

Measured with the repo's sitting eval (a full 12-item review session):

| | Fireworks Nexus Auto | Claude Sonnet 5.5 |
| --- | --- | --- |
| Median turn latency | 1.5 s | 3.2 s |
| p90 turn latency | 1.9 s | 3.5 s |
| Average cost per sitting | $0.0042 | $0.0179 |

**In the build.** Calvin was built by a coding agent running on Fireworks open-weight models through Nexus Auto: 1.82 billion tokens between Dec 15 and Dec 21, most of it on Dec 19 and 20. That speed is why 31 of the project's 39 releases shipped in the final 30 hours, around a day job.

![Nexus usage by model, Dec 15 to Dec 21](nexus-usage.png)

![Nexus savings](nexus-savings.png)

**What it taught us.** Fast is a gift, and it also gets you lost faster. Two quick UI passes shipped with every test passing and an app that didn't hold together in live use. The fix was to go back to a stable tag (v1.8.2), repair it by hand, keep the good parts, and check every change in the running app. The full story, phase by phase with token spend, is in [docs/journey.html](docs/journey.html).

## Try it

Requirements: Node 24, pnpm, a CodePlans instance with a review key and an author key, and a Fireworks API key. Python 3.11 is only needed for voice.

```bash
pnpm install
```

```bash
pnpm setup
```

```bash
pnpm desktop
```

`pnpm setup` is a one-time step that installs the desktop shell's dependencies and the voice environment. `pnpm desktop` opens Calvin as a desktop app and starts its services itself. The first-run wizard asks what Calvin should call you, connects the spec registry (CodePlans URL and keys), and sets the model. Choose **Nexus** as the provider with the model set to **auto**, and paste your Fireworks key. Keys are stored in the OS keychain.

Things to try once connected:

- `start a review pass`
- `tell me more`
- `plan a feature: let customers export their invoices as CSV`
- `yes` to save the draft spec, `yes` again for the plan

Other ways to run it:

| Command | What it does |
| --- | --- |
| `pnpm dev:calvin` | Calvin in the browser at http://localhost:4177 (don't run it alongside `pnpm desktop`) |
| `pnpm dev:codeplans` | A local seeded CodePlans on port 4123 (needs a `codeplans-local/` clone) |
| `pnpm dev` | The original test harness (demo keys and demo users) |

Voice is optional. Everything works by typing and clicking; with the speech service running, hold Space to talk.

## Tests and evals

```bash
pnpm test
```

```bash
pnpm lint:boundaries
```

```bash
pnpm eval:sitting
```

```bash
pnpm eval:model-led
```

- **Tests:** 402 JS tests across six projects, plus 20 Python checks (`pnpm test:voice`).
- **Boundary lint:** enforces the dependency direction between apps and libraries.
- **Sitting eval:** runs whole review sessions, typed and by voice, over a seeded 12-item queue, and reports turns, tokens, latency and cost. Add `--live` to run against the real model.
- **Model-led eval:** single tasks on the model-led tier, with a check that replies stay in plain language.

## How it's built

An Nx workspace (pnpm, Node 24 ESM):

| Project | Path | What it is |
| --- | --- | --- |
| `@calvin/calvin` | `apps/calvin` | The product app |
| `@calvin/desktop` | `apps/desktop` | Electron desktop shell around the product app |
| `@calvin/calvin-harness` | `apps/calvin-harness` | The original MVP, kept as a test harness |
| `@calvin/ui` | `libs/ui` | Shared browser UI |
| `@calvin/domain` | `libs/domain` | Conversation engine, rituals, the confirmation gate |
| `@calvin/infrastructure` | `libs/infrastructure` | Registry (MCP) client, inference providers, settings, HTTP server |
| `@calvin/voice` | `services/voice` | Python speech service (VAD, turn detection, STT, TTS) |

Dependencies point one way: apps use libraries, the domain uses infrastructure, and nothing imports upward.

- **Rituals** (review pass, build a feature, morning check-in and others) are plain markdown files in `rituals/`, each listing its steps and the tools it may use.
- **Reads and writes are separate.** Calvin reads and records review decisions with a review-scoped key, and writes specs, plans and notes with an author-scoped key, only after a yes.
- **Models are pluggable.** Fireworks and Nexus are the default; local models (MLX, Ollama, LM Studio) and other cloud providers can be selected in Settings.

More detail: [apps/calvin/README.md](apps/calvin/README.md), [docs/calvin-roadmap.md](docs/calvin-roadmap.md).

## What's next

- **More registries:** GitHub folder, local folder, Notion.
- **More coding agents** beyond Claude Code.
- **Hands-free reviews** by voice.
- **Community agent configs:** load working styles the community shares.
- **Sub-agents and swarms:** Calvin as the coordinator for Claude Code's advanced features, showing you how to use them.
- **Patterns and architecture:** design patterns and architecture guidance applied as you plan and review.

## Prior work

Calvin was started on Dec 15, 2026 and built during the buildathon; its full history is in this repo and in [docs/journey.html](docs/journey.html). CodePlans, the spec registry Calvin connects to, is a separate product by the same author that existed before the buildathon. Calvin talks to it through its public MCP endpoints.
