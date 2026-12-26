/**
 * SolidCraft Web — REST API (used by the browser UI).
 */
import type { Hono } from 'hono'
import { CommandError, runCommand } from '../engine/commands'
import { evaluateDocument, disposeResult } from '../engine/geometry'
import { registerAiApi } from './ai'
import { registerChatApi } from './chat'
import {
  ConflictError,
  createDesign,
  exportStl,
  getActiveDesignId,
  getDesignRow,
  listDesigns,
  resolveDesign,
  saveDesign,
  setActiveDesign,
  summarize,
  toClientDesign,
  undoDesign,
  type Env,
} from './store'
import type { DesignDoc } from '../engine/types'

type AppEnv = { Bindings: Env & { ASSETS?: Fetcher } }

async function readJson<T = Record<string, any>>(req: Request): Promise<T> {
  try {
    const b = await req.json()
    if (b && typeof b === 'object') return b as T
  } catch {
    /* fallthrough */
  }
  return {} as T
}

export function registerApi(app: Hono<AppEnv>): void {
  app.get('/health', (c) => c.json({ ok: true, service: 'solidcraft-web', time: new Date().toISOString() }))

  // ChatGPT (OpenAI) API key settings + connection test → /api/ai/*
  registerAiApi(app)
  // In-app AI chat (ChatGPT) that drives the CAD model via the MCP tools → /api/ai/chat
  registerChatApi(app)

  app.get('/designs', async (c) => {
    const designs = await listDesigns(c.env.DB)
    const active = await getActiveDesignId(c.env.DB)
    return c.json({ designs, active: active ?? designs[0]?.id ?? null })
  })

  app.post('/designs', async (c) => {
    const body = await readJson(c.req.raw)
    const row = await createDesign(c.env.DB, typeof body.name === 'string' ? body.name : '', body.doc)
    return c.json({ design: toClientDesign(row), doc: row.doc }, 201)
  })

  // Active design (creates an empty one on first use)
  app.get('/designs/active', async (c) => {
    let row = await resolveDesign(c.env.DB, null)
    if (!row) row = await createDesign(c.env.DB, 'Part 1')
    else await setActiveDesign(c.env.DB, row.id)
    return c.json({ design: toClientDesign(row), doc: row.doc, active: true })
  })

  app.get('/designs/:id', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: `Design "${c.req.param('id')}" not found` }, 404)
    if (c.req.query('meta') === '1') {
      return c.json({ design: { id: row.id, name: row.name, revision: row.revision, updated_at: row.updated_at } })
    }
    return c.json({ design: toClientDesign(row), doc: row.doc })
  })

  app.post('/designs/:id/activate', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: 'Design not found' }, 404)
    await setActiveDesign(c.env.DB, row.id)
    return c.json({ design: toClientDesign(row), doc: row.doc, active: true })
  })

  app.put('/designs/:id', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: 'Design not found' }, 404)
    const body = await readJson(c.req.raw)
    if (!body.doc || typeof body.doc !== 'object') return c.json({ error: 'doc is required' }, 400)
    try {
      const saved = await saveDesign(c.env.DB, row.id, body.doc as DesignDoc, typeof body.summary === 'string' ? body.summary : 'Save', 'web', typeof body.base_revision === 'number' ? body.base_revision : undefined)
      return c.json({ design: toClientDesign(saved), doc: saved.doc })
    } catch (e) {
      if (e instanceof ConflictError) return c.json({ error: e.message }, 409)
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.post('/designs/:id/commands', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: `Design "${c.req.param('id')}" not found` }, 404)
    const body = await readJson(c.req.raw)
    const command = typeof body.command === 'string' ? body.command : ''
    if (!command) return c.json({ error: 'command is required' }, 400)
    if (command === 'document.inspect' || command === 'inspect.measure') {
      const res = evaluateDocument(row.doc)
      try {
        return c.json({ ok: true, readOnly: true, design: toClientDesign(row), doc: row.doc, summary: summarize(row, res), totals: res.total })
      } finally {
        disposeResult(res)
      }
    }
    let outcome
    try {
      outcome = runCommand(row.doc, command, body.params ?? {})
    } catch (e) {
      if (e instanceof CommandError) return c.json({ error: e.message }, 400)
      return c.json({ error: (e as Error).message }, 500)
    }
    const res = evaluateDocument(outcome.doc)
    try {
      const newFeature = outcome.featureId ? res.features.find((f) => f.id === outcome.featureId) : undefined
      if (newFeature && newFeature.status === 'error') {
        return c.json({ error: newFeature.error ?? 'Feature failed', feature: { id: newFeature.id, name: newFeature.name } }, 400)
      }
      const saved = await saveDesign(c.env.DB, row.id, outcome.doc, `${command}: ${outcome.summary}`, 'web')
      const client = toClientDesign(saved)
      let summary
      try {
        summary = summarize(saved, res)
      } catch {
        summary = undefined
      }
      return c.json({
        ok: true,
        design: client,
        doc: saved.doc,
        summary: outcome.summary,
        feature: outcome.result.feature ?? null,
        errors: summary?.timeline.filter((t) => t.status === 'error') ?? [],
        totals: res.total,
        bodies: summary?.bodies ?? [],
      })
    } finally {
      disposeResult(res)
    }
  })

  app.post('/designs/:id/undo', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: 'Design not found' }, 404)
    const body = await readJson(c.req.raw)
    const steps = Number.isFinite(Number(body.steps)) ? Math.max(1, Math.floor(Number(body.steps))) : 1
    try {
      const saved = await undoDesign(c.env.DB, row.id, steps)
      return c.json({ ok: true, design: toClientDesign(saved), doc: saved.doc })
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    }
  })

  app.get('/designs/:id/summary', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: 'Design not found' }, 404)
    const res = evaluateDocument(row.doc)
    try {
      return c.json(summarize(row, res))
    } finally {
      disposeResult(res)
    }
  })

  app.get('/designs/:id/export.stl', async (c) => {
    const row = await getDesignRow(c.env.DB, c.req.param('id'))
    if (!row) return c.json({ error: 'Design not found' }, 404)
    const res = evaluateDocument(row.doc)
    try {
      const body = c.req.query('body') || null
      const out = exportStl(res, body)
      const filename = `${(row.name || 'design').replace(/[^A-Za-z0-9_-]+/g, '_')}.stl`
      return new Response(out.text, {
        headers: {
          'Content-Type': 'model/stl',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'X-STL-Triangles': String(out.triangles),
          'Cache-Control': 'no-store',
        },
      })
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400)
    } finally {
      disposeResult(res)
    }
  })
}
