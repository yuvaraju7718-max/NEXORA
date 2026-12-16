import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  editFileSafe,
  formatBytes,
  isDeniedCommand,
  listTree,
  makeDirSafe,
  readFileSafe,
  readPackageScripts,
  runCommand,
  searchContents,
  searchPaths,
  statPathSafe,
  writeFileSafe,
} from './workspace-tools.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const snapshot = (task) => JSON.parse(JSON.stringify(task))

const DEFAULT_OLLAMA_URL = 'http://localhost:11434'
const DEFAULT_MODEL = 'llama3.2'
const MAX_TOOL_ROUNDS = 8

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_WORKDIR = process.env.NEXORA_WORKDIR ? path.resolve(process.env.NEXORA_WORKDIR) : ROOT

/* ------------------------------------------------------------------ */
/*  Tool definitions (Ollama / OpenAI-compatible function tools)       */
/* ------------------------------------------------------------------ */

const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'list_tree',
      description: 'List files and folders inside the workspace. Use this to understand project structure.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path relative to workspace root. Defaults to "."' },
          depth: { type: 'integer', description: 'Max depth to traverse (0-4). Defaults to 2.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file from the workspace. Can read a specific line range.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root.' },
          start_line: { type: 'integer', description: '1-based start line (inclusive).' },
          end_line: { type: 'integer', description: '1-based end line (inclusive).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_paths',
      description: 'Search for files/folders by name or path substring.',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Name or path fragment to search for.' },
          path: { type: 'string', description: 'Directory to search within. Defaults to workspace root.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_contents',
      description: 'Search text file contents for a literal string. Returns matching file paths and lines.',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Literal text to search for (case-insensitive).' },
          path: { type: 'string', description: 'Directory to search within. Defaults to workspace root.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stat_path',
      description: 'Get type, size, and modified time for a workspace path.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'File or directory path relative to workspace root.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'package_scripts',
      description: 'List scripts defined in the workspace package.json.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a text file in the workspace. Requires approval in Ask mode; blocked in Safe mode.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root.' },
          content: { type: 'string', description: 'Full text content to write.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'append_file',
      description: 'Append text to the end of a file (creates it if missing). Requires approval in Ask mode; blocked in Safe mode.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root.' },
          content: { type: 'string', description: 'Text to append.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace exact text in a file. Requires approval in Ask mode; blocked in Safe mode.',
      parameters: {
        type: 'object',
        required: ['path', 'find', 'replace'],
        properties: {
          path: { type: 'string', description: 'File path relative to workspace root.' },
          find: { type: 'string', description: 'Exact text to find.' },
          replace: { type: 'string', description: 'Replacement text.' },
          all: { type: 'boolean', description: 'Replace all occurrences. Defaults to false.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'make_dir',
      description: 'Create a directory (and parents) in the workspace. Requires approval in Ask mode; blocked in Safe mode.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Directory path relative to workspace root.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the workspace. Requires approval in Ask mode; blocked in Safe mode. Destructive commands are always blocked.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
        },
      },
    },
  },
]

const READ_ONLY_TOOLS = new Set(['list_tree', 'read_file', 'search_paths', 'search_contents', 'stat_path', 'package_scripts'])

function toolTitle(name, args) {
  switch (name) {
    case 'list_tree': return `List ${args.path || '.'}`
    case 'read_file': return `Read ${args.path}`
    case 'search_paths': return `Search paths: ${args.query}`
    case 'search_contents': return `Search contents: ${args.query}`
    case 'stat_path': return `Inspect ${args.path}`
    case 'package_scripts': return 'Read package scripts'
    case 'write_file': return `Write ${args.path}`
    case 'append_file': return `Append to ${args.path}`
    case 'edit_file': return `Edit ${args.path}`
    case 'make_dir': return `Create directory ${args.path}`
    case 'run_command': return 'Run command'
    default: return `Tool: ${name}`
  }
}

function approvalRequest(name, args) {
  const base = { tool: name, title: toolTitle(name, args) }
  switch (name) {
    case 'write_file':
      return { ...base, detail: 'Creates or overwrites a workspace file.', preview: String(args.content ?? '').slice(0, 800) }
    case 'append_file':
      return { ...base, detail: 'Appends text to the end of a workspace file.', preview: String(args.content ?? '').slice(0, 800) }
    case 'edit_file':
      return { ...base, detail: 'Replaces exact text inside a workspace file.', preview: `- ${String(args.find ?? '').slice(0, 300)}\n+ ${String(args.replace ?? '').slice(0, 300)}` }
    case 'make_dir':
      return { ...base, detail: 'Creates a directory inside the workspace.' }
    case 'run_command':
      return { ...base, detail: 'Executes a shell command inside the workspace.', preview: String(args.command ?? '').slice(0, 800) }
    default:
      return base
  }
}

async function authorizeTool(name, args, context) {
  if (READ_ONLY_TOOLS.has(name)) return
  const { autonomy, requestApproval, signal, emitTaskActivity } = context

  if (autonomy === 'safe') {
    throw new Error('Blocked by Autonomy: Safe mode is read-only. Switch to Ask or Auto to run write or terminal tools.')
  }
  if (autonomy === 'auto') return
  if (typeof requestApproval !== 'function') return

  emitTaskActivity(`Waiting for approval: ${toolTitle(name, args)}`)
  const request = { id: randomUUID(), ...approvalRequest(name, args) }
  const approved = await requestApproval(request)
  if (signal?.aborted) return
  if (!approved) throw new Error('Approval denied. Nothing was changed.')
}

async function executeTool(name, args, workdir, signal) {
  switch (name) {
    case 'list_tree': {
      const depth = Math.max(0, Math.min(4, Number.isFinite(args.depth) ? args.depth : 2))
      const { rel, entries } = await listTree(workdir, args.path || '.', depth)
      return { rel, entries }
    }
    case 'read_file':
      return await readFileSafe(workdir, args.path, { startLine: args.start_line, endLine: args.end_line })
    case 'search_paths': {
      const hits = await searchPaths(workdir, String(args.query ?? ''), args.path || '.')
      return { hits }
    }
    case 'search_contents': {
      const hits = await searchContents(workdir, String(args.query ?? ''), args.path || '.')
      return { hits }
    }
    case 'stat_path':
      return await statPathSafe(workdir, args.path)
    case 'package_scripts':
      return await readPackageScripts(workdir)
    case 'write_file':
      return await writeFileSafe(workdir, args.path, String(args.content ?? ''))
    case 'append_file':
      return await writeFileSafe(workdir, args.path, String(args.content ?? ''), { append: true })
    case 'edit_file':
      return await editFileSafe(workdir, args.path, String(args.find ?? ''), String(args.replace ?? ''), { all: Boolean(args.all) })
    case 'make_dir':
      return await makeDirSafe(workdir, args.path)
    case 'run_command': {
      const command = String(args.command ?? '')
      if (isDeniedCommand(command)) throw new Error('Command blocked by safety policy.')
      return await runCommand(command, workdir, signal)
    }
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

function toolResultString(name, result) {
  if (name === 'read_file') {
    const r = result
    const label = r.range ? `lines ${r.range.from}-${r.range.to} of ${r.range.total}` : formatBytes(r.size)
    return `File ${r.rel} (${label}${r.truncated ? ', truncated' : ''})\n\n${r.text}`
  }
  if (name === 'list_tree') {
    return `Tree for ${result.rel}:\n${result.entries.map((e) => `- ${e}`).join('\n') || '(empty)'}`
  }
  if (name === 'search_paths' || name === 'search_contents') {
    const hits = result.hits || []
    if (!hits.length) return 'No matches.'
    if (typeof hits[0] === 'string') return hits.map((h) => `- ${h}`).join('\n')
    return hits.map((h) => `- ${h.path}:${h.line} ${h.text}`).join('\n')
  }
  if (name === 'run_command') {
    return `Exit code: ${result.code}\n${result.output || '(no output)'}`
  }
  return JSON.stringify(result)
}

/* ------------------------------------------------------------------ */
/*  Ollama streaming                                                   */
/* ------------------------------------------------------------------ */

async function chatOnce({ ollamaUrl, model, messages, tools, signal, onToken }) {
  const url = `${(ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '')}/api/chat`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: model || DEFAULT_MODEL, stream: true, messages, tools }),
    signal,
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`Ollama ${response.status} ${response.statusText}${detail ? ` — ${detail.slice(0, 200)}` : ''}`.trim())
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  const toolCalls = []
  let done = false

  const handle = (parsed) => {
    if (!parsed || typeof parsed !== 'object') return
    if (parsed.error) throw new Error(String(parsed.error))
    const msg = parsed.message
    if (msg && typeof msg === 'object') {
      if (typeof msg.content === 'string' && msg.content) {
        content += msg.content
        onToken?.(msg.content)
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const idx = Number.isFinite(tc?.index) ? tc.index : toolCalls.length
          if (!toolCalls[idx]) toolCalls[idx] = tc
          else {
            const prev = toolCalls[idx]
            const fn = tc.function || {}
            const pfn = prev.function || {}
            toolCalls[idx] = {
              ...prev,
              ...tc,
              function: {
                ...pfn,
                ...fn,
                arguments: typeof fn.arguments === 'string'
                  ? (pfn.arguments || '') + fn.arguments
                  : (fn.arguments ?? pfn.arguments),
              },
            }
          }
        }
      }
    }
    if (parsed.done) done = true
  }

  while (!done) {
    if (signal?.aborted) break
    const { value, done: streamDone } = await reader.read()
    if (streamDone) break
    buffer += decoder.decode(value, { stream: true })
    let nl = buffer.indexOf('\n')
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (line) {
        try { handle(JSON.parse(line)) } catch (e) { if (!(e instanceof SyntaxError)) throw e }
      }
      nl = buffer.indexOf('\n')
    }
  }

  const tail = buffer.trim()
  if (tail) {
    try { handle(JSON.parse(tail)) } catch { /* ignore */ }
  }

  return { content, toolCalls: toolCalls.filter(Boolean) }
}

/* ------------------------------------------------------------------ */
/*  Public API                                                         */
/* ------------------------------------------------------------------ */

function createInitialTask() {
  return {
    id: randomUUID(),
    title: 'Local Ollama run',
    status: 'pending',
    steps: [
      { id: 'step-0', title: 'Understand request', detail: 'Sending prompt to local model', status: 'pending' },
      { id: 'step-1', title: 'Run with tools', detail: 'Using workspace tools when needed', status: 'pending' },
      { id: 'step-2', title: 'Final response', detail: 'Completing the answer', status: 'pending' },
    ],
    activity: 'Preparing…',
    startedAt: Date.now(),
  }
}

function toolDetail(name, args) {
  switch (name) {
    case 'list_tree': return `Path: ${args.path || '.'}`
    case 'read_file': return args.path ? `File: ${args.path}${args.start_line ? ` (lines ${args.start_line}-${args.end_line ?? 'end'})` : ''}` : 'Read-only workspace tool'
    case 'search_paths': return `Query: ${args.query ?? ''}`
    case 'search_contents': return `Query: ${args.query ?? ''}${args.path ? ` in ${args.path}` : ''}`
    case 'stat_path': return `Path: ${args.path ?? ''}`
    case 'package_scripts': return 'Read package.json scripts'
    case 'write_file': return `File: ${args.path ?? ''} (${formatBytes(String(args.content ?? '').length)} payload)`
    case 'append_file': return `File: ${args.path ?? ''} (${formatBytes(String(args.content ?? '').length)} payload)`
    case 'edit_file': return `File: ${args.path ?? ''}${args.all ? ' (all occurrences)' : ''}`
    case 'make_dir': return `Path: ${args.path ?? ''}`
    case 'run_command': return `Command: ${String(args.command ?? '').slice(0, 120)}`
    default: return READ_ONLY_TOOLS.has(name) ? 'Read-only workspace tool' : 'Workspace tool (autonomy enforced)'
  }
}

function toolOutcome(name, result) {
  if (!result || typeof result !== 'object') return ''
  switch (name) {
    case 'list_tree':
      return `${Array.isArray(result.entries) ? result.entries.length : 0} entries`
    case 'read_file':
      return `${formatBytes(Number(result.size ?? 0))}${result.truncated ? ' · truncated' : ''}`
    case 'search_paths':
    case 'search_contents':
      return `${Array.isArray(result.hits) ? result.hits.length : 0} match(es)`
    case 'stat_path':
      return `${result.type} · ${formatBytes(Number(result.size ?? 0))}`
    case 'package_scripts':
      return `${Object.keys(result.scripts ?? {}).length} script(s)`
    case 'write_file':
      return `${formatBytes(Number(result.bytes ?? 0))} written${result.created ? ' · new file' : ''}`
    case 'append_file':
      return `${formatBytes(Number(result.bytes ?? 0))} appended`
    case 'edit_file':
      return `${Number(result.replacements ?? 0)} replacement(s)`
    case 'make_dir':
      return result.created ? 'created' : 'already existed'
    case 'run_command':
      return `exit ${result.code}`
    default:
      return ''
  }
}

function ensureToolStep(task, name, args) {
  const genericIdx = task.steps.findIndex((s) => s.id === 'step-1' && s.title === 'Run with tools')
  const step = {
    id: `tool-${task.steps.length}-${randomUUID().slice(0, 8)}`,
    title: toolTitle(name, args),
    detail: toolDetail(name, args),
    status: 'running',
  }
  if (genericIdx !== -1) {
    task.steps[genericIdx] = step
  } else {
    const finalIdx = task.steps.findIndex((s) => s.id === 'step-2')
    if (finalIdx === -1) task.steps.push(step)
    else task.steps.splice(finalIdx, 0, step)
  }
  return step
}

const MAX_HISTORY_MESSAGES = 16
const MAX_HISTORY_CHARS = 12_000

function normalizeHistory(messages, prompt) {
  const system = {
    role: 'system',
    content:
      'You are NEXORA, a local AI agent running inside a workspace. ' +
      'Use the provided tools to inspect and modify files when the user asks for real workspace actions. ' +
      'Read-only tools are safe. Write/edit/mkdir/command tools may require approval or be blocked depending on autonomy; respect errors and report them clearly. ' +
      'Be concise and practical. When you use tools, summarize what you found or changed.',
  }

  const raw = Array.isArray(messages)
    ? messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: String(m.content).trim() }))
        .filter((m) => m.content)
    : []

  const base = raw.length ? raw.slice(-MAX_HISTORY_MESSAGES) : [{ role: 'user', content: String(prompt ?? '') }]
  const last = base[base.length - 1]
  if (!last || last.role !== 'user' || last.content !== String(prompt ?? '').trim()) {
    // Ensure the current prompt is present.
    if (String(prompt ?? '').trim()) base.push({ role: 'user', content: String(prompt ?? '').trim() })
  }

  // Cap total chars (keep newest).
  let total = 0
  const kept = []
  for (let i = base.length - 1; i >= 0; i -= 1) {
    const m = base[i]
    if (total + m.content.length > MAX_HISTORY_CHARS && kept.length > 0) break
    kept.unshift(m)
    total += m.content.length
  }

  return [system, ...kept.slice(-MAX_HISTORY_MESSAGES)]
}

export async function runOllamaAgent({ prompt, model, ollamaUrl, autonomy = 'ask', workdir, messages: history }, emit, signal, options = {}) {
  const task = createInitialTask()
  const root = workdir ? path.resolve(workdir) : DEFAULT_WORKDIR
  const safeEmit = (event) => { if (!signal?.aborted) emit(event) }
  const emitTask = () => safeEmit({ type: 'task', task: snapshot(task) })
  const emitTaskActivity = (activity) => { task.activity = activity; emitTask() }

  safeEmit({ type: 'status', status: 'thinking' })
  emitTask()
  await sleep(150)
  if (signal?.aborted) return

  task.status = 'running'
  task.steps[0].status = 'running'
  task.activity = 'Contacting local Ollama'
  safeEmit({ type: 'status', status: 'executing' })
  emitTask()

  const messages = normalizeHistory(history, prompt)

  let sawAnyToken = false
  let tools = TOOL_DEFS
  let toolsUnsupported = false

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      if (signal?.aborted) return

      let result
      try {
        result = await chatOnce({
          ollamaUrl,
          model,
          messages,
          tools,
          signal,
          onToken: (delta) => {
            if (signal?.aborted) return
            sawAnyToken = true
            safeEmit({ type: 'token', delta })
          },
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const toolErr = /tool|function|unsupported|not support|unknown field/i.test(msg)
        if (!toolsUnsupported && round === 0 && toolErr) {
          toolsUnsupported = true
          tools = undefined
          task.steps[1].detail = 'Model does not support tools; continuing as chat'
          emitTask()
          result = await chatOnce({
            ollamaUrl,
            model,
            messages,
            tools: undefined,
            signal,
            onToken: (delta) => {
              if (signal?.aborted) return
              sawAnyToken = true
              safeEmit({ type: 'token', delta })
            },
          })
        } else {
          throw err
        }
      }

      const { content, toolCalls } = result
      if (signal?.aborted) return

      const assistantMsg = { role: 'assistant', content: content || '' }
      if (toolCalls.length) assistantMsg.tool_calls = toolCalls
      messages.push(assistantMsg)

      if (!toolCalls.length) {
        if (!content && !sawAnyToken) {
          safeEmit({ type: 'token', delta: 'Ollama returned an empty response. Make sure the model is pulled and ready.' })
        }
        break
      }

      task.steps[0].status = 'completed'

      for (const tc of toolCalls) {
        if (signal?.aborted) return
        const name = tc?.function?.name
        let args = tc?.function?.arguments
        if (args && typeof args === 'string') {
          try { args = JSON.parse(args) } catch { args = { _raw: args } }
        }
        if (!args || typeof args !== 'object') args = {}

        const step = ensureToolStep(task, name, args)
        task.activity = `Running ${toolTitle(name, args)}`
        emitTask()

        let result
        try {
          await authorizeTool(name, args, { autonomy, requestApproval: options.requestApproval, signal, emitTaskActivity })
          if (signal?.aborted) return
          task.activity = `Running ${toolTitle(name, args)}`
          step.status = 'running'
          emitTask()
          result = await executeTool(name, args, root, signal)
          const outcome = toolOutcome(name, result)
          const commandFailed = name === 'run_command' && Number(result?.code ?? 0) !== 0
          step.status = commandFailed ? 'error' : 'completed'
          const detail = outcome ? `${toolDetail(name, args)} · ${outcome}` : toolDetail(name, args)
          step.detail = commandFailed ? `${detail} · failed` : detail
        } catch (err) {
          if (signal?.aborted) return
          step.status = 'error'
          step.detail = err instanceof Error ? err.message : 'Tool failed'
          result = { error: err instanceof Error ? err.message : String(err) }
        }
        emitTask()

        messages.push({ role: 'tool', content: toolResultString(name, result) })
      }

      if (signal?.aborted) return
      task.activity = 'Reviewing tool results'
      emitTask()

      if (round === MAX_TOOL_ROUNDS - 1) {
        safeEmit({ type: 'token', delta: '\n\n[Stopped after reaching the tool-call limit.]' })
      }
    }

    if (signal?.aborted) return
    for (const step of task.steps) if (step.status === 'pending' || step.status === 'running') step.status = 'completed'
    task.status = 'completed'
    task.activity = 'Task complete'
    task.finishedAt = Date.now()
    emitTask()
    safeEmit({ type: 'status', status: 'completed' })
    await sleep(120)
    if (signal?.aborted) return
    safeEmit({ type: 'status', status: 'idle' })
    safeEmit({ type: 'done' })
  } catch (error) {
    if (signal?.aborted) return
    for (const step of task.steps) if (step.status === 'running') step.status = 'error'
    task.status = 'error'
    task.error = error instanceof Error ? error.message : 'Ollama request failed'
    task.activity = 'Task failed'
    task.finishedAt = Date.now()
    emitTask()
    safeEmit({ type: 'status', status: 'idle' })
    safeEmit({ type: 'error', message: task.error })
  }
}

export async function listOllamaModels(ollamaUrl = DEFAULT_OLLAMA_URL) {
  const url = `${ollamaUrl.replace(/\/+$/, '')}/api/tags`
  const response = await fetch(url, { headers: { Accept: 'application/json' } })
  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status} ${response.statusText}`.trim())
  }
  const data = await response.json()
  return Array.isArray(data.models) ? data.models.map((m) => m.name).filter(Boolean) : []
}
