import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { motion } from 'framer-motion'
import type { ChatMessage, OrbState } from '../types'
import { formatTime } from '../lib/cn'
import { Orb } from './Orb'

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Fall back for denied clipboard permission / older embedded browsers.
    try {
      const field = document.createElement('textarea')
      field.value = text
      field.setAttribute('readonly', '')
      field.style.position = 'fixed'
      field.style.opacity = '0'
      document.body.appendChild(field)
      field.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(field)
      return ok
    } catch {
      return false
    }
  }
}

function AssistantRow({ message, status }: { message: ChatMessage; status: OrbState }) {
  const [copied, setCopied] = useState(false)

  const copy = async () => {
    if (!message.content || message.streaming) return
    if (await copyText(message.content)) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: [0.2, 0.7, 0.3, 1] as [number, number, number, number] }}
      className="flex gap-3"
    >
      <Orb state={message.streaming ? 'thinking' : status} size={34} float={false} />
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex items-center gap-2">
          <span className="text-[12.5px] font-medium">NEXORA</span>
          <span className="text-[10.5px] text-muted">{formatTime(message.createdAt)}</span>
          {!message.streaming && message.content ? (
            <button
              type="button"
              onClick={copy}
              aria-label={copied ? 'Copied response' : 'Copy response'}
              title={copied ? 'Copied' : 'Copy response'}
              className="ml-auto inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[10.5px] text-muted transition-colors hover:bg-[rgb(var(--glass-tint)/0.08)] hover:text-[rgb(var(--ink))] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--accent))]"
            >
              {copied ? <Check size={12} strokeWidth={2.2} /> : <Copy size={12} strokeWidth={1.9} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          ) : null}
        </div>
        <div className="bubble-agent max-w-[78ch] rounded-2xl px-4 py-3 text-[13.5px] leading-relaxed text-[rgb(var(--ink))]">
          <span className="whitespace-pre-wrap">
            {message.content}
            {message.streaming ? <span className="caret" /> : null}
          </span>
        </div>
      </div>
    </motion.div>
  )
}

export function ChatStream({
  messages,
  status,
}: {
  messages: ChatMessage[]
  status: OrbState
}) {
  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-5 py-2">
      {messages.map((message) =>
        message.role === 'assistant' ? (
          <AssistantRow key={message.id} message={message} status={status} />
        ) : (
          <motion.div
            key={message.id}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.32, ease: [0.2, 0.7, 0.3, 1] as [number, number, number, number] }}
            className="flex justify-end"
          >
            <div className="max-w-[78%]">
              <div className="bubble-user rounded-2xl px-4 py-2.5 text-[13.5px] leading-relaxed">
                <span className="whitespace-pre-wrap">{message.content}</span>
              </div>
              <p className="mt-1 text-right text-[10.5px] text-muted">{formatTime(message.createdAt)}</p>
            </div>
          </motion.div>
        ),
      )}

      {messages.length === 0 ? (
        <p className="text-center text-[12.5px] text-muted">Nothing here yet — ask NEXORA to begin.</p>
      ) : null}
    </div>
  )
}
