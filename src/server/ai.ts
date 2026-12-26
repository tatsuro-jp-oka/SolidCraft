/**
 * SolidCraft Web — ChatGPT (OpenAI) connection API.
 *
 * Key handling (the API key is a server-side secret):
 *  - best: the Worker secret / env var `OPENAI_API_KEY` (wrangler pages secret put,
 *    gsk hosted secret_put, or .dev.vars locally) — takes precedence when set;
 *  - fallback: when the user pastes a key in the browser, it is saved in the D1
 *    `settings` table (`openai_api_key`).
 *  - the key is NEVER returned to a client: status responses carry a masked hint only
 *    (first 3 + last 4 characters).
 *  - connection tests run server-side against an OpenAI-compatible API:
 *    GET {base}/models (best effort), then POST {base}/chat/completions with a tiny probe.
 */
import type { Hono } from 'hono'
import type { Env } from './store'

type DB = Env['DB']

export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
/** Tried in order when the provider has no /models list and no model is configured. */
export const FALLBACK_MODELS = ['gpt-6.1-sol', 'gpt-6-luna', 'gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini']
const MAX_CANDIDATES = 5

const S_KEY = 'openai_api_key'
const S_BASE = 'openai_base_url'
const S_MODEL = 'openai_model'
const S_LAST = 'openai_last_test'

/* ------------------------------------------------------------------ */
/* settings helpers                                                    */
/* ------------------------------------------------------------------ */

async function getSetting(db: DB, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>()
  return row?.value ?? null
}

async function putSetting(db: DB, key: string, value: string | null): Promise<void> {
  if (value === null || value === '') {
    await db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run()
  } else {
    await db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(key, value)
      .run()
  }
}

export function normalizeBaseUrl(raw: string): string | null {
  if (!raw) return null
  try {
    const u = new URL(raw)
    const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
    if (u.protocol !== 'https:' && !local) return null
    return (u.origin + u.pathname).replace(/\/+$/, '')
  } catch {
    return null
  }
}

export function maskKey(key: string): string {
  if (key.length <= 10) return '••••••'
  return `${key.slice(0, 3)}…${key.slice(-4)}`
}

/* ------------------------------------------------------------------ */
/* config + status                                                     */
/* ------------------------------------------------------------------ */

export interface AiConfig {
  key: string | null
  baseUrl: string
  model: string | null
  source: 'env' | 'app' | null
}

export async function resolveAiConfig(env: Env): Promise<AiConfig> {
  const db = env.DB
  const [sKey, sBase, sModel] = await Promise.all([getSetting(db, S_KEY), getSetting(db, S_BASE), getSetting(db, S_MODEL)])
  const envKey = (env.OPENAI_API_KEY || '').trim()
  const key = envKey || (sKey || '').trim() || null
  const rawBase = (env.OPENAI_BASE_URL || '').trim() || (sBase || '').trim() || DEFAULT_OPENAI_BASE_URL
  const baseUrl = normalizeBaseUrl(rawBase) ?? DEFAULT_OPENAI_BASE_URL
  const model = (env.OPENAI_MODEL || '').trim() || (sModel || '').trim() || null
  return { key, baseUrl, model, source: envKey ? 'env' : key ? 'app' : null }
}

export interface ConnectionTest {
  ok: boolean
  at: string
  base_url: string
  model?: string
  models?: string[]
  reply?: string
  latency_ms?: number
  status?: number
  error?: string
}

export interface AiStatus {
  configured: boolean
  source: 'env' | 'app' | null
  base_url: string
  model: string | null
  key_hint: string | null
  env_key_present: boolean
  last_test: ConnectionTest | null
}

async function buildStatus(env: Env): Promise<AiStatus> {
  const cfg = await resolveAiConfig(env)
  let last: ConnectionTest | null = null
  try {
    const raw = await getSetting(env.DB, S_LAST)
    if (raw) last = JSON.parse(raw) as ConnectionTest
  } catch {
    /* ignore a corrupt last_test row */
  }
  return {
    configured: !!cfg.key,
    source: cfg.source,
    base_url: cfg.baseUrl,
    model: cfg.model,
    key_hint: cfg.key ? maskKey(cfg.key) : null,
    env_key_present: !!(env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim()),
    last_test: last,
  }
}

async function rememberTest(db: DB, test: ConnectionTest): Promise<void> {
  const compact: ConnectionTest = { ...test, models: test.models?.slice(0, 12) }
  try {
    await putSetting(db, S_LAST, JSON.stringify(compact))
  } catch {
    /* non-fatal */
  }
}

/* ------------------------------------------------------------------ */
/* connection test                                                     */
/* ------------------------------------------------------------------ */

function extractError(json: any, text: string): string {
  const e = json?.error
  if (typeof e === 'string') return e
  if (e && typeof e === 'object') return String(e.message ?? e.code ?? JSON.stringify(e))
  if (typeof json?.detail === 'string') return json.detail
  if (typeof json?.message === 'string') return json.message
  return (text || '').slice(0, 200) || 'Unknown error'
}

function replyText(json: any): string | undefined {
  const c = json?.choices?.[0]?.message?.content
  if (typeof c === 'string') return c.trim()
  if (Array.isArray(c)) return c.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
  return undefined
}

interface ChatAttempt {
  ok: boolean
  status: number
  error?: string
  reply?: string
}

async function chatProbe(baseUrl: string, key: string, model: string): Promise<ChatAttempt> {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: 'You are a connectivity probe. Reply with the single word: pong' },
        { role: 'user', content: 'ping' },
      ],
    }),
    signal: AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    /* not JSON */
  }
  if (res.ok) return { ok: true, status: res.status, reply: replyText(json) }
  return { ok: false, status: res.status, error: extractError(json, text) }
}

/** Pick the most plausible chat model from a /models listing. */
export function pickModel(ids: string[], preferred?: string | null): string | undefined {
  if (preferred && ids.includes(preferred)) return preferred
  const noise = /(embed|tts|whisper|audio|image|realtime|transcri|moderation|dall|sora|search|instruct|computer-use|codex|guard|deep-research)/i
  const pool = ids.filter((id) => !noise.test(id))
  const version = (id: string) => {
    const m = /^(gpt|o)(\d+)/i.exec(id)
    return m ? Number(m[2]) : 0
  }
  const sorted = [...pool].sort((a, b) => {
    const ag = /^gpt/i.test(a) ? 1 : 0
    const bg = /^gpt/i.test(b) ? 1 : 0
    if (ag !== bg) return bg - ag
    if (version(a) !== version(b)) return version(b) - version(a)
    return a.length - b.length
  })
  return sorted[0] ?? ids[0]
}

export async function testConnection(cfg: AiConfig): Promise<ConnectionTest> {
  const at = new Date().toISOString()
  if (!cfg.key) return { ok: false, at, base_url: cfg.baseUrl, error: 'API キーが設定されていません' }
  const t0 = Date.now()

  // 1) Best-effort model discovery. Some gateways (proxies) do not expose /models —
  //    that is fine, the chat probe below is the authoritative check.
  let models: string[] | undefined
  try {
    const r = await fetch(`${cfg.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: AbortSignal.timeout(12000),
    })
    if (r.ok) {
      const j: any = await r.json().catch(() => null)
      const ids = Array.isArray(j?.data) ? j.data.map((m: any) => m?.id).filter((x: unknown): x is string => typeof x === 'string' && x.length > 0) : []
      if (ids.length) models = ids
    }
  } catch {
    /* ignore — fall through to the chat probe */
  }

  const candidates: string[] = []
  const push = (m?: string | null) => {
    if (m && !candidates.includes(m)) candidates.push(m)
  }
  push(cfg.model)
  if (models) push(pickModel(models, cfg.model))
  for (const m of FALLBACK_MODELS) push(m)

  let lastErr = 'Connection failed'
  let lastStatus: number | undefined
  for (const model of candidates.slice(0, MAX_CANDIDATES)) {
    try {
      const r = await chatProbe(cfg.baseUrl, cfg.key, model)
      if (r.ok) {
        return {
          ok: true,
          at,
          base_url: cfg.baseUrl,
          model,
          models: models?.slice(0, 30),
          reply: r.reply,
          latency_ms: Date.now() - t0,
        }
      }
      lastErr = r.error || `HTTP ${r.status}`
      lastStatus = r.status
      if (r.status === 401 || r.status === 403) {
        // Auth problems will not get better with another model.
        return { ok: false, at, base_url: cfg.baseUrl, status: r.status, error: lastErr, latency_ms: Date.now() - t0 }
      }
      if (r.status === 404 || (r.status === 400 && /model/i.test(lastErr))) continue
      return { ok: false, at, base_url: cfg.baseUrl, status: r.status, error: lastErr, latency_ms: Date.now() - t0 }
    } catch (e) {
      lastErr = (e as Error)?.message || String(e)
      lastStatus = undefined
    }
  }
  return { ok: false, at, base_url: cfg.baseUrl, status: lastStatus, error: lastErr, models: models?.slice(0, 30), latency_ms: Date.now() - t0 }
}

/* ------------------------------------------------------------------ */
/* routes: /api/ai/*                                                   */
/* ------------------------------------------------------------------ */

async function readJson(req: Request): Promise<Record<string, any>> {
  try {
    const b = await req.json()
    if (b && typeof b === 'object' && !Array.isArray(b)) return b as Record<string, any>
  } catch {
    /* fall through */
  }
  return {}
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

export function registerAiApi<E extends { Bindings: Env }>(app: Hono<E>): void {
  // Same-origin only: a key must never be changeable (or its status readable) from another site.
  app.use('/ai/*', async (c, next) => {
    const origin = c.req.header('Origin')
    if (origin) {
      let sameHost = false
      try {
        sameHost = new URL(origin).host === new URL(c.req.url).host
      } catch {
        sameHost = false
      }
      if (!sameHost) return c.json({ error: 'Cross-origin requests to /api/ai are not allowed' }, 403)
    }
    await next()
    // Drop the wildcard CORS header the /api/* middleware adds: this surface is for the app itself only.
    c.res.headers.delete('Access-Control-Allow-Origin')
    c.res.headers.delete('Access-Control-Allow-Credentials')
    c.res.headers.set('Cache-Control', 'no-store')
  })

  app.get('/ai/status', async (c) => c.json(await buildStatus(c.env)))

  // Test the given (ephemeral) credentials, or the stored/env configuration when none are given.
  app.post('/ai/test', async (c) => {
    const body = await readJson(c.req.raw)
    const stored = await resolveAiConfig(c.env)
    const ephemeralKey = str(body.api_key)
    const rawBase = str(body.base_url)
    const baseUrl = rawBase ? normalizeBaseUrl(rawBase) : null
    if (rawBase && !baseUrl) return c.json({ error: 'ベース URL は https:// で始まる URL を指定してください' }, 400)
    const model = str(body.model) ?? null
    const cfg: AiConfig = ephemeralKey
      ? { key: ephemeralKey, baseUrl: baseUrl || stored.baseUrl, model, source: 'app' }
      : { key: stored.key, baseUrl: baseUrl || stored.baseUrl, model: model || stored.model, source: stored.source }
    if (!cfg.key) {
      return c.json({ ok: false, error: 'API キーが設定されていません', test: null, status: await buildStatus(c.env) }, 400)
    }
    const test = await testConnection(cfg)
    if (!ephemeralKey) await rememberTest(c.env.DB, test)
    const status = await buildStatus(c.env)
    status.last_test = test
    return c.json({ ok: test.ok, test, status })
  })

  // Save a key entered in the app (after a successful connection test, unless force=true).
  app.post('/ai/key', async (c) => {
    const body = await readJson(c.req.raw)
    const apiKey = str(body.api_key) || ''
    if (!apiKey) return c.json({ error: 'API キーを入力してください' }, 400)
    if (apiKey.length < 8 || apiKey.length > 512 || /\s/.test(apiKey)) {
      return c.json({ error: 'API キーの形式が正しくありません（発行されたキーをそのまま貼り付けてください）' }, 400)
    }
    const rawBase = str(body.base_url)
    const baseUrl = rawBase ? normalizeBaseUrl(rawBase) : null
    if (rawBase && !baseUrl) return c.json({ error: 'ベース URL は https:// で始まる URL を指定してください' }, 400)
    const model = str(body.model) ?? null
    const force = body.force === true

    const current = await resolveAiConfig(c.env)
    const cfg: AiConfig = { key: apiKey, baseUrl: baseUrl || current.baseUrl || DEFAULT_OPENAI_BASE_URL, model, source: 'app' }
    const test = await testConnection(cfg)

    if (!test.ok && !force) {
      const status = await buildStatus(c.env)
      status.last_test = test
      return c.json(
        { error: `接続テストに失敗したため保存しませんでした: ${test.error ?? 'unknown error'}`, saved: false, test, status },
        400,
      )
    }

    await putSetting(c.env.DB, S_KEY, apiKey)
    await putSetting(c.env.DB, S_BASE, baseUrl || '')
    await putSetting(c.env.DB, S_MODEL, model || test.model || '')
    await rememberTest(c.env.DB, test)
    const status = await buildStatus(c.env)
    status.last_test = test
    return c.json({ ok: true, saved: true, test, status })
  })

  // Remove the key + overrides saved in the app (a Worker secret is removed with wrangler / gsk).
  app.delete('/ai/key', async (c) => {
    await putSetting(c.env.DB, S_KEY, null)
    await putSetting(c.env.DB, S_BASE, null)
    await putSetting(c.env.DB, S_MODEL, null)
    await putSetting(c.env.DB, S_LAST, null)
    return c.json({ ok: true, status: await buildStatus(c.env) })
  })
}
