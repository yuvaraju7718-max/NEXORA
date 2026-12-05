import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html')
const DEV_URL = process.env.NEXORA_DEV_URL || 'http://localhost:5173'

let mainWindow = null
let agentCorePromise = null
let toolCorePromise = null
const activeRuns = new Map()
const pendingApprovals = new Map() // key: `${runID}:${approvalId}` -> { finish }

function getAgentCore() {
  if (!agentCorePromise) {
    const corePath = path.join(ROOT, 'server', 'agent-core.mjs')
    agentCorePromise = import(pathToFileURL(corePath).href)
  }
  return agentCorePromise
}

function getToolCore() {
  if (!toolCorePromise) {
    const corePath = path.join(ROOT, 'server', 'tool-agent-core.mjs')
    toolCorePromise = import(pathToFileURL(corePath).href)
  }
  return toolCorePromise
}

function isSafeExternal(url) {
  return /^https?:\/\//i.test(url)
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1020,
    minHeight: 680,
    title: 'NEXORA — AI Agent OS',
    backgroundColor: '#06182B',
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  const target = process.env.NEXORA_DEV_URL ? DEV_URL : existsSync(DIST_INDEX) ? DIST_INDEX : DEV_URL
  if (target === DIST_INDEX) {
    void mainWindow.loadFile(DIST_INDEX)
  } else {
    void mainWindow.loadURL(target).catch(() => {
      // The dev runner may not have started Vite yet; retry briefly.
      let attempts = 0
      const timer = setInterval(() => {
        attempts += 1
        if (!mainWindow || mainWindow.isDestroyed()) {
          clearInterval(timer)
          return
        }
        void mainWindow.loadURL(target).catch(() => {})
        if (attempts >= 20 || mainWindow.webContents.getURL().startsWith('http')) {
          clearInterval(timer)
        }
      }, 500)
    })
  }

  if (process.env.NEXORA_DEBUG === '1') {
    const probe = (label) => {
      void mainWindow?.webContents
        .executeJavaScript(
          `(async () => ({
            title: document.title,
            bridge: !!window.nexora?.isDesktop,
            mounted: !!document.getElementById('root')?.children.length,
            h1: document.querySelector('h1')?.innerText,
            ipc: window.nexora ? await window.nexora.getInfo() : null,
          }))()`,
        )
        .then((info) => console.log(`[NEXORA desktop:${label}]`, JSON.stringify(info)))
        .catch((error) => console.error('[NEXORA desktop] probe failed', error))
    }
    mainWindow.webContents.on('did-finish-load', () => {
      probe('load')
      setTimeout(() => probe('settled'), 1500)
    })
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isSafeExternal(url) && url !== DEV_URL) {
      event.preventDefault()
      void shell.openExternal(url)
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function bootstrap() {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  ipcMain.handle('nexora:info', () => ({
    name: 'NEXORA',
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  }))

  ipcMain.handle('nexora:open-external', (_event, url) => {
    if (typeof url !== 'string' || !isSafeExternal(url)) return false
    void shell.openExternal(url)
    return true
  })

  ipcMain.handle('nexora:ollama-models', async (_event, ollamaUrl) => {
    try {
      const { listOllamaModels } = await getAgentCore()
      const models = await listOllamaModels(typeof ollamaUrl === 'string' ? ollamaUrl : undefined)
      return { models }
    } catch (error) {
      return { models: [], error: error instanceof Error ? error.message : 'Failed to list models' }
    }
  })

  ipcMain.handle('nexora:run-start', async (event, payload) => {
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt : ''
    const mode = typeof payload?.mode === 'string' ? payload.mode : 'ollama'
    const model = typeof payload?.model === 'string' ? payload.model : ''
    const ollamaUrl = typeof payload?.ollamaUrl === 'string' ? payload.ollamaUrl : ''
    const autonomy = typeof payload?.autonomy === 'string' ? payload.autonomy : 'ask'
    const messages = Array.isArray(payload?.messages)
      ? payload.messages
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ role: m.role, content: m.content }))
          .slice(-16)
      : undefined
    if (!prompt.trim()) return { error: 'prompt is required' }

    const runID = crypto.randomUUID()
    const controller = new AbortController()
    activeRuns.set(runID, controller)

    const send = (agentEvent) => {
      if (controller.signal.aborted) return
      if (event.sender.isDestroyed()) return
      event.sender.send('nexora:run-event', { runID, event: agentEvent })
    }

    const requestApproval = (approval) =>
      new Promise((resolve) => {
        if (controller.signal.aborted) {
          resolve(false)
          return
        }
        const key = `${runID}:${approval.id}`
        let settled = false
        const finish = (approved) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', onAbort)
          pendingApprovals.delete(key)
          resolve(approved)
        }
        const timer = setTimeout(() => finish(false), 5 * 60_000)
        const onAbort = () => finish(false)
        controller.signal.addEventListener('abort', onAbort, { once: true })
        pendingApprovals.set(key, { finish })
        send({ type: 'approval', request: approval })
      })

    void (async () => {
      try {
        if (mode === 'local') {
          const { runLocalToolAgent } = await getToolCore()
          await runLocalToolAgent({ prompt, workdir: ROOT, autonomy }, send, controller.signal, {
            requestApproval,
          })
        } else {
          const { runOllamaAgent } = await getAgentCore()
          await runOllamaAgent({ prompt, model, ollamaUrl, autonomy, messages }, send, controller.signal, {
            requestApproval,
          })
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const message =
            error instanceof Error
              ? error.message
              : mode === 'local'
                ? 'Local agent failed.'
                : 'Ollama request failed. Is `ollama serve` running and the model pulled?'
          send({ type: 'status', status: 'idle' })
          send({ type: 'error', message })
        }
      } finally {
        for (const [key, entry] of pendingApprovals.entries()) {
          if (key.startsWith(`${runID}:`)) {
            entry.finish(false)
            pendingApprovals.delete(key)
          }
        }
        activeRuns.delete(runID)
      }
    })()

    return { runID }
  })

  ipcMain.handle('nexora:run-approve', (_event, payload) => {
    const runID = typeof payload?.runID === 'string' ? payload.runID : ''
    const approvalId = typeof payload?.approvalId === 'string' ? payload.approvalId : ''
    const decision = payload?.decision === 'approve' ? 'approve' : 'deny'
    const entry = pendingApprovals.get(`${runID}:${approvalId}`)
    if (!entry) return { ok: false, error: 'No pending approval' }
    entry.finish(decision === 'approve')
    return { ok: true }
  })

  ipcMain.handle('nexora:run-cancel', (_event, runID) => {
    const controller = activeRuns.get(runID)
    if (controller) {
      controller.abort()
      activeRuns.delete(runID)
    }
    for (const [key, entry] of pendingApprovals.entries()) {
      if (key.startsWith(`${runID}:`)) {
        entry.finish(false)
        pendingApprovals.delete(key)
      }
    }
    return true
  })

  Menu.setApplicationMenu(null)

  app.whenReady().then(createWindow)

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

void bootstrap()
