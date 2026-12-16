# Jarvis (`apps/jarvis`)

The main product app: a voice-activated CodePlans assistant an end user connects to **their own** CodePlans account.

- `src/server.mjs` — entry point: runs the shared HTTP server (`libs/infrastructure/server/http-server.mjs`) in product mode (no demo keys, no demo-user picker) and serves `public/index.html` plus the shared UI from `libs/ui/public`.
- `public/index.html` — product shell: Settings button, Start session / Reset, shared transcript, context bar and voice controls.
- Packaged by the Electron desktop shell in `apps/desktop` (only `jarvis` is packaged; `jarvis-mvp` stays a browser/dev harness).

Run from the repo root:

```bash
npm run dev:jarvis     # orchestrator :4177 + speech service :4180
npm run desktop        # Electron window around jarvis
```

Account settings, the first-run setup wizard, pluggable local inference providers and voice/language settings are layered on by the follow-up iteration-5 plans (specs `ef4cdb08`, `f7a2ecca`, `558a6fae` in CodePlans).

## Account settings and first-run setup wizard

Jarvis uses real configuration only — no demo keys or demo users.

- **First run:** when no account is configured, `/api/config` returns `needsSetup: true` and the UI opens the setup wizard: *Welcome & account* (CodePlans URL + API key + optional display name/email, with **Test connection**) → *Inference* → *Voice & language* → *Done*. Optional steps can be skipped; closing mid-way leaves the app unconfigured and the wizard reappears next launch.
- **Settings** (topbar button) reopens the same sections and **Run setup wizard**.
- **Storage:** the account lives in `account: { url, mcpUrl, apiKey, name, email }` in the settings file (desktop: `config.json` in userData, mode 0600; dev: `JARVIS_SETTINGS_FILE`, in-memory when unset). `CODEPLANS_API_KEY` / `CODEPLANS_MCP_URL` remain env fallbacks; stored values win so saving takes effect without a restart.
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
- **Config:** `inference: { enabled, provider: 'bundled-mlx' | 'openai-compatible', preset, model, baseUrl, apiKey, timeoutMs }` in the settings file; env fallbacks `INFERENCE_PROVIDER`, `INFERENCE_PRESET`, `INFERENCE_MODEL`, `INFERENCE_BASE_URL`, `INFERENCE_TIMEOUT_MS`, `INFERENCE_ENABLED`. Desktop `--inference` forces inference on for the session (`JARVIS_INFERENCE_OVERRIDE=1`).
- **API:** `PUT /api/settings/inference`, `POST /api/settings/inference/probe`, `POST /api/settings/inference/models`, `POST /api/settings/inference/test`. Saving applies to existing sessions immediately.
- **Bundled MLX:** models download on demand to the Hugging Face cache; `/health` reports `inference: { enabled, model, loaded, loading, error, models }`.
