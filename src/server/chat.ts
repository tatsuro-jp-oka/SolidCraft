/**
 * SolidCraft Web — in-app AI chat (ChatGPT) that drives the CAD model.
 *
 * The browser posts a chat transcript; this route runs a server-side tool loop
 * against an OpenAI-compatible Chat Completions API. The 12 MCP tools are
 * reused verbatim (see ./mcp), so the chat and an external MCP client have the
 * exact same modelling power.
 *
 * The API key never leaves the server: it is resolved from the Worker secret or
 * the D1 `settings` row by resolveAiConfig().
 */
import type { Hono } from 'hono'
import { resolveAiConfig, FALLBACK_MODELS, pickModel, normalizeBaseUrl, type AiConfig } from './ai'
import { INSTRUCTIONS, TOOLS, callTool } from './mcp'
import { createDesign, resolveDesign, setActiveDesign, toClientDesign, type Env } from './store'

type DB = Env['DB']
type AppEnv = { Bindings: Env }

const MAX_ROUNDS = 8
const MAX_TOOL_CALLS = 24
const DEADLINE_MS = 60_000

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

async function readJson(req: Request): Promise<Record<string, any>> {
  try {
    const b = await req.json()
    if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, any>
  } catch {
    /* ignore */
  }
  return {}
}

function extractError(json: any, text: string): string {
  const e = json?.error
  if (typeof e === 'string') return e
  if (e && typeof e === 'object') return String(e.message ?? e.code ?? JSON.stringify(e))
  if (typeof json?.detail === 'string') return json.detail
  if (typeof json?.message === 'string') return json.message
  return (text || '').slice(0, 300) || 'Unknown error'
}

function textOf(content: any): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('')
  return ''
}

/** OpenAI tools payload built from the MCP tool definitions. */
const OPENAI_TOOLS = TOOLS.map((t: any) => ({
  type: 'function' as const,
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}))

const OPENAI_TOOL_NAMES = new Set(TOOLS.map((t: any) => t.name))

/** Turn a CallToolResult into a compact function-call output for the model. */
function toolOutput(result: any): string {
  const sc = result?.structuredContent
  if (sc && typeof sc === 'object') return JSON.stringify(sc)
  const text = Array.isArray(result?.content) ? result.content.map((c: any) => textOf(c?.text)).join('\n') : ''
  return text || (result?.isError ? 'error' : 'ok')
}

/** One-line human summary of a tool call for the chat transcript UI. */
function summarizeCall(name: string, args: any, result: any, error?: string): string {
  if (error) return error
  const sc = result?.structuredContent || {}
  if (result?.isError) {
    const msg = Array.isArray(result?.content) ? textOf(result.content[0]?.text) : 'error'
    return String(msg).split('\n')[0].slice(0, 200)
  }
  switch (name) {
    case 'execute': {
      const rev = sc.revision != null ? ` → rev ${sc.revision}` : ''
      const created = Array.isArray(sc.bodies_created) ? sc.bodies_created.join(', ') : ''
      return `${args?.command ?? 'command'}${created ? ` (${created})` : ''}${rev}`
    }
    case 'batch': {
      const n = Array.isArray(args?.commands) ? args.commands.length : 0
      return `${n} command${n === 1 ? '' : 's'}${sc.revision != null ? ` → rev ${sc.revision}` : ''}${args?.dry_run ? ' (dry run)' : ''}`
    }
    case 'set_parameter':
      return `${args?.name} = ${String(sc.value ?? args?.value ?? '')}${sc.revision != null ? ` → rev ${sc.revision}` : ''}`
    case 'measure':
    case 'inspect_design':
      return 'design read'
    case 'list_commands':
      return 'command reference'
    case 'describe_command':
      return `docs: ${args?.id ?? ''}`
    case 'list_designs':
      return 'design list'
    case 'new_design':
      return `new design "${sc.design?.name ?? ''}"`
    case 'open_design':
      return `opened "${sc.design?.name ?? args?.design ?? ''}"`
    case 'undo':
      return `undo → rev ${sc.revision ?? '?'}`
    case 'export_stl':
      return `STL (${sc.bodies ?? '?'} bodies)`
    default:
      return 'done'
  }
}

/** System prompt: behaviour rules + live design context. */
async function systemPrompt(db: DB, activeId: string | null): Promise<string> {
  let context = 'No design is open yet — call new_design (or open_design) before modelling.'
  if (activeId) {
    const row = await resolveDesign(db, activeId)
    if (row) {
      const meta = toClientDesign(row)
      const doc: any = row.doc || {}
      const params = Object.keys(doc.parameters ?? {})
      const features = Array.isArray(doc.features) ? doc.features.length : 0
      context = [
        `Open design: "${meta.name}" (id ${meta.id}, revision ${meta.revision}).`,
        `Parameters (${params.length}): ${params.slice(0, 30).join(', ') || '(none)'}.`,
        `Timeline features: ${features}.`,
        'Use inspect_design to read the full current state before editing.',
      ].join('\n')
    }
  }
  return `You are the modelling assistant inside SolidCraft Web, a browser parametric 3D CAD. You change the model by calling tools — never by describing code or JSON that the user must paste.

# Modelling rules
${INSTRUCTIONS}

# How to answer
- Work in millimetres, +Z up.
- Call inspect_design first when you are about to modify an existing design, then use execute / set_parameter / batch. Verify with measure when sizes matter.
- Prefer parameters over hard-coded dimensions: create named parameters (parameters.change) so the user can tune the part afterwards.
- Only claim something is done when a tool result confirms it (revision / bodies). If a tool returns an error, explain it briefly and try a corrected call.
- Keep replies short and practical: what you built, key dimensions, and the parameter names to tweak. Use a few bullets at most. No code blocks.
- Reply in the user's language (the language of the latest user message), even though tool names and ids are English.
- If the user only asks a question, answer it without changing the model.

# Current state
${context}`
}

/* ------------------------------------------------------------------ */
/* chat completion with model fallback                                 */
/* ------------------------------------------------------------------ */

interface ModelList {
  ids: string[]
}

async function listModels(cfg: AiConfig): Promise<ModelList> {
  try {
    const r = await fetch(`${cfg.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return { ids: [] }
    const j: any = await r.json().catch(() => null)
    const ids = Array.isArray(j?.data)
      ? j.data.map((m: any) => m?.id).filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)
      : []
    return { ids }
  } catch {
    return { ids: [] }
  }
}

interface CompletionResult {
  ok: boolean
  status: number
  json: any
  error?: string
  model?: string
}

async function complete(cfg: AiConfig, model: string, messages: any[], timeoutMs: number): Promise<CompletionResult> {
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, tools: OPENAI_TOOLS, tool_choice: 'auto' }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      /* not JSON */
    }
    if (res.ok) return { ok: true, status: res.status, json, model }
    return { ok: false, status: res.status, json, error: extractError(json, text) }
  } catch (e) {
    const msg = (e as Error)?.name === 'TimeoutError' ? 'The model took too long to answer' : (e as Error)?.message || String(e)
    return { ok: false, status: 0, json: null, error: msg }
  }
}

/* ------------------------------------------------------------------ */
/* routes: /api/ai/chat                                                */
/* ------------------------------------------------------------------ */

export function registerChatApi(app: Hono<AppEnv>): void {
  app.post('/ai/chat', async (c) => {
    const body = await readJson(c.req.raw)
    const history: any[] = Array.isArray(body.messages) ? body.messages : []
    const incoming = history
      .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-20)
      .map((m: any) => ({ role: m.role, content: String(m.content).slice(0, 8000) }))
    if (!incoming.length || incoming[incoming.length - 1].role !== 'user') {
      return c.json({ error: 'A user message is required', code: 'bad_request' }, 400)
    }

    const cfg = await resolveAiConfig(c.env)
    if (!cfg.key) {
      return c.json(
        { error: 'ChatGPT の API キーが設定されていません。チャット画面の「キーを設定」から入力してください。', code: 'no_key' },
        400,
      )
    }

    // Which design does the chat act on? The active one; create it if missing.
    let activeRow = await resolveDesign(c.env.DB, null)
    if (!activeRow) {
      activeRow = await createDesign(c.env.DB, 'Part 1')
    } else {
      await setActiveDesign(c.env.DB, activeRow.id)
    }

    const models: string[] = []
    const push = (m?: string | null) => {
      if (m && !models.includes(m)) models.push(m)
    }
    push(str(body.model))
    push(cfg.model)
    const list = await listModels(cfg)
    if (list.ids.length) push(pickModel(list.ids, cfg.model))
    for (const m of FALLBACK_MODELS) push(m)

    const started = Date.now()
    const system = { role: 'system' as const, content: await systemPrompt(c.env.DB, activeRow.id) }
    const convo: any[] = [system, ...incoming]

    const log: Array<{ name: string; ok: boolean; summary: string }> = []
    let usedModel: string | undefined
    let reply = ''
    let fallbackError: string | undefined
    let rounds = 0
    let calls = 0

    for (const model of models) {
      // Each model candidate starts from a clean conversation copy.
      const msgs: any[] = [...convo]
      const localLog: Array<{ name: string; ok: boolean; summary: string }> = []
      let localCalls = 0
      let retryModel = false
      let failure: string | undefined
      let finalText = ''
      let okModel = false

      for (let round = 0; round < MAX_ROUNDS; round++) {
        rounds++
        const remaining = DEADLINE_MS - (Date.now() - started)
        if (remaining < 3_000) {
          failure = 'This is taking too long. Try a smaller request.'
          break
        }
        const r = await complete(cfg, model, msgs, Math.min(remaining, 45_000))
        if (!r.ok) {
          failure = r.error || `HTTP ${r.status}`
          // A model/route problem on the first round → try the next candidate.
          if (round === 0 && (r.status === 404 || (r.status === 400 && /model|not found|unsupported/i.test(failure)))) {
            retryModel = true
          }
          break
        }
        const choice = r.json?.choices?.[0]
        const message = choice?.message
        if (!message) {
          failure = 'The model returned an empty response'
          break
        }
        const text = textOf(message.content).trim()
        const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []

        if (!rawCalls.length) {
          finalText = text
          okModel = true
          usedModel = model
          localLog.forEach((l) => log.push(l))
          break
        }

        // Record the assistant turn (it must carry the tool_calls it announced).
        msgs.push({ role: 'assistant', content: message.content ?? '', tool_calls: rawCalls })

        for (const tc of rawCalls) {
          const name = String(tc?.function?.name ?? '')
          let args: any = {}
          try {
            const raw = tc?.function?.arguments
            args = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw && typeof raw === 'object' ? raw : {}
          } catch {
            args = {}
          }
          if (!OPENAI_TOOL_NAMES.has(name)) {
            const summary = `unknown tool "${name}"`
            localLog.push({ name: name || '?', ok: false, summary })
            msgs.push({ role: 'tool', tool_call_id: String(tc?.id ?? ''), content: `Error: unknown tool "${name}"` })
            continue
          }
          localCalls++
          calls++
          if (localCalls > MAX_TOOL_CALLS) {
            msgs.push({ role: 'tool', tool_call_id: String(tc?.id ?? ''), content: 'Error: tool call budget exhausted' })
            continue
          }
          const result = await callTool(name, args, c.env.DB)
          const out = toolOutput(result)
          localLog.push({ name, ok: !result?.isError, summary: summarizeCall(name, args, result) })
          msgs.push({ role: 'tool', tool_call_id: String(tc?.id ?? ''), content: out.slice(0, 40_000) })
        }
      }

      if (okModel) {
        reply = finalText
        fallbackError = undefined
        break
      }
      fallbackError = failure
      if (!retryModel) break
    }

    const after = await resolveDesign(c.env.DB, null)
    const design = after
      ? { id: after.id, name: after.name, revision: after.revision }
      : { id: activeRow.id, name: activeRow.name, revision: activeRow.revision }

    if (!reply) {
      return c.json(
        {
          error: fallbackError || 'AI からの応答を取得できませんでした',
          code: 'ai_error',
          tool_calls: log,
          design,
          model: usedModel ?? models[0] ?? null,
        },
        502,
      )
    }

    return c.json({
      reply,
      tool_calls: log,
      design,
      model: usedModel ?? models[0] ?? null,
      changed: log.some((l) => l.ok && /rev|new design|undo/.test(l.summary)),
      rounds,
      elapsed_ms: Date.now() - started,
    })
  })
}
