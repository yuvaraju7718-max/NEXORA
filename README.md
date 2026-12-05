# NEXORA — Waterglass AI Agent OS

A desktop-first AI agent interface built around a **waterglass** design language:
transparent blue glass, soft caustics and ripples, frosted surfaces, floating
translucent panels and a living orb that reflects the agent's state.

The frontend is fully interactive today (navigation, chat streaming, task
execution, projects, browser surface, file manager, terminal, history, settings
and API-key management). The agent transport is a high-fidelity local simulation
that speaks the same contract a real backend will use.

## Stack

| Layer      | Choice                                   |
| ---------- | ---------------------------------------- |
| UI         | React 19 + TypeScript                    |
| Styling    | Tailwind CSS 4 + a custom design system  |
| Motion     | Framer Motion                            |
| Icons      | Lucide React                             |
| Build      | Vite 8                                   |
| Orb        | Pure CSS (no WebGL)                      |

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
```

Production build:

```bash
npm run build      # typecheck + vite build
npm run preview
```

Desktop shell (Electron 45):

```bash
npm run dev:desktop  # Vite + Electron window on the dev server
npm run desktop      # build first, then open dist/index.html in Electron
```

`electron/main.mjs` owns the native window; `electron/preload.cjs` exposes a
small, isolated `window.nexora` bridge (`getInfo`, `openExternal`). Settings →
About shows the Electron/Chromium version when running as a desktop app. Links
that try to leave the app open in the system browser. Vite uses relative asset
paths (`base: './'`) so the built app also works over `file://`.

Other scripts:

```bash
npm run typecheck    # tsc --noEmit
npm run mock:agent   # SSE test backend on :8787
npm run agent:local  # real local tool agent on :8789 (no AI key)
npm run agent:ollama # local Ollama bridge on :8788
```

## What works

- **Sidebar navigation** — Home, New Chat, Projects, Browser, File Manager,
  Terminal, Task History, Settings, plus theme toggle and collapse.
- **Workspace** — animated orb (idle / listening / thinking / executing /
  completed), streaming assistant replies, five suggested commands.
- **Command composer** — Enter to send, Shift+Enter for newline, file
  attachments, Web Speech API voice input, stop/cancel.
- **Task panel** — live task title, progress, activity, per-step status,
  elapsed time, error surfacing and an approve/deny card for gated tools. Slides
  in as a drawer below `xl`.
- **Quick actions** — Create project, Open browser, Run terminal, Manage files,
  Explore models.
- **Projects** — search, create and run a project.
- **Browser** — tabbed simulated page with address bar and "automate page".
- **File Manager** — tree, filterable list and preview with copy.
- **Terminal** — interactive mock shell (`help`, `ls`, `pwd`, `echo`, `date`,
  `whoami`, `nexora`, `copy`, `clear`, `agent <prompt>`), command history.
- **Task History** — filters, expandable rows and re-run. Every run from the
  current session is appended automatically (status, duration, steps, summary),
  badged **This session**, persisted in `localStorage` and clearable without
  touching the sample history.
- **Settings** — theme, reduce-motion, model and autonomy policy.
- **API Key** — provider picker, show/hide, local format validation, save.
- **Keyboard** — `Ctrl/Cmd + K` focuses the composer, `Esc` closes the drawer.
- **Responsive** — sidebar collapses to a mobile tab bar; task panel becomes a
  drawer.

## Project structure

```
src/
  App.tsx                    app shell, navigation, state wiring
  index.css                  waterglass design system, orb, animations
  types.ts                   shared types, model list, default settings
  lib/
    agent.ts                 agent transport + AgentHandlers contract
    mock.ts                  projects, files, history, browser preview data
    cn.ts                    class merge + formatting helpers
  hooks/
    useAgent.ts              messages, task and status state
    useTheme.ts              dark/light persistence
    usePersistentState.ts    localStorage-backed state
  components/
    WaterglassBackground.tsx blobs, light rays, grain, vignette
    Orb.tsx                  CSS orb with per-state animation
    Sidebar.tsx  TopBar.tsx  Workspace.tsx  ChatStream.tsx
    CommandComposer.tsx  TaskPanel.tsx  QuickActions.tsx
    ui/                      Button, Field, Toggle, Badge, SectionCard…
    views/                   Projects, Browser, Files, Terminal, History,
                             Settings, ApiKey, ViewFrame
electron/
  main.mjs                   native window, IPC handlers, navigation policy
  preload.cjs                isolated window.nexora bridge
server/
  agent-core.mjs             Ollama chat + workspace tool-calling loop
  ollama-agent.mjs           Ollama SSE bridge + approvals (:8788)
  tool-agent-core.mjs        local intent parsing, task model, approvals
  workspace-tools.mjs        sandboxed file/search/write/command tools
  local-agent.mjs            local tools SSE bridge + approval endpoint (:8789)
scripts/
  dev-desktop.mjs            Vite + Electron dev launcher
  mock-agent.mjs             SSE test backend
```

## Local agents (no API key)

NEXORA has two local no-key modes in **Settings → Agent**:

- **Local tools** — `npm run agent:local` (`:8789`). Runs real workspace tools
  with no LLM and no API key: list, read (with line ranges), file-name search,
  content grep, stat, package-script discovery, write/append, exact-text edit,
  mkdir, run a package script and run safe shell commands.
- **Ollama** — `npm run agent:ollama` (`:8788`) + a pulled Ollama model. Streams
  real LLM tokens locally and can call the same workspace tools (list/read/search
  contents/stat/scripts/write/edit/mkdir/command) through an Ollama tool-calling
  loop, with the same Autonomy/approval rules.

```bash
# Local tools (no AI model needed)
npm run agent:local
npm run dev

# or Ollama
ollama pull llama3.2
npm run agent:ollama
npm run dev
```

Both stream through the same `AgentEvent` contract, so chat, task panel,
history, approvals and cancel behave the same. The Electron desktop bridge runs
both Local tools and Ollama over IPC (no local HTTP bridge required) and
forwards approval decisions. Follow-up prompts include recent conversation
context (capped) so Ollama can answer in context.

### Autonomy and approvals

Local tools and Ollama tool calls honour **Settings → Autonomy**:

| Mode   | Read-only tools | Writes, edits, mkdir, scripts, commands |
| ------ | --------------- | --------------------------------------- |
| Safe   | run             | blocked with a permission error         |
| Ask    | run             | pause and show an approval card         |
| Auto   | run             | run immediately                         |

In Ask mode the task panel shows **Approval required** with a preview of the
exact file content or command. Approve or Deny continues the same run; the
server holds the request for up to five minutes. The protocol is:

```
POST /api/agent   { prompt, autonomy, runId }
  → SSE { type: "approval", request: { id, tool, title, detail, preview } }
POST /api/approve { runId, approvalId, decision: "approve" | "deny" }
```

Destructive shell patterns are always blocked regardless of Autonomy, paths are
resolved inside `NEXORA_WORKDIR` (the repo root by default), and writes are
capped at 400 KB.

Try:

```text
list files
read README.md
read src/App.tsx lines 1-40
grep "useState" in src
package scripts
write notes.md: hello world
replace "hello" with "hi" in notes.md
mkdir scratch
run: git status --short
script build
```

## Connecting a real agent

The UI never talks to a model directly. It only consumes `AgentHandlers` from
`src/lib/agent.ts`:

```ts
export interface AgentHandlers {
  onStatus: (status: OrbState) => void
  onTask: (task: AgentTask) => void
  onToken: (delta: string) => void
  onApproval?: (request: ApprovalRequest) => void  // optional, gated tools
  onDone: () => void
  onError: (message: string) => void
}
```

`runAgent` picks the transport at runtime:

- **No configuration** → the local simulation.
- **`VITE_AGENT_ENDPOINT` set** → `runRemoteAgent`, which `POST`s
  `{ "prompt": "…" }` and streams events back.

Create `.env.local` (or copy `.env.example`):

```bash
VITE_AGENT_ENDPOINT=http://localhost:8787/api/agent
```

No backend yet? Run the bundled mock that streams the exact same protocol:

```bash
npm run mock:agent   # http://localhost:8787/api/agent
```

The endpoint should reply with one of `text/event-stream` (SSE), NDJSON, or a
single JSON body. Every frame is one of:

```ts
type AgentEvent =
  | { type: 'status'; status: 'idle' | 'listening' | 'thinking' | 'executing' | 'completed' }
  | { type: 'task'; task: AgentTask }          // same shape as src/types.ts
  | { type: 'token'; delta: string }           // streamed assistant text
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'done' }
  | { type: 'error'; message: string }
```

`ApprovalRequest` is `{ id, tool, title, detail?, preview? }`. When a backend
sends one, NEXORA shows the approval card and answers with
`POST <agent endpoint with /agent → /approve>` using the same `runId`.

SSE example:

```
data: {"type":"status","status":"thinking"}

data: {"type":"task","task":{"id":"t1","title":"Build a portfolio","status":"running","steps":[…]}}

data: {"type":"token","delta":"Scaffolding"}

data: {"type":"done"}
```

Cancellation aborts the request (`AbortController`), so a streaming backend
stops work when the user presses **Stop**. Settings → About shows whether the
app is on the live endpoint or the simulation.

`useAgent` already handles message assembly, streaming tokens, cancellation and
resetting, so no component needs to change.

The Electron bridge already provides `window.nexora` (identity, `getInfo`,
`openExternal`, `listOllamaModels`, `run`). `runAgent` prefers this bridge in
desktop mode, so the local Ollama model can be used without the HTTP bridge.

## Design tokens

Defined as CSS variables in `src/index.css` and re-themed for light mode:

| Token         | Dark      | Light     |
| ------------- | --------- | --------- |
| Background    | `#06182B` | `#DFF1FA` |
| Secondary     | `#0A2742` | `#F4FAFF` |
| Accent (cyan) | `#42D9F5` | `#0E9FC4` |
| Text          | `#F4FAFF` | `#092135` |
| Muted         | blue-grey | blue-grey |

Set `data-theme="light"` on `<html>` to switch themes; `data-motion="reduced"`
disables ambient motion.

## Notes

- Runs are simulated by default. Enable local tools for real workspace actions
  with no key, local Ollama for real streaming, or point `VITE_AGENT_ENDPOINT`
  at a backend that speaks the AgentEvent protocol.
- Local tools execute inside `NEXORA_WORKDIR` only. Review approvals before
  accepting writes or commands; Auto mode skips that check.
- API keys entered in this web build stay in `localStorage`; the desktop build
  is intended to store them with OS-level encryption.
- No telemetry. Network calls only happen when you explicitly configure an agent
  endpoint or local Ollama.
