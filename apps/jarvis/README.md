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
