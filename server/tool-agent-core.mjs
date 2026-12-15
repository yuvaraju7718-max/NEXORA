import { randomUUID } from 'node:crypto'
import {
  LIMITS,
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

const READ_ONLY = new Set(['tree', 'read', 'search', 'grep', 'stat', 'scripts', 'help', 'pwd'])

/* ------------------------------------------------------------------ */
/*  Natural-language parsing                                           */
/* ------------------------------------------------------------------ */

function takePath(input) {
  const value = String(input ?? '').trim()
  if (!value) return { path: '', rest: '' }

  const quote = value[0]
  if (quote === '"' || quote === "'" || quote === '`') {
    const end = value.indexOf(quote, 1)
    if (end !== -1) return { path: value.slice(1, end), rest: value.slice(end + 1).trim() }
  }

  const match = value.match(/^(\S+)([\s\S]*)$/)
  return { path: (match?.[1] ?? '').replace(/:$/, ''), rest: (match?.[2] ?? '').trim() }
}

function stripQuotes(value) {
  const text = String(value ?? '').trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' || first === "'" || first === '`') && first === last) {
      return text.slice(1, -1)
    }
  }
  return text
}

function extractFence(input) {
  const match = String(input ?? '').match(/```[^\n]*\r?\n([\s\S]*?)\r?\n?```/)
  return match ? match[1] : null
}

function cleanContent(rest) {
  const fence = extractFence(rest)
  if (fence !== null) return fence
  return rest
    .replace(/^(?::|=|->|with\s+content\s*:|content\s*:|with)\s*/i, '')
    .trim()
}

function parseLineRange(rest) {
  const range = rest.match(/(?:lines?\s*)?(\d+)\s*(?:-|–|—|\bto\b|\.\.)\s*(\d+)/i)
  if (range) return { startLine: Number(range[1]), endLine: Number(range[2]) }
  const single = rest.match(/^lines?\s+(\d+)$/i)
  if (single) return { startLine: Number(single[1]) }
  return {}
}

const RESERVED_TARGETS = /^(?:the\s+)?(?:files|workspace|folder|directory|tree|project|root)$/i

export function parseIntent(prompt) {
  const p = String(prompt ?? '').trim()
  const lower = p.toLowerCase()

  if (/^(?:help|commands|what can you do|capabilities)\b/.test(lower)) {
    return { kind: 'help' }
  }

  if (/^(?:package\s+scripts|npm\s+scripts|list\s+scripts|show\s+scripts|scripts)\b/.test(lower)) {
    return { kind: 'scripts' }
  }

  if (/^(?:pwd|cwd|where am i|workspace path|current workspace)\b/i.test(p)) {
    return { kind: 'pwd' }
  }

  const scriptMatch = p.match(/^(?:run\s+script|script|package\s+script)\s+["'`]?([^\s"'`]+)["'`]?\s*$/i)
  if (scriptMatch) return { kind: 'script', script: scriptMatch[1] }

  const replaceMatch = p.match(
    /^(?:replace|edit)\s+(["'`])([\s\S]*?)\1\s+(?:with|by|->|=>)\s+(["'`])([\s\S]*?)\3\s+in\s+(.+)$/i,
  )
  if (replaceMatch) {
    const { path: target } = takePath(replaceMatch[5])
    if (target) {
      return {
        kind: 'edit',
        target,
        find: replaceMatch[2],
        replace: replaceMatch[4],
        all: /\ball\b/i.test(replaceMatch[5]),
      }
    }
  }

  if (/^(?:edit|patch)\s+/i.test(p) && /<<<[\s\S]*===/.test(p)) {
    const firstLine = p.split(/\r?\n/)[0]
    const target = takePath(firstLine.replace(/^(?:edit|patch)\s+/i, '')).path
    const block = p.match(/<<<\s*\r?\n?([\s\S]*?)\r?\n?===\s*\r?\n?([\s\S]*?)\r?\n?>>>/)
    if (target && block) {
      return {
        kind: 'edit',
        target,
        find: block[1],
        replace: block[2],
        all: /\ball\b/i.test(firstLine),
      }
    }
  }

  if (/^(?:mkdir|make\s+dir(?:ectory)?|create\s+(?:dir(?:ectory)?|folder))\b/i.test(p)) {
    const target = takePath(
      p.replace(/^(?:mkdir|make\s+dir(?:ectory)?|create\s+(?:dir(?:ectory)?|folder))\b/i, ''),
    ).path
    if (target) return { kind: 'mkdir', target }
  }

  if (/^(?:write|create|overwrite|save|append)\b/i.test(p)) {
    const keyword = lower.match(/^(write|create|overwrite|save|append)\b/)?.[1] ?? 'write'
    const kind = keyword === 'append' ? 'append' : 'write'
    const after = p.replace(/^(?:write|create|overwrite|save|append)\b\s*(?:file\s+)?/i, '')

    const inline = after.match(/^([^\s:]+):(?![/\\])([\s\S]*)$/)
    if (inline) {
      const fence = extractFence(inline[2])
      return { kind, target: inline[1], content: fence !== null ? fence : cleanContent(inline[2]) }
    }

    const { path: target, rest } = takePath(after)
    if (target) {
      const fence = extractFence(after)
      const content = fence !== null ? fence : cleanContent(rest)
      return { kind, target, content }
    }
  }

  if (/^(?:read|cat|open|view)\b/i.test(p)) {
    const after = p.replace(/^(?:read|cat|open|view)\b\s*(?:file\s+)?/i, '')
    const { path: target, rest } = takePath(after)
    if (target) return { kind: 'read', target, ...parseLineRange(rest) }
  }

  if (/^show\s+/i.test(p)) {
    const after = p.replace(/^show\s+(?:file\s+)?/i, '')
    const { path: target, rest } = takePath(after)
    if (target) {
      if (RESERVED_TARGETS.test(target)) return { kind: 'tree', target: '.' }
      if (/\.[\w]+$/.test(target) || /[\\/]/.test(target)) {
        return { kind: 'read', target, ...parseLineRange(rest) }
      }
      return { kind: 'tree', target }
    }
  }

  const grepPrefix = p.match(/^(?:grep|search\s+(?:contents|inside|in\s+files)|find\s+in\s+files)\b\s*/i)
  if (grepPrefix) {
    let rest = p.slice(grepPrefix[0].length).trim()
    const inMatch = rest.match(/^(.*)\s+in\s+(.+)$/i)
    let target = '.'
    if (inMatch) {
      rest = inMatch[1]
      target = takePath(inMatch[2]).path || '.'
    }
    const query = stripQuotes(rest.replace(/^for\s+/i, ''))
    if (query) return { kind: 'grep', query, target }
  }

  const searchMatch = p.match(/^(?:find|search|locate|where(?:'s| is)?)\s+(?:file(?:s)?\s+)?(.+)$/i)
  if (searchMatch) {
    const query = stripQuotes(searchMatch[1].replace(/^for\s+/i, '')).replace(/[?.!]+$/, '')
    if (query) return { kind: 'search', query }
  }

  if (
    /^(?:list|ls|dir|tree)\b/i.test(p) ||
    /^(?:show|what(?:'s| is)?\s+in)\s+(?:the\s+)?(?:files|workspace|folder|directory|tree|project)\b/i.test(p) ||
    /\b(folder structure|workspace files|list files)\b/i.test(lower)
  ) {
    const depthMatch = p.match(/\b(?:depth|level)\s*(?:=|:)?\s*(\d)\b/i)
    const depth = depthMatch ? Math.max(0, Math.min(4, Number(depthMatch[1]))) : 2
    const inMatch = p.match(/(?:\bin|\bunder|\bfor)\s+(["'`]?)([^\s"'`]+)\1/i)
    let target = inMatch?.[2] ?? '.'
    if (RESERVED_TARGETS.test(target)) target = '.'
    if (target === '.') {
      const after = p
        .replace(/^(?:list|ls|dir|tree)\b\s*/i, '')
        .replace(/\b(?:depth|level)\s*(?:=|:)?\s*\d\b/i, '')
        .trim()
      const candidate = takePath(after).path
      if (candidate && !RESERVED_TARGETS.test(candidate) && !/^\d+$/.test(candidate)) target = candidate
    }
    return { kind: 'tree', target, depth }
  }

  const statMatch = p.match(/^(?:stat|info|details|describe)\s+(?:file\s+)?(.+)$/i)
  if (statMatch) {
    const target = takePath(statMatch[1]).path
    if (target) return { kind: 'stat', target }
  }

  const commandMatch = p.match(/^(?:run|exec|execute)\s*:\s*([\s\S]+)$/i) || p.match(/^[$>]\s*([\s\S]+)$/)
  if (commandMatch) return { kind: 'command', command: commandMatch[1].trim() }

  if (/^(?:npm|pnpm|yarn|bun|git|node|npx|python|python3|pip|cargo|go|tsc)\b/.test(lower)) {
    return { kind: 'command', command: p }
  }

  const bareRun = p.match(/^(?:run|exec|execute)\s+(.+)$/i)
  if (
    bareRun &&
    /^(?:npm|pnpm|yarn|bun|git|node|npx|python|python3|pip|cargo|go|tsc|ls|dir|pwd|echo|cat|type|where|rg)\b/i.test(
      bareRun[1],
    )
  ) {
    return { kind: 'command', command: bareRun[1].trim() }
  }

  return { kind: 'help' }
}

/* ------------------------------------------------------------------ */
/*  Task model                                                         */
/* ------------------------------------------------------------------ */

const TOOL_LABEL = {
  tree: 'List workspace files',
  read: 'Read file',
  search: 'Search file names',
  grep: 'Search file contents',
  write: 'Write file',
  append: 'Append to file',
  edit: 'Edit file',
  mkdir: 'Create directory',
  stat: 'Inspect path',
  scripts: 'List package scripts',
  script: 'Run package script',
  command: 'Run command',
  pwd: 'Show workspace path',
  help: 'Explain capabilities',
}

const TOOL_DETAIL = {
  tree: 'Walking the real workspace tree',
  read: 'Reading the file inside the workspace sandbox',
  search: 'Matching paths by name',
  grep: 'Scanning text files for matches',
  write: 'Creating or overwriting a workspace file',
  append: 'Adding text to the end of a file',
  edit: 'Replacing exact text inside a file',
  mkdir: 'Creating a directory in the workspace',
  stat: 'Reading size, type and modified time',
  scripts: 'Reading scripts from package.json',
  script: 'Running a package.json script',
  command: 'Running in the workspace with a 60s timeout',
  pwd: 'Showing the current workspace root',
  help: 'Describing the available local tools',
}

function toolDetailForIntent(intent) {
  switch (intent.kind) {
    case 'tree':
      return `Path: ${intent.target || '.'}${intent.depth && intent.depth !== 2 ? ` (depth ${intent.depth})` : ''}`
    case 'read':
      return `File: ${intent.target}${intent.startLine ? ` (lines ${intent.startLine}-${intent.endLine ?? 'end'})` : ''}`
    case 'search':
      return `Query: ${intent.query}`
    case 'grep':
      return `Query: ${intent.query}${intent.target && intent.target !== '.' ? ` in ${intent.target}` : ''}`
    case 'write':
      return `File: ${intent.target} (${formatBytes(String(intent.content ?? '').length)} payload)`
    case 'append':
      return `File: ${intent.target} (${formatBytes(String(intent.content ?? '').length)} payload)`
    case 'edit':
      return `File: ${intent.target}${intent.all ? ' (all occurrences)' : ''}`
    case 'mkdir':
      return `Path: ${intent.target}`
    case 'stat':
      return `Path: ${intent.target}`
    case 'scripts':
      return 'Read package.json scripts'
    case 'script':
      return `Script: ${intent.script}`
    case 'command':
      return `Command: ${String(intent.command ?? '').slice(0, 160)}`
    case 'pwd':
      return 'Workspace root'
    default:
      return TOOL_DETAIL[intent.kind] ?? 'Local tool'
  }
}

function taskTitle(intent) {
  switch (intent.kind) {
    case 'tree':
      return `List ${intent.target === '.' ? 'workspace' : intent.target}`
    case 'read':
      return `Read ${intent.target}`
    case 'search':
      return `Search for ${intent.query}`
    case 'grep':
      return `Search contents for ${intent.query}`
    case 'write':
      return `Write ${intent.target}`
    case 'append':
      return `Append to ${intent.target}`
    case 'edit':
      return `Edit ${intent.target}`
    case 'mkdir':
      return `Create ${intent.target}`
    case 'stat':
      return `Inspect ${intent.target}`
    case 'scripts':
      return 'List package scripts'
    case 'script':
      return `Run script ${intent.script}`
    case 'command':
      return 'Run workspace command'
    case 'pwd':
      return 'Show workspace path'
    default:
      return 'Local agent help'
  }
}

export function createTask(prompt, intent) {
  const validateTitle = intent.kind === 'command' ? 'Validate command' : READ_ONLY.has(intent.kind) ? 'Validate request' : 'Check permissions'
  return {
    id: randomUUID(),
    title: taskTitle(intent),
    status: 'pending',
    steps: [
      { id: 'step-0', title: validateTitle, detail: 'Applying Autonomy and safety policy', status: 'pending' },
      { id: 'step-1', title: TOOL_LABEL[intent.kind] ?? 'Run tool', detail: toolDetailForIntent(intent), status: 'pending' },
      { id: 'step-2', title: 'Report output', detail: 'Streaming results', status: 'pending' },
    ],
    activity: 'Preparing…',
    startedAt: Date.now(),
  }
}

function emitTask(emit, task) {
  emit({ type: 'task', task: snapshot(task) })
}

/* ------------------------------------------------------------------ */
/*  Approvals & activity                                               */
/* ------------------------------------------------------------------ */

function approvalRequest(intent) {
  switch (intent.kind) {
    case 'write':
    case 'append':
      return {
        tool: intent.kind,
        title: `${intent.kind === 'append' ? 'Append to' : 'Write'} ${intent.target}`,
        detail:
          intent.kind === 'append'
            ? 'This adds text to the end of a workspace file.'
            : 'This creates or overwrites a workspace file.',
        preview: intent.content ? intent.content.slice(0, 800) : '(empty file)',
      }
    case 'edit':
      return {
        tool: 'edit',
        title: `Edit ${intent.target}`,
        detail: 'This replaces exact text inside a workspace file.',
        preview: `- ${intent.find.slice(0, 300)}\n+ ${String(intent.replace).slice(0, 300)}`,
      }
    case 'mkdir':
      return {
        tool: 'mkdir',
        title: `Create directory ${intent.target}`,
        detail: 'This creates a new directory inside the workspace.',
      }
    case 'script':
      return {
        tool: 'script',
        title: `Run package script "${intent.script}"`,
        detail: 'This executes a script defined in package.json.',
      }
    case 'command':
      return {
        tool: 'command',
        title: 'Run workspace command',
        detail: 'This executes a shell command inside the workspace.',
        preview: intent.command,
      }
    default:
      return { tool: intent.kind, title: taskTitle(intent) }
  }
}

async function authorize(intent, context) {
  const { autonomy, requestApproval, signal, setActivity } = context

  if (autonomy === 'safe') {
    throw new Error(
      'Blocked by Autonomy: Safe mode is read-only. Switch to Ask or Auto in Settings to run write or terminal tools.',
    )
  }

  if (autonomy === 'auto') return

  // Ask mode without an approval channel (older callers) keeps the previous
  // behaviour of running the tool, so nothing silently breaks.
  if (typeof requestApproval !== 'function') return

  setActivity('Waiting for approval')
  const request = {
    id: randomUUID(),
    ...approvalRequest(intent),
  }
  const approved = await requestApproval(request)
  if (signal?.aborted) return
  if (!approved) throw new Error('Approval denied. Nothing was changed.')
  setActivity('Approved — continuing')
}

function activityFor(intent) {
  switch (intent.kind) {
    case 'tree':
      return `Listing ${intent.target === '.' ? 'workspace' : intent.target}`
    case 'read':
      return `Reading ${intent.target}`
    case 'search':
      return `Searching for ${intent.query}`
    case 'grep':
      return `Searching contents for ${intent.query}`
    case 'write':
      return `Writing ${intent.target}`
    case 'append':
      return `Appending to ${intent.target}`
    case 'edit':
      return `Editing ${intent.target}`
    case 'mkdir':
      return `Creating ${intent.target}`
    case 'stat':
      return `Inspecting ${intent.target}`
    case 'scripts':
      return 'Reading package scripts'
    case 'script':
      return `Running script ${intent.script}`
    case 'command':
      return `Running: ${intent.command}`
    case 'pwd':
      return 'Checking workspace path'
    default:
      return 'Preparing local help'
  }
}

/* ------------------------------------------------------------------ */
/*  Tool execution                                                     */
/* ------------------------------------------------------------------ */

function fenced(text) {
  return '```\n' + String(text).replace(/```/g, '``\\`') + '\n```'
}

function intentOutcome(intent, result) {
  switch (intent.kind) {
    case 'tree':
      return `${Array.isArray(result?.entries) ? result.entries.length : 0} entries`
    case 'read':
      return `${formatBytes(Number(result?.size ?? 0))}${result?.truncated ? ' · truncated' : ''}`
    case 'search':
    case 'grep':
      return `${Array.isArray(result) ? result.length : 0} match(es)`
    case 'write':
      return `${formatBytes(Number(result?.bytes ?? 0))} written${result?.created ? ' · new file' : ''}`
    case 'append':
      return `${formatBytes(Number(result?.bytes ?? 0))} appended`
    case 'edit':
      return `${Number(result?.replacements ?? 0)} replacement(s)`
    case 'mkdir':
      return result?.created ? 'created' : 'already existed'
    case 'stat':
      return `${result?.type ?? 'path'} · ${formatBytes(Number(result?.size ?? 0))}`
    case 'scripts':
      return `${Object.keys(result?.scripts ?? {}).length} script(s)`
    case 'script':
    case 'command':
      return `exit ${result?.code ?? 0}`
    case 'help':
      return 'ready'
    default:
      return ''
  }
}

async function executeIntent(intent, context) {
  const { workdir, signal, setActivity } = context

  switch (intent.kind) {
    case 'tree': {
      const depth = Number.isFinite(intent.depth) ? intent.depth : 2
      const result = await listTree(workdir, intent.target, depth)
      const { rel, entries } = result
      const lines = [`Workspace tree for \`${rel}\` (depth ${depth}):\n`, ...entries.map((entry) => `- ${entry}`)]
      if (!entries.length) lines.push('(empty)')
      if (entries.length >= LIMITS.MAX_TREE_ENTRIES) {
        lines.push(`\n…showing first ${LIMITS.MAX_TREE_ENTRIES} entries.`)
      }
      return { text: lines.join('\n'), outcome: intentOutcome(intent, result) }
    }

    case 'read': {
      const file = await readFileSafe(workdir, intent.target, {
        startLine: intent.startLine,
        endLine: intent.endLine,
      })
      const label = file.range
        ? `lines ${file.range.from}–${file.range.to} of ${file.range.total}`
        : `${formatBytes(file.size)}`
      return {
        text:
          `File \`${file.rel}\` (${label}${file.truncated ? ' · truncated' : ''}):\n\n` +
          fenced(file.text || '(empty file)'),
        outcome: intentOutcome(intent, file),
      }
    }

    case 'search': {
      const hits = await searchPaths(workdir, intent.query, intent.target)
      return {
        text: hits.length
          ? `Found ${hits.length} path match(es) for "${intent.query}":\n\n${hits.map((hit) => `- ${hit}`).join('\n')}`
          : `No files matched "${intent.query}" in the workspace.`,
        outcome: intentOutcome(intent, hits),
      }
    }

    case 'grep': {
      const hits = await searchContents(workdir, intent.query, intent.target)
      return {
        text: hits.length
          ? `Found ${hits.length} content match(es) for "${intent.query}":\n\n${hits
              .map((hit) => `- \`${hit.path}:${hit.line}\` ${hit.text}`)
              .join('\n')}`
          : `No file contents matched "${intent.query}".`,
        outcome: intentOutcome(intent, hits),
      }
    }

    case 'write':
    case 'append': {
      const result = await writeFileSafe(workdir, intent.target, intent.content, {
        append: intent.kind === 'append',
      })
      const action = result.appended ? 'Appended to' : 'Wrote'
      const preview = intent.content.trim()
        ? `\n\n${fenced(intent.content.slice(0, 800))}`
        : ''
      return {
        text: `${action} \`${result.rel}\` (${formatBytes(result.bytes)}${result.created ? ' · new file' : ''}).${preview}`,
        outcome: intentOutcome(intent, result),
      }
    }

    case 'edit': {
      const result = await editFileSafe(workdir, intent.target, intent.find, intent.replace, {
        all: intent.all,
      })
      return {
        text: `Updated \`${result.rel}\` — ${result.replacements} replacement(s).`,
        outcome: intentOutcome(intent, result),
      }
    }

    case 'mkdir': {
      const result = await makeDirSafe(workdir, intent.target)
      return {
        text: result.created ? `Created directory \`${result.rel}\`.` : `Directory \`${result.rel}\` already exists.`,
        outcome: intentOutcome(intent, result),
      }
    }

    case 'stat': {
      const info = await statPathSafe(workdir, intent.target)
      return {
        text: [
          `Path \`${info.rel}\``,
          `- Type: ${info.type}`,
          `- Size: ${formatBytes(info.size)}`,
          `- Modified: ${info.modified}`,
        ].join('\n'),
        outcome: intentOutcome(intent, info),
      }
    }

    case 'scripts': {
      const pkg = await readPackageScripts(workdir)
      const names = Object.keys(pkg.scripts)
      return {
        text:
          `Package scripts${pkg.name ? ` for \`${pkg.name}\`` : ''} (${pkg.manager}):\n\n` +
          (names.length
            ? names.map((name) => `- \`${pkg.manager} run ${name}\` — ${pkg.scripts[name]}`).join('\n')
            : '_No scripts defined in package.json._'),
        outcome: intentOutcome(intent, pkg),
      }
    }

    case 'script': {
      if (isDeniedCommand(intent.script)) throw new Error('Command blocked by safety policy.')
      const pkg = await readPackageScripts(workdir)
      if (!pkg.scripts[intent.script]) {
        const names = Object.keys(pkg.scripts)
        throw new Error(
          `No package script named "${intent.script}".${names.length ? ` Available: ${names.join(', ')}.` : ''}`,
        )
      }
      setActivity(`Running ${pkg.manager} run ${intent.script}`)
      const result = await runCommand(`${pkg.manager} run ${intent.script}`, workdir, signal)
      return {
        text:
          `$ ${pkg.manager} run ${intent.script}\nExit code: ${result.code}\n\n` +
          fenced(result.output || '(no output)'),
        outcome: intentOutcome(intent, result),
        error: result.code === 0 ? '' : `Script exited with code ${result.code}`,
      }
    }

    case 'command': {
      if (isDeniedCommand(intent.command)) throw new Error('Command blocked by safety policy.')
      const result = await runCommand(intent.command, workdir, signal)
      return {
        text:
          `Command: \`${intent.command}\`\nExit code: ${result.code}\n\n` +
          fenced(result.output || '(no output)'),
        outcome: intentOutcome(intent, result),
        error: result.code === 0 ? '' : `Command exited with code ${result.code}`,
      }
    }

    case 'pwd': {
      return {
        text: `Workspace root: \`${workdir}\``,
        outcome: 'workspace root',
      }
    }

    default: {
      const { entries } = await listTree(workdir, '.', 1)
      return {
        text: [
          'I run real local workspace tools with no API key.',
          '',
          'Read-only (always allowed):',
          '- `list files` / `list src depth 2`',
          '- `read README.md`',
          '- `read src/App.tsx lines 1-40`',
          '- `search agent`',
          '- `grep "useState" in src`',
          '- `stat package.json`',
          '- `package scripts`',
          '- `pwd`',
          '',
          'Change the workspace (Ask needs approval, Auto runs directly):',
          '- `write notes.md: hello world`',
          '- `append notes.md: more text`',
          '- `replace "old" with "new" in notes.md`',
          '- `mkdir src/components`',
          '- `run: git status --short`',
          '- `script build`',
          '',
          'Current workspace top level:',
          ...entries.slice(0, 20).map((entry) => `- ${entry}`),
        ].join('\n'),
        outcome: intentOutcome('help', { entries }),
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                        */
/* ------------------------------------------------------------------ */

export async function runLocalToolAgent({ prompt, workdir = process.cwd(), autonomy = 'ask' }, emit, signal, options = {}) {
  const intent = parseIntent(prompt)
  const task = createTask(prompt, intent)
  const safeEmit = (event) => {
    if (!signal?.aborted) emit(event)
  }
  const setActivity = (activity) => {
    task.activity = activity
    emitTask(safeEmit, task)
  }

  safeEmit({ type: 'status', status: 'thinking' })
  emitTask(safeEmit, task)
  await sleep(120)
  if (signal?.aborted) return

  task.status = 'running'
  task.steps[0].status = 'running'
  safeEmit({ type: 'status', status: 'executing' })
  setActivity('Validating request')
  await sleep(80)
  if (signal?.aborted) return

  try {
    if (!READ_ONLY.has(intent.kind)) {
      await authorize(intent, {
        autonomy,
        requestApproval: options.requestApproval,
        signal,
        setActivity,
      })
      if (signal?.aborted) return
    }

    task.steps[0].status = 'completed'
    task.steps[1].status = 'running'
    setActivity(activityFor(intent))
    emitTask(safeEmit, task)

    const result = await executeIntent(intent, { workdir, signal, setActivity })
    if (signal?.aborted) return

    const text = typeof result === 'string' ? result : result?.text ?? ''
    const outcome = typeof result === 'object' && result ? result.outcome : ''
    const failure = typeof result === 'object' && result ? result.error : ''

    task.steps[1].status = failure ? 'error' : 'completed'
    task.steps[1].detail = outcome ? `${toolDetailForIntent(intent)} · ${outcome}` : toolDetailForIntent(intent)
    task.steps[2].status = 'running'
    setActivity(failure ? 'Reporting failure' : 'Reporting output')
    emitTask(safeEmit, task)
    if (text) safeEmit({ type: 'token', delta: text })

    if (failure) throw new Error(failure)

    if (signal?.aborted) return
    for (const step of task.steps) if (step.status !== 'completed') step.status = 'completed'
    task.status = 'completed'
    task.activity = 'Task complete'
    task.finishedAt = Date.now()
    emitTask(safeEmit, task)
    safeEmit({ type: 'status', status: 'completed' })
    await sleep(100)
    if (signal?.aborted) return
    safeEmit({ type: 'status', status: 'idle' })
    safeEmit({ type: 'done' })
  } catch (error) {
    if (signal?.aborted) return
    for (const step of task.steps) if (step.status === 'running') step.status = 'error'
    task.status = 'error'
    task.error = error instanceof Error ? error.message : 'Local agent failed'
    task.activity = 'Task failed'
    task.finishedAt = Date.now()
    emitTask(safeEmit, task)
    safeEmit({ type: 'status', status: 'idle' })
    safeEmit({ type: 'error', message: task.error })
  }
}
