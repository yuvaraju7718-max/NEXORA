/**
 * Local Ollama-backed agent endpoint for NEXORA.
 *
 *   npm run agent:ollama
 *
 * Exposes the same SSE protocol as the local tool agent, but streams real
 * tokens from a local Ollama model and lets the model call workspace tools.
 *
 * Approvals travel over `POST /api/approve`:
 *   { runId, approvalId, decision: 'approve' | 'deny' }
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listOllamaModels, runOllamaAgent } from './agent-core.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PORT ?? 8788)
const ORIGIN = process.env.ALLOW_ORIGIN ?? '*'
const DEFAULT_OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434'
const WORKDIR = process.env.NEXORA_WORKDIR ? path.resolve(process.env.NEXORA_WORKDIR) : ROOT
const APPROVAL_TIMEOUT_MS = 5 * 60_000

const cors = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
}

const pendingApprovals = new Map()

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > 1_000_000) reject(new Error('Request body too large'))
    })
    request.on('end', () => resolve(body))
    request.on('error', reject)
  })
}

function json(response, status, payload) {
  response.writeHead(status, { ...cors, 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
}

const server = createServer(async (request, response) => {
  if (request.method === 'OPTIONS') {
    response.writeHead(204, cors).end()
    return
  }

  const url = new URL(request.url ?? '/', `http://localhost:${PORT}`)

  if (request.method === 'GET' && url.pathname === '/api/models') {
    try {
      const ollamaUrl = url.searchParams.get('ollamaUrl') || DEFAULT_OLLAMA_URL
      const models = await listOllamaModels(ollamaUrl)
      json(response, 200, { models })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to list models'
      json(response, 503, { error: message, models: [] })
    }
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/approve') {
    try {
      const parsed = JSON.parse((await readBody(request)) || '{}')
      const runId = typeof parsed.runId === 'string' ? parsed.runId : ''
      const approvalId = typeof parsed.approvalId === 'string' ? parsed.approvalId : ''
      const entry = pendingApprovals.get(`${runId}:${approvalId}`)
      if (!entry) {
        json(response, 404, { error: 'No pending approval for that run' })
        return
      }
      const approved = parsed.decision === 'approve'
      entry.finish(approved)
      json(response, 200, { ok: true, approved })
    } catch {
      json(response, 400, { error: 'Invalid JSON body' })
    }
    return
  }

  if (request.method !== 'POST' || url.pathname !== '/api/agent') {
    response.writeHead(404, { ...cors, 'Content-Type': 'text/plain' }).end('Not found')
    return
  }

  let prompt = ''
  let model = ''
  let ollamaUrl = DEFAULT_OLLAMA_URL
  let autonomy = 'ask'
  let runId = ''
  let messages
  try {
    const raw = await readBody(request)
    const parsed = JSON.parse(raw || '{}')
    prompt = typeof parsed.prompt === 'string' ? parsed.prompt : ''
    model = typeof parsed.model === 'string' ? parsed.model : ''
    ollamaUrl = typeof parsed.ollamaUrl === 'string' && parsed.ollamaUrl ? parsed.ollamaUrl : ollamaUrl
    autonomy = typeof parsed.autonomy === 'string' ? parsed.autonomy : 'ask'
    runId = typeof parsed.runId === 'string' ? parsed.runId : ''
    messages = Array.isArray(parsed.messages)
      ? parsed.messages
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ role: m.role, content: String(m.content) }))
          .slice(-16)
      : undefined
  } catch {
    json(response, 400, { error: 'Invalid JSON body' })
    return
  }

  if (!prompt.trim()) {
    json(response, 400, { error: 'prompt is required' })
    return
  }

  if (!runId) runId = randomUUID()

  const controller = new AbortController()
  const closeStream = () => { if (!response.writableEnded) controller.abort() }
  response.on('close', closeStream)
  request.on('aborted', closeStream)

  const send = (event) => {
    if (controller.signal.aborted) return
    response.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  const requestApproval = (approval) =>
    new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve(false)
        return
      }
      const key = `${runId}:${approval.id}`
      let settled = false
      const finish = (approved) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', onAbort)
        pendingApprovals.delete(key)
        resolve(approved)
      }
      const timer = setTimeout(() => finish(false), APPROVAL_TIMEOUT_MS)
      const onAbort = () => finish(false)
      controller.signal.addEventListener('abort', onAbort, { once: true })
      pendingApprovals.set(key, { finish })
      send({ type: 'approval', request: approval })
    })

  response.writeHead(200, {
    ...cors,
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })

  try {
    await runOllamaAgent({ prompt, model, ollamaUrl, autonomy, workdir: WORKDIR, messages }, send, controller.signal, {
      requestApproval,
    })
  } catch (error) {
    if (!controller.signal.aborted) {
      const message =
        error instanceof Error
          ? error.message
          : 'Ollama request failed. Is `ollama serve` running and the model pulled?'
      send({ type: 'status', status: 'idle' })
      send({ type: 'error', message })
    }
  } finally {
    response.removeListener('close', closeStream)
    if (!response.writableEnded) response.end()
  }
})

server.listen(PORT, () => {
  console.log(`NEXORA Ollama agent → http://localhost:${PORT}/api/agent`)
  console.log(`Ollama base URL: ${DEFAULT_OLLAMA_URL}`)
  console.log(`Workspace: ${WORKDIR}`)
  console.log(`Approvals:  POST http://localhost:${PORT}/api/approve`)
})
