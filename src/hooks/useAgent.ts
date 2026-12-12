import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentTask, ApprovalRequest, ChatMessage, OrbState } from '../types'
import { runAgent, type AgentRun } from '../lib/agent'
import { uid } from '../lib/cn'

const MAX_HISTORY_MESSAGES = 16
const MAX_HISTORY_CHARS = 12_000

function buildHistory(messages: ChatMessage[]) {
  const trimmed = messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim() && !m.streaming)
    .map((m) => ({ role: m.role, content: m.content.trim() }))

  const capped = trimmed.slice(-MAX_HISTORY_MESSAGES)

  let total = 0
  const out: Array<{ role: 'user' | 'assistant'; content: string }> = []
  for (let i = capped.length - 1; i >= 0; i -= 1) {
    const item = capped[i]
    const len = item.content.length
    if (total + len > MAX_HISTORY_CHARS && out.length > 0) break
    out.unshift(item)
    total += len
  }
  return out
}

export interface UseAgent {
  messages: ChatMessage[]
  task: AgentTask | null
  status: OrbState
  busy: boolean
  approval: ApprovalRequest | null
  send: (prompt: string) => void
  cancel: () => void
  reset: () => void
  respond: (decision: 'approve' | 'deny') => void
}

export interface AgentRunResult {
  title: string
  status: 'completed' | 'error'
  durationMs: number
  steps: number
  summary: string
}

interface PersistedAgentState {
  messages: ChatMessage[]
  task: AgentTask | null
}

const AGENT_STORAGE_KEY = 'nexora.agent'

function loadPersistedAgentState(key: string): PersistedAgentState {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return { messages: [], task: null }
    const parsed = JSON.parse(raw) as Partial<PersistedAgentState>
    const messages = Array.isArray(parsed.messages)
      ? parsed.messages
          .filter((m): m is ChatMessage => !!m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ ...m, streaming: false }))
          .slice(-80)
      : []
    const task = parsed.task && typeof parsed.task === 'object' ? (parsed.task as AgentTask) : null
    // Never restore a stuck "running" task after reload.
    const safeTask =
      task && (task.status === 'running' || task.status === 'pending')
        ? {
            ...task,
            status: 'error' as const,
            error: task.error || 'Interrupted by reload',
            activity: 'Interrupted by reload',
            finishedAt: task.finishedAt ?? Date.now(),
            steps: Array.isArray(task.steps)
              ? task.steps.map((s) => (s.status === 'running' ? { ...s, status: 'error' as const } : s))
              : [],
          }
        : task
    return { messages, task: safeTask }
  } catch {
    return { messages: [], task: null }
  }
}

export function useAgent(onRunEnd?: (result: AgentRunResult) => void): UseAgent {
  const initial = useState(() => loadPersistedAgentState(AGENT_STORAGE_KEY))[0]
  const [messages, setMessages] = useState<ChatMessage[]>(initial.messages)
  const [task, setTask] = useState<AgentTask | null>(initial.task)
  const [status, setStatus] = useState<OrbState>('idle')
  const [busy, setBusy] = useState(false)
  const [approval, setApproval] = useState<ApprovalRequest | null>(null)

  const runRef = useRef<AgentRun | null>(null)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const taskRef = useRef<AgentTask | null>(null)
  const approvalRef = useRef<ApprovalRequest | null>(null)
  const messagesRef = useRef<ChatMessage[]>([])
  const onRunEndRef = useRef(onRunEnd)
  const endRunRef = useRef<((status: 'completed' | 'error', summary: string) => void) | null>(null)

  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  useEffect(() => {
    if (busy) return
    const timer = window.setTimeout(() => {
      try {
        if (messages.length === 0 && !task) {
          localStorage.removeItem(AGENT_STORAGE_KEY)
        } else {
          localStorage.setItem(
            AGENT_STORAGE_KEY,
            JSON.stringify({ messages: messages.slice(-80), task } satisfies PersistedAgentState),
          )
        }
      } catch {
        // ignore storage quota / privacy mode
      }
    }, 250)
    return () => window.clearTimeout(timer)
  }, [messages, task, busy])

  useEffect(() => {
    onRunEndRef.current = onRunEnd
  }, [onRunEnd])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      runRef.current?.cancel()
    }
  }, [])

  const send = useCallback((raw: string) => {
    const prompt = raw.trim()
    if (!prompt || busyRef.current) return

    const assistantId = uid()
    let assistantText = ''
    let ended = false

    const recordEnd = (status: 'completed' | 'error', summary: string) => {
      if (ended) return
      ended = true
      endRunRef.current = null
      const current = taskRef.current
      const durationMs = current?.startedAt
        ? (current.finishedAt ?? Date.now()) - current.startedAt
        : 0
      onRunEndRef.current?.({
        title: current?.title ?? prompt,
        status,
        durationMs,
        steps: current?.steps.length ?? 0,
        summary,
      })
    }
    endRunRef.current = recordEnd

    approvalRef.current = null
    setApproval(null)

    const history = buildHistory(messagesRef.current)

    setMessages((prev) => [
      ...prev,
      { id: uid(), role: 'user', content: prompt, createdAt: Date.now() },
      { id: assistantId, role: 'assistant', content: '', createdAt: Date.now(), streaming: true },
    ])

    busyRef.current = true
    setBusy(true)
    runRef.current?.cancel()

    runRef.current = runAgent(
      prompt,
      {
        onStatus: (next) => {
          if (mountedRef.current) setStatus(next)
        },
        onTask: (next) => {
          taskRef.current = next
          if (mountedRef.current) setTask(next)
        },
        onToken: (delta) => {
          assistantText += delta
          if (!mountedRef.current) return
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId ? { ...message, content: message.content + delta } : message,
            ),
          )
        },
        onApproval: (request) => {
          approvalRef.current = request
          if (mountedRef.current) setApproval(request)
        },
        onDone: () => {
          if (!mountedRef.current) return
          approvalRef.current = null
          setApproval(null)
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId ? { ...message, streaming: false } : message,
            ),
          )
          busyRef.current = false
          setBusy(false)
          setStatus('idle')
          recordEnd('completed', assistantText.trim() || 'Run complete.')
        },
        onError: (message) => {
          if (!mountedRef.current) return
          approvalRef.current = null
          setApproval(null)
          setMessages((prev) =>
            prev.map((item) =>
              item.id === assistantId
                ? { ...item, content: item.content || `Something went wrong — ${message}`, streaming: false }
                : item,
            ),
          )
          busyRef.current = false
          setBusy(false)
          setStatus('idle')
          recordEnd('error', message)
        },
      },
      { messages: history },
    )
  }, [])

  const cancel = useCallback(() => {
    endRunRef.current?.('error', 'Cancelled by user')
    runRef.current?.cancel()
    approvalRef.current = null
    setApproval(null)
    busyRef.current = false
    setBusy(false)
    setStatus('idle')
    setTask((prev) => {
      if (!prev) return prev
      const next: AgentTask = {
        ...prev,
        status: 'error',
        error: 'Cancelled by user',
        activity: 'Execution stopped',
        finishedAt: prev.finishedAt ?? Date.now(),
        steps: prev.steps.map((step) =>
          step.status === 'running' ? { ...step, status: 'error' } : step,
        ),
      }
      taskRef.current = next
      return next
    })
    setMessages((prev) =>
      prev.map((message) =>
        message.streaming
          ? {
              ...message,
              content: message.content || 'Run stopped before the response started.',
              streaming: false,
            }
          : message,
      ),
    )
  }, [])

  const reset = useCallback(() => {
    endRunRef.current?.('error', 'Cancelled before completion')
    runRef.current?.cancel()
    approvalRef.current = null
    setApproval(null)
    busyRef.current = false
    taskRef.current = null
    messagesRef.current = []
    setMessages([])
    setTask(null)
    setStatus('idle')
    setBusy(false)
  }, [])

  const respond = useCallback((decision: 'approve' | 'deny') => {
    const current = approvalRef.current
    if (!current) return
    approvalRef.current = null
    setApproval(null)
    runRef.current?.respond?.(current.id, decision)
  }, [])

  return { messages, task, status, busy, approval, send, cancel, reset, respond }
}
