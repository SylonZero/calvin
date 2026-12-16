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
