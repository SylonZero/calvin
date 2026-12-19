# Calvin (`apps/calvin`)

The main product app: a voice-activated CodePlans assistant an end user connects to **their own** CodePlans account.

- `src/server.mjs` — entry point: runs the shared HTTP server (`libs/infrastructure/server/http-server.mjs`) in product mode (no demo keys, no demo-user picker) and serves `public/index.html` plus the shared UI from `libs/ui/public`.
- `public/index.html` — product shell: Settings button, Start session / Reset, shared transcript, context bar and voice controls.
- Packaged by the Electron desktop shell in `apps/desktop` (only `calvin` is packaged; `calvin-harness` stays a browser/dev harness).

Run from the repo root:

```bash
pnpm dev:calvin     # orchestrator :4177 + speech service :4180
pnpm desktop        # Electron window around calvin
```

Account settings, the first-run setup wizard, pluggable local inference providers and voice/language settings are layered on by the follow-up iteration-5 plans (specs `ef4cdb08`, `f7a2ecca`, `558a6fae` in CodePlans).

Starting a session opens with a short time-aware greeting (the browser sends its IANA time zone, the server composes "Good morning/afternoon/evening, <name>. It's 6:40 pm on Wednesday 16 December."), speaks it through the speech service, and then starts voice input automatically — tap the mic button (or Cmd/Ctrl+Shift+V) to stop.

## Account settings and first-run setup wizard

Calvin uses real configuration only — no demo keys or demo users.

- **First run:** when no account is configured, `/api/config` returns `needsSetup: true` and the UI opens the setup wizard: *Welcome & account* (CodePlans URL + API key + optional display name/email, with **Test connection**) → *Inference* → *Voice & language* → *Done*. Optional steps can be skipped; closing mid-way leaves the app unconfigured and the wizard reappears next launch.
- **Settings** (topbar button) reopens the same sections and **Run setup wizard**.
- **Storage:** the account lives in `account: { url, mcpUrl, apiKey, name, email }` in the settings file (desktop: `config.json` in userData, mode 0600; dev: `CALVIN_SETTINGS_FILE`, in-memory when unset). `CODEPLANS_API_KEY` / `CODEPLANS_MCP_URL` remain env fallbacks; stored values win so saving takes effect without a restart.
- **API:** `GET /api/settings` (redacted key), `PUT /api/settings/account`, `POST /api/settings/account/test`, `POST /api/settings/account/signout`. Errors are distinct: `invalid_key`, `wrong_url`, `unreachable`, `timeout`, `tls`, `invalid_url`, `missing_key`, `invalid_key_format`.
- The API key is sent only to the configured CodePlans MCP endpoint; it is never logged, echoed by `/api/settings` (`cpk_…`), or sent to inference.

## Inference providers

Optional local inference is pluggable behind one `InferenceProvider` interface (`probe`, `listModels`, `route`, `respond`) in `libs/infrastructure/inference/`:

| UI choice | Implementation | Default endpoint |
| --- | --- | --- |
| Bundled MLX | `BundledMlxProvider` → speech service `/infer/route` + `/infer/respond` | `http://127.0.0.1:4180` |
| Ollama | `OpenAiCompatibleProvider` (preset `ollama`) | `http://localhost:11434/v1` |
| LM Studio | `OpenAiCompatibleProvider` (preset `lmstudio`) | `http://localhost:1234/v1` |
| OpenAI-compatible (llama.cpp / custom) | `OpenAiCompatibleProvider` (preset `llamacpp` / `custom`) | `http://localhost:8080/v1` or your URL |

- **Two implementations, plain `fetch`, no AI SDK.** Presets only supply a default base URL and label. Both use the shared validation policy (`INFERABLE_INTENTS`, `NEVER_INFERRED`, confidence ≥ 0.55, `acceptHumanizedSpeech`); any failure, timeout or invalid payload falls back to the deterministic router and template speech.
- **Settings → Inference** (and wizard step 2): enable toggle, provider picker, editable base URL, optional bearer token for custom endpoints, model picker (curated for bundled MLX: Qwen2.5 3B/7B, Gemma 2 9B; from `/v1/models` for the others), **Test connection**, **Sample test** (dry-run route + humanized reply, no CodePlans calls), **Save**.
- **Config:** `inference: { enabled, provider: 'bundled-mlx' | 'openai-compatible', preset, model, baseUrl, apiKey, timeoutMs }` in the settings file; env fallbacks `INFERENCE_PROVIDER`, `INFERENCE_PRESET`, `INFERENCE_MODEL`, `INFERENCE_BASE_URL`, `INFERENCE_TIMEOUT_MS`, `INFERENCE_ENABLED`. Desktop `--inference` forces inference on for the session (`CALVIN_INFERENCE_OVERRIDE=1`).
- **API:** `PUT /api/settings/inference`, `POST /api/settings/inference/probe`, `POST /api/settings/inference/models`, `POST /api/settings/inference/test`. Saving applies to existing sessions immediately.
- **Bundled MLX:** models download on demand to the Hugging Face cache; `/health` reports `inference: { enabled, model, loaded, loading, error, models }`.
- **Conversational routing:** when inference is enabled, the router receives grounded context — products, the active product's assets, the last list spoken, the previous intent and the last few turns — and may return `alternatives`. Besides the navigation/work intents it can return `clarify` (2–4 candidate options → a deterministic question), `repeat` (replays the previous reply) and `propose_decision` (approval / changes / comment; always resolved to a subject and sent through the spoken read-back and explicit yes — the model never records anything). The deterministic router is the prior: a model route is accepted from confidence 0.55 when the deterministic result is `unknown`, and must reach 0.8 to override a known deterministic intent. Replies are humanized with up to 3 deterministic follow-up suggestions from `libs/domain/src/suggestions.mjs`, of which the model may use at most one. JS and Python prompts are kept byte-identical (test-enforced).
- **Voice toolset:** Calvin defaults to the CodePlans voice endpoint (`/api/mcp/voice/mcp`); account URLs normalize to it (older `/api/mcp/mcp` URLs are upgraded). It uses `get_spec_outline` / `get_spec_section` for section reads, `diff_spec` for "what changed since I approved it", `defer_review_item` behind the same spoken confirmation gate, speakable `headline` fields where the server provides them, and passes `channel: "voice"` on decisions and approvals.
- **UI:** the Calvin shell (`libs/ui/public/calvin.css` + `app.js`) follows `docs/calvin-mockup-1.html`: a single state ring (idle / listening / thinking / tool call / speaking / confirm), a card that follows the conversation (queue, spec, section, diff, reply, confirm read-back), word-highlighted captions, a session rail with the tool-call trace, and an Up next panel fed by the orchestrator's own suggestions.
- **Routing eval:** `pnpm eval:routing` runs the 39 golden utterances (`tools/eval-routing-cases.json`) through the real pipeline — deterministic router → model route with the deterministic guess in context → shared `chooseInferredRoute` policy (0.55 / 0.8 / 0.9 bands, generic-intent guard, `read_item` index guard) — and reports intent/args accuracy, per-category breakdown, latency (avg / median / p95 / first cold call) and misses (`-- --min 0.8 --verbose --json`).

## Voice and language settings

- **Voices:** curated Kokoro v1.0 English voices grouped by accent/gender — American English: Heart (default), Bella (female), Michael, Adam (male); British English: Emma (female), George, Lewis (male). Voice ids: `af_heart`, `af_bella`, `am_michael`, `am_adam`, `bf_emma`, `bm_george`, `bm_lewis`.
- **Speed:** 0.8–1.25 (default 1.0). **Language:** English only for now (`en`); multilingual STT/TTS is deferred. Unknown voice ids fall back to `af_heart` with a warning.
- **Settings → Voice & language** (and wizard step 3): voice picker grouped by accent, speed slider, English-only language selector with a note, **Preview voice** (synthesizes a sample through the speech service and plays it; shows a clear message when the speech service is unavailable), **Save**.
- **Config:** `voice: { voice, speed, language }` in the settings file; env fallbacks `KOKORO_VOICE`, `KOKORO_SPEED`, `VOICE_LANGUAGE` (desktop passes them to the speech sidecar). `GET /api/config` includes `voice` for the context bar.
- **API:** `GET /api/settings/voice/options`, `PUT /api/settings/voice` (validates, saves, and calls the speech service `POST /voice/config` so new/reconnected voice sessions use the new voice immediately), `POST /api/settings/voice/preview` (proxies to `POST /tts/preview`, returns `audio/wav`).
- **Speech service:** `GET /health` includes `voice: { voice, speed, language }` and `voices`; `KokoroTTSService` uses the configured voice, British English (`EN_GB`) for `b*` voices, and the configured speed.
