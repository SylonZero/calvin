#!/usr/bin/env node
/**
 * Calvin MVP test harness — HTTP server entry.
 *
 * Serves the shared UI (libs/ui/public + this app's index.html) and the shared
 * orchestrator API on PORT (default 4177) in demo mode: demo keys file and the
 * demo-user picker. Used for testing and the 29-beat demo script.
 *
 * Config (env):
 *   PORT                  default 4177
 *   CODEPLANS_MCP_URL     default http://localhost:4123/api/mcp/voice/mcp (voice toolset)
 *   CODEPLANS_KEYS_FILE   default ../../codeplans-local/local-api-keys.json
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppServer } from '../../../libs/infrastructure/server/http-server.mjs'
import { Orchestrator } from '../../../libs/domain/src/orchestrator.mjs'
import { createForeman } from '../../../libs/domain/src/foreman.mjs'
import { lensLabel } from '../../../libs/domain/src/skills/my-work.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(APP_ROOT, '..', '..')
const PORT = Number(process.env.PORT || 4177)
const KEYS_FILE = process.env.CODEPLANS_KEYS_FILE || path.resolve(REPO_ROOT, 'codeplans-local', 'local-api-keys.json')

const app = createAppServer({
  appId: 'calvin-harness',
  appName: 'Calvin — MVP test harness',
  publicDirs: [path.join(APP_ROOT, 'public'), path.join(REPO_ROOT, 'libs', 'ui', 'public')],
  demoKeysFile: KEYS_FILE,
  ritualsDir: path.join(REPO_ROOT, 'rituals'),
  Orchestrator,
  createForeman,
  sectionLabel: lensLabel,
})

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.server.listen(PORT, () => {
    console.log(`Calvin (calvin-harness test harness) → http://localhost:${PORT}`)
    console.log(`CodePlans MCP: ${app.config.mcpUrl}`)
  })
}

export { app }
