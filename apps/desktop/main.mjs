/**
 * Calvin — Electron desktop shell.
 *
 * The main process owns the lifecycle of the two sidecars the assistant needs
 * (the Node orchestrator on nodePort and the Python speech service on
 * voicePort), waits for them to be healthy, then opens a BrowserWindow on the
 * existing UI at http://127.0.0.1:<nodePort>. See the desktop architecture
 * spec in CodePlans for the full design.
 *
 * Flags:
 *   --smoke-test   start sidecars, load the window, report SMOKE OK / SMOKE FAIL
 *                  and exit 0 / 1 (used for automated verification).
 */

import { app, BrowserWindow, Menu, Notification, dialog, safeStorage, session, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSidecarSpecs, configFile, ensureConfigFile, harnessInferenceModel, loadConfig, logsDir, migrateLegacyConfig, writeConfig } from './lib/config.mjs'
import { SecretStore, migratePlaintextSecrets } from './lib/secrets.mjs'
import { createSecretsServer } from './lib/secrets-server.mjs'
import { SidecarManager, waitForHttp } from './lib/sidecars.mjs'
import { createForemanNotifier } from './lib/foreman-notifier.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = __dirname
const IS_PACKAGED = app.isPackaged
const SMOKE = process.argv.includes('--smoke-test')

const log = (...args) => console.log('[desktop]', ...args)

let win = null
let manager = null
let quitting = false
let runtime = null
let foremanNotifier = null

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  app.whenReady().then(bootstrap).catch((err) => failAndQuit(`Startup failed: ${err?.message || err}`))
}

async function bootstrap() {
  const dir = process.env.DESKTOP_CONFIG_DIR || app.getPath('userData')
  // One-time import of the pre-Calvin config.json (the original is kept).
  if (!process.env.DESKTOP_CONFIG_DIR && migrateLegacyConfig(dir, { appDataDir: app.getPath('appData') })) {
    log('imported config.json from the previous app folder')
  }
  ensureConfigFile(dir)
  let config = loadConfig(dir)
  // Secrets live in the OS keychain (Electron safeStorage), never in config.json
  // or the database: migrate any plaintext keys once, then read them back.
  const secrets = new SecretStore({
    dir: path.join(dir, 'secrets'),
    encrypt: (s) => safeStorage.encryptString(s),
    decrypt: (b) => safeStorage.decryptString(b),
    isAvailable: () => safeStorage.isEncryptionAvailable(),
  })
  const migrated = migratePlaintextSecrets(config, secrets)
  if (migrated.moved.length) {
    config = migrated.config
    writeConfig(dir, config)
    log('moved API keys into the OS keychain:', migrated.moved.join(', '))
  }
  const secretValues = {
    codeplansApiKey: secrets.get('codeplans.apiKey') || '',
    inferenceApiKey: secrets.get('inference.apiKey') || '',
    anthropicApiKey: secrets.get('inference.apiKey') || '',
  }
  // Loopback endpoint so the orchestrator can move keys into the keychain at
  // save time (Electron safeStorage is only available in this main process).
  const secretsServer = createSecretsServer({ store: secrets })
  const secretsUrl = await secretsServer.start()
  secretsServer.stopOnQuit = () => secretsServer.stop()
  // Start with local inference on without editing config.json:
  //   electron . --inference   (or CODEPLANS_DESKTOP_INFERENCE=1)
  const inferenceFlag =
    process.argv.includes('--inference') ||
    ['1', 'true', 'yes', 'on'].includes((process.env.CODEPLANS_DESKTOP_INFERENCE || '').trim().toLowerCase())
  if (inferenceFlag) {
    config.inference = {
      ...config.inference,
      enabled: true,
      forced: true,
      model: process.env.INFERENCE_MODEL || config.inference.model,
    }
  }
  // Run the MVP test harness (calvin-harness: demo keys file + demo-user picker)
  // inside the desktop shell instead of the calvin product app:
  //   electron . --harness   (or CODEPLANS_DESKTOP_HARNESS=1, or "harness": true in config.json)
  const harnessFlag =
    process.argv.includes('--harness') ||
    ['1', 'true', 'yes', 'on'].includes((process.env.CODEPLANS_DESKTOP_HARNESS || '').trim().toLowerCase())
  if (harnessFlag) config.harness = true
  if (config.harness && IS_PACKAGED) {
    log('harness mode is dev-only — the packaged app always runs calvin')
    config.harness = false
  }
  if (config.harness && config.inference.enabled) {
    config.inference = { ...config.inference, model: harnessInferenceModel({ model: config.inference.model, env: process.env }) }
  }
  log('mode:', config.harness ? 'test harness (calvin-harness)' : 'calvin')
  log('local inference:', config.inference.enabled ? `ON (${config.inference.model})` : 'off')
  const logs = logsDir(dir)
  const specs = buildSidecarSpecs({
    appRoot: APP_ROOT,
    isPackaged: IS_PACKAGED,
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    config,
    configFile: configFile(dir),
    secrets: secretValues,
    dbPath: path.join(dir, 'calvin.db'),
    secretsUrl,
    secretsToken: secretsServer.token,
  })
  const baseUrl = specs.urls.orchestrator
  const origin = new URL(baseUrl).origin
  runtime = { dir, logs, config }

  manager = new SidecarManager({
    logsDir: logs,
    onUnexpectedExit: (name, reason) => {
      if (quitting) return
      const file = manager?.logFileOf(name) || path.join(logs, `${name}.log`)
      const message = `The ${name} sidecar stopped unexpectedly (${reason}).\n\nLog: ${file}\n\n${manager?.tailOf(name).slice(-1200) || ''}`
      log('unexpected sidecar exit', name, reason)
      if (!SMOKE) dialog.showErrorBox('Calvin', message)
    },
  })

  // --- Permissions: allow the microphone only for the local app origin ---
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requesting = details?.requestingUrl || webContents.getURL() || ''
    callback(permission === 'media' && requesting.startsWith(origin))
  })
  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return permission === 'media' && String(requestingOrigin || '').startsWith(origin)
  })

  // --- Orchestrator sidecar (required) ---
  log('starting orchestrator sidecar →', specs.orchestrator.args[0])
  manager.start('orchestrator', specs.orchestrator)
  const orchestratorHealthy = await waitForHttp(`${baseUrl}/api/config`, { timeoutMs: 20000, shouldAbort: () => !manager.isRunning('orchestrator') })
  if (!orchestratorHealthy) {
    failAndQuit(`The orchestrator sidecar did not become healthy at ${baseUrl}.\n\nLog: ${path.join(logs, 'orchestrator.log')}\n\n${manager.tailOf('orchestrator').slice(-1500)}`)
    return
  }
  log('orchestrator healthy at', baseUrl)

  // --- Speech service sidecar (optional: text-only mode if unavailable) ---
  let voiceHealthy = false
  if (specs.voice) {
    log('starting speech service sidecar →', specs.voice.command)
    manager.start('voice', specs.voice)
    voiceHealthy = await waitForHttp(specs.urls.voiceHealth, { timeoutMs: 45000, shouldAbort: () => !manager.isRunning('voice') })
    if (voiceHealthy) log('speech service healthy at', specs.urls.voiceHealth)
    else log('speech service not healthy — continuing in text-only mode:', manager.tailOf('voice').slice(-400))
  } else {
    log('speech service disabled or not installed — text-only mode')
  }

  createWindow({ baseUrl, origin, voiceHealthy, inferenceEnabled: config.inference.enabled, harness: config.harness })
  buildMenu()
  startForemanNotifier(baseUrl)
}

/**
 * Best-effort OS notification for proactive foreman offers: poll the
 * orchestrator and notify only while the window is unfocused. Clicking the
 * notification focuses Calvin, where the card and voice prompt wait.
 */
function startForemanNotifier(baseUrl) {
  if (SMOKE) return
  foremanNotifier = createForemanNotifier({
    fetchPending: `${baseUrl}/api/foreman/pending`,
    isFocused: () => !win || win.isDestroyed() || win.isFocused(),
    showNotification: ({ title, body }) => {
      try {
        const notification = new Notification({ title, body })
        notification.on('click', () => {
          if (!win || win.isDestroyed()) return
          if (win.isMinimized()) win.restore()
          win.show()
          win.focus()
        })
        notification.show()
      } catch {
        /* notifications may be unavailable on this platform */
      }
    },
  })
  foremanNotifier.start()
}

function createWindow({ baseUrl, origin, voiceHealthy, inferenceEnabled = false, harness = false }) {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    title: harness ? 'Calvin — Test Harness' : 'Calvin',
    backgroundColor: '#0e1116',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(origin)) event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  win.webContents.on('did-finish-load', () => {
    log('window loaded', baseUrl)
    if (SMOKE) {
      log(`SMOKE OK url=${baseUrl} orchestrator=healthy voice=${voiceHealthy ? 'healthy' : 'unavailable'} inference=${inferenceEnabled ? 'on' : 'off'}`)
      setTimeout(() => app.quit(), 300)
    }
  })
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    log('window failed to load', code, description, url)
    if (SMOKE) {
      log(`SMOKE FAIL window failed to load (${code} ${description})`)
      shutdown(1)
    }
  })
  win.on('closed', () => {
    win = null
  })
  win.loadURL(baseUrl)
}

function buildMenu() {
  const isMac = process.platform === 'darwin'
  const openConfig = () => shell.openPath(ensureConfigFile(runtime.dir))
  const openLogs = () => {
    fs.mkdirSync(runtime.logs, { recursive: true })
    shell.openPath(runtime.logs)
  }
  const appMenu = {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'Open config file', click: openConfig },
      { label: 'Open logs folder', click: openLogs },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ],
  }
  const fileMenu = {
    label: 'File',
    submenu: [
      { label: 'Open config file', click: openConfig },
      { label: 'Open logs folder', click: openLogs },
      { type: 'separator' },
      { role: 'quit' },
    ],
  }
  const template = [
    isMac ? appMenu : fileMenu,
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Voice',
      submenu: [
        {
          label: 'Start / Stop Voice',
          accelerator: 'CmdOrCtrl+Shift+V',
          click: () => win?.webContents.send('toggle-voice'),
        },
      ],
    },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function shutdown(code = 0) {
  try {
    foremanNotifier?.stop()
  } catch {
    /* ignore */
  }
  try {
    await manager?.stopAll()
  } catch {
    /* ignore */
  }
  app.exit(code)
}

function failAndQuit(message) {
  log('FAIL:', message)
  if (SMOKE) log('SMOKE FAIL', message.split('\n')[0])
  else dialog.showErrorBox('Calvin could not start', message)
  shutdown(1)
}

app.on('window-all-closed', () => {
  app.quit()
})

app.on('before-quit', (event) => {
  if (quitting) return
  quitting = true
  event.preventDefault()
  shutdown(0)
})
