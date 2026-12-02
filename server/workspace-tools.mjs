import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Workspace tool implementations shared by the no-key local agent.
 *
 * Every tool resolves paths through `safeResolve`, so nothing can read or write
 * outside the configured workspace root. These functions are transport-agnostic
 * and are also the intended surface for a future Ollama tool-calling loop.
 */

export const LIMITS = {
  MAX_READ_BYTES: 120_000,
  MAX_SEARCH_FILE_BYTES: 1_000_000,
  MAX_TREE_ENTRIES: 160,
  MAX_CMD_OUTPUT: 24_000,
  MAX_WRITE_BYTES: 400_000,
  COMMAND_TIMEOUT_MS: 60_000,
  SEARCH_RESULT_LIMIT: 60,
}

const IGNORED = new Set(['node_modules', '.git', 'dist', '.vite', '.next', '.turbo', 'coverage'])

const DENY_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bdel\s+\/[sq]\b/i,
  /\brmdir\s+\/s\b/i,
  /\bformat\b/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{\s*:|:&\s*\};:/, // fork bomb
  /\bRemove-Item\b.*\b-Recurse\b.*\b-Force\b/i,
]

const toPosix = (value) => value.split(path.sep).join('/')

export function safeResolve(workdir, target = '.') {
  const root = path.resolve(workdir)
  const raw = typeof target === 'string' && target.trim() ? target.trim() : '.'
  const resolved = path.resolve(root, raw)
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path escapes the workspace root')
  }
  return { root, resolved, rel: toPosix(rel) || '.' }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export async function listTree(workdir, target = '.', depth = 2) {
  const { resolved, rel } = safeResolve(workdir, target)
  const entries = []

  async function walk(dir, prefix, level) {
    if (entries.length >= LIMITS.MAX_TREE_ENTRIES || level > depth) return
    let items = []
    try {
      items = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      entries.push(`${prefix}[unreadable: ${error instanceof Error ? error.message : 'error'}]`)
      return
    }
    items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    for (const item of items) {
      if (entries.length >= LIMITS.MAX_TREE_ENTRIES) break
      if (IGNORED.has(item.name)) continue
      const mark = item.isDirectory() ? '/' : ''
      entries.push(`${prefix}${item.name}${mark}`)
      if (item.isDirectory() && level < depth) {
        await walk(path.join(dir, item.name), `${prefix}  `, level + 1)
      }
    }
  }

  await walk(resolved, '', 0)
  return { rel, entries }
}

export async function readFileSafe(workdir, target, options = {}) {
  const { resolved, rel } = safeResolve(workdir, target)
  const stat = await fs.stat(resolved)
  if (!stat.isFile()) throw new Error('Target is not a file')

  const buf = await fs.readFile(resolved)
  let text = buf.subarray(0, LIMITS.MAX_READ_BYTES).toString('utf8')
  let range

  const start = Number.isFinite(options.startLine) ? options.startLine : undefined
  const end = Number.isFinite(options.endLine) ? options.endLine : undefined
  if (start || end) {
    const lines = text.split(/\r?\n/)
    const from = Math.max(1, start ?? 1)
    const to = Math.min(lines.length, end ?? lines.length)
    if (from > to) throw new Error(`Invalid line range ${from}-${to}`)
    text = lines.slice(from - 1, to).join('\n')
    range = { from, to, total: lines.length }
  }

  return {
    rel,
    size: stat.size,
    truncated: buf.length > LIMITS.MAX_READ_BYTES,
    text,
    range,
  }
}

export async function searchPaths(workdir, query, target = '.') {
  const { resolved } = safeResolve(workdir, target)
  const needle = query.toLowerCase()
  const hits = []

  async function walk(dir) {
    if (hits.length >= LIMITS.SEARCH_RESULT_LIMIT) return
    let items = []
    try {
      items = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (hits.length >= LIMITS.SEARCH_RESULT_LIMIT) break
      if (IGNORED.has(item.name)) continue
      const full = path.join(dir, item.name)
      const rel = toPosix(path.relative(path.resolve(workdir), full))
      if (item.name.toLowerCase().includes(needle) || rel.toLowerCase().includes(needle)) {
        hits.push(rel + (item.isDirectory() ? '/' : ''))
      }
      if (item.isDirectory()) await walk(full)
    }
  }

  await walk(resolved)
  return hits
}

export async function searchContents(workdir, query, target = '.') {
  const { resolved } = safeResolve(workdir, target)
  const needle = query.toLowerCase()
  const hits = []

  async function walk(dir) {
    if (hits.length >= LIMITS.SEARCH_RESULT_LIMIT) return
    let items = []
    try {
      items = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (hits.length >= LIMITS.SEARCH_RESULT_LIMIT) break
      if (IGNORED.has(item.name)) continue
      const full = path.join(dir, item.name)
      if (item.isDirectory()) {
        await walk(full)
        continue
      }
      if (!item.isFile()) continue

      const stat = await fs.stat(full).catch(() => null)
      if (!stat || stat.size > LIMITS.MAX_SEARCH_FILE_BYTES) continue

      const buf = await fs.readFile(full).catch(() => null)
      if (!buf || buf.includes(0)) continue // skip binaries

      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].toLowerCase().includes(needle)) continue
        hits.push({
          path: toPosix(path.relative(path.resolve(workdir), full)),
          line: index + 1,
          text: lines[index].trim().slice(0, 200),
        })
        if (hits.length >= LIMITS.SEARCH_RESULT_LIMIT) break
      }
    }
  }

  await walk(resolved)
  return hits
}

export async function writeFileSafe(workdir, target, content, options = {}) {
  if (typeof content !== 'string') throw new Error('Content must be text')
  const append = Boolean(options.append)
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > LIMITS.MAX_WRITE_BYTES) {
    throw new Error(`Content is too large (${formatBytes(bytes)} > ${formatBytes(LIMITS.MAX_WRITE_BYTES)})`)
  }

  const { resolved, rel } = safeResolve(workdir, target)
  if (rel === '.') throw new Error('Choose a file path inside the workspace')

  const existing = await fs.stat(resolved).catch(() => null)
  if (existing?.isDirectory()) throw new Error('Target is a directory')

  await fs.mkdir(path.dirname(resolved), { recursive: true })
  if (append && existing) await fs.appendFile(resolved, content, 'utf8')
  else await fs.writeFile(resolved, content, 'utf8')

  return { rel, bytes, created: !existing, appended: append && Boolean(existing) }
}

export async function editFileSafe(workdir, target, find, replace, options = {}) {
  if (typeof find !== 'string' || !find) throw new Error('Find text is required')
  if (typeof replace !== 'string') throw new Error('Replacement text is required')

  const { resolved, rel } = safeResolve(workdir, target)
  const stat = await fs.stat(resolved)
  if (!stat.isFile()) throw new Error('Target is not a file')

  const original = await fs.readFile(resolved, 'utf8')
  if (!original.includes(find)) throw new Error(`Could not find the requested text in ${rel}`)

  const all = Boolean(options.all)
  const replacements = all ? original.split(find).length - 1 : 1
  const next = all ? original.split(find).join(replace) : original.replace(find, replace)
  await fs.writeFile(resolved, next, 'utf8')
  return { rel, replacements }
}

export async function makeDirSafe(workdir, target) {
  const { resolved, rel } = safeResolve(workdir, target)
  if (rel === '.') throw new Error('Choose a directory path inside the workspace')

  const existing = await fs.stat(resolved).catch(() => null)
  if (existing?.isFile()) throw new Error('A file already exists at that path')
  await fs.mkdir(resolved, { recursive: true })
  return { rel, created: !existing }
}

export async function statPathSafe(workdir, target) {
  const { resolved, rel } = safeResolve(workdir, target)
  const stat = await fs.stat(resolved)
  return {
    rel,
    type: stat.isDirectory() ? 'directory' : 'file',
    size: stat.size,
    modified: stat.mtime.toISOString(),
  }
}

async function detectPackageManager(workdir) {
  const candidates = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['package-lock.json', 'npm'],
  ]
  for (const [file, manager] of candidates) {
    const found = await fs
      .access(path.join(workdir, file))
      .then(() => true)
      .catch(() => false)
    if (found) return manager
  }
  return 'npm'
}

export async function readPackageScripts(workdir) {
  const { resolved } = safeResolve(workdir, 'package.json')
  let raw
  try {
    raw = await fs.readFile(resolved, 'utf8')
  } catch {
    throw new Error('No package.json found in the workspace root')
  }

  let pkg
  try {
    pkg = JSON.parse(raw)
  } catch {
    throw new Error('package.json is not valid JSON')
  }

  const scripts =
    pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null && !Array.isArray(pkg.scripts)
      ? Object.fromEntries(
          Object.entries(pkg.scripts).filter((entry) => typeof entry[1] === 'string'),
        )
      : {}

  return {
    name: typeof pkg?.name === 'string' ? pkg.name : '',
    manager: await detectPackageManager(workdir),
    scripts,
  }
}

export function isDeniedCommand(command) {
  return DENY_PATTERNS.some((pattern) => pattern.test(command))
}

export function runCommand(command, workdir, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: workdir,
      shell: true,
      env: process.env,
      windowsHide: true,
    })
    let output = ''
    const append = (chunk) => {
      if (output.length >= LIMITS.MAX_CMD_OUTPUT) return
      output += chunk.toString()
      if (output.length > LIMITS.MAX_CMD_OUTPUT) output = output.slice(0, LIMITS.MAX_CMD_OUTPUT) + '\n…[truncated]'
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      resolve({ output: output + '\n[timeout]', code: 124 })
    }, LIMITS.COMMAND_TIMEOUT_MS)
    const onAbort = () => {
      child.kill('SIGTERM')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ output, code: code ?? 0 })
    })
  })
}
