/**
 * Design persistence on Cloudflare D1.
 *
 * Tables (see migrations/0001_init.sql):
 *   designs   — one row per design (doc stored as JSON text, revision counter)
 *   revisions — append-only history used for undo / restore
 *   settings  — key/value pairs (active_design_id)
 */
import type { BufferAttribute } from 'three'
import type { DesignDoc } from '../engine/types'
import { normalizeDoc } from '../engine/doc'
import { evaluateDocument, type EvalResult } from '../engine/geometry'

export interface Env {
  DB: D1Database
  /** Optional Worker secret / .dev.vars value for the ChatGPT (OpenAI) connection. */
  OPENAI_API_KEY?: string
  /** Optional OpenAI-compatible base URL (default https://api.openai.com/v1). */
  OPENAI_BASE_URL?: string
  /** Optional default model id used by the connection test. */
  OPENAI_MODEL?: string
}

export interface DesignMeta {
  id: string
  name: string
  revision: number
  created_at: string
  updated_at: string
}

export interface DesignRow extends DesignMeta {
  doc: DesignDoc
}

export class ConflictError extends Error {}

export function toClientDesign(row: DesignRow) {
  return { id: row.id, name: row.name, revision: row.revision, updated_at: row.updated_at, doc: row.doc }
}

export async function listDesigns(db: D1Database): Promise<DesignMeta[]> {
  const r = await db.prepare('SELECT id, name, revision, created_at, updated_at FROM designs ORDER BY updated_at DESC LIMIT 100').all<DesignMeta>()
  return r.results ?? []
}

export async function getDesignRow(db: D1Database, id: string): Promise<DesignRow | null> {
  const row = await db
    .prepare('SELECT id, name, revision, created_at, updated_at, doc FROM designs WHERE id = ?')
    .bind(id)
    .first<DesignMeta & { doc: string }>()
  if (!row) return null
  let doc: DesignDoc
  try {
    doc = normalizeDoc(JSON.parse(row.doc))
  } catch {
    doc = normalizeDoc({ name: row.name })
  }
  return { id: row.id, name: row.name, revision: row.revision, created_at: row.created_at, updated_at: row.updated_at, doc }
}

/** Find a design by id, then by name, then (no ref) the active design, then the most recently updated one. */
export async function resolveDesign(db: D1Database, ref?: string | null): Promise<DesignRow | null> {
  if (ref && ref.trim()) {
    const r = ref.trim()
    const byId = await getDesignRow(db, r)
    if (byId) return byId
    const byName = await db.prepare('SELECT id FROM designs WHERE name = ? ORDER BY updated_at DESC LIMIT 1').bind(r).first<{ id: string }>()
    if (byName) return getDesignRow(db, byName.id)
    return null
  }
  const activeId = await getActiveDesignId(db)
  if (activeId) {
    const d = await getDesignRow(db, activeId)
    if (d) return d
  }
  const latest = await db.prepare('SELECT id FROM designs ORDER BY updated_at DESC LIMIT 1').first<{ id: string }>()
  if (latest) return getDesignRow(db, latest.id)
  return null
}

export async function getActiveDesignId(db: D1Database): Promise<string | null> {
  const s = await db.prepare("SELECT value FROM settings WHERE key = 'active_design_id'").first<{ value: string }>()
  return s?.value ?? null
}

export async function setActiveDesign(db: D1Database, id: string): Promise<void> {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES ('active_design_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(id)
    .run()
}

export function newDesignId(): string {
  const b = crypto.getRandomValues(new Uint8Array(4))
  return 'd' + Array.from(b)
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('')
}

export async function createDesign(db: D1Database, name: string, input?: unknown): Promise<DesignRow> {
  const doc = normalizeDoc(input ?? { name: name || 'Untitled' })
  if (name && name.trim()) doc.name = name.trim().slice(0, 120)
  const id = newDesignId()
  const now = new Date().toISOString()
  await db
    .prepare('INSERT INTO designs (id, name, doc, revision, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
    .bind(id, doc.name, JSON.stringify(doc), now, now)
    .run()
  await db
    .prepare('INSERT OR REPLACE INTO revisions (design_id, revision, doc, summary, source, created_at) VALUES (?, 0, ?, ?, ?, ?)')
    .bind(id, JSON.stringify(doc), 'Initial design', 'system', now)
    .run()
  await setActiveDesign(db, id)
  return { id, name: doc.name, doc, revision: 0, created_at: now, updated_at: now }
}

export async function saveDesign(
  db: D1Database,
  id: string,
  doc: DesignDoc,
  summary: string,
  source: string,
  expectedRevision?: number,
): Promise<DesignRow> {
  const cur = await getDesignRow(db, id)
  if (!cur) throw new ConflictError(`Design "${id}" not found`)
  if (expectedRevision !== undefined && expectedRevision !== cur.revision) {
    throw new ConflictError(`Revision conflict: expected ${expectedRevision}, current is ${cur.revision}`)
  }
  const nextRev = cur.revision + 1
  const now = new Date().toISOString()
  const res = await db
    .prepare('UPDATE designs SET doc = ?, name = ?, revision = ?, updated_at = ? WHERE id = ? AND revision = ?')
    .bind(JSON.stringify(doc), doc.name, nextRev, now, id, cur.revision)
    .run()
  if (!res.meta || !res.meta.changes) {
    throw new ConflictError(`Revision conflict: the design changed while saving (current revision ${cur.revision})`)
  }
  await db
    .prepare('INSERT OR REPLACE INTO revisions (design_id, revision, doc, summary, source, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, nextRev, JSON.stringify(doc), summary.slice(0, 300), source, now)
    .run()
  await db.prepare('DELETE FROM revisions WHERE design_id = ? AND revision < ?').bind(id, Math.max(0, nextRev - 150)).run()
  return { id, name: doc.name, doc, revision: nextRev, created_at: cur.created_at, updated_at: now }
}

export async function undoDesign(db: D1Database, id: string, steps = 1): Promise<DesignRow> {
  const cur = await getDesignRow(db, id)
  if (!cur) throw new ConflictError(`Design "${id}" not found`)
  const target = Math.max(0, cur.revision - Math.max(1, Math.floor(steps)))
  const row = await db.prepare('SELECT doc FROM revisions WHERE design_id = ? AND revision = ?').bind(id, target).first<{ doc: string }>()
  if (!row) throw new ConflictError(`Revision ${target} is not available (undo buffer was trimmed)`)
  const doc = normalizeDoc(JSON.parse(row.doc))
  return saveDesign(db, id, doc, `Undo to revision ${target}`, 'undo', cur.revision)
}

export function bodiesInError(res: EvalResult): { feature: string; id: string; error: string }[] {
  return res.features.filter((f) => f.status === 'error').map((f) => ({ feature: f.name, id: f.id, error: f.error ?? 'error' }))
}

/** The JSON summary every surface (REST, MCP, UI) shows for a design. */
export function summarize(row: { id: string; name: string; revision: number }, res: EvalResult) {
  return {
    design: { id: row.id, name: row.name, revision: row.revision },
    parameters: Object.keys(res.params).map((k) => ({ name: k, value: Math.round(res.params[k] * 1e6) / 1e6 })),
    parameter_errors: res.parameterErrors,
    timeline: res.features.map((f, i) => ({
      index: i,
      id: f.id,
      name: f.name,
      type: f.type,
      status: f.status,
      ...(f.error ? { error: f.error } : {}),
      ...(f.created && f.created.length ? { created: f.created } : {}),
      ...(f.changed && f.changed.length ? { changed: f.changed } : {}),
      ...(f.removed && f.removed.length ? { removed: f.removed } : {}),
    })),
    bodies: res.metrics.map((m) => ({
      name: m.name,
      volume_mm3: m.volume_mm3,
      area_mm2: m.area_mm2,
      triangles: m.triangles,
      watertight: m.watertight,
      bbox: m.bbox,
      center_of_mass: m.center_of_mass,
      color: m.color,
      feature: m.feature,
    })),
    total: res.total,
  }
}

const fnum = (n: number) => (Math.round(n * 1e4) / 1e4).toString()

/** ASCII STL of all bodies (or one body). */
export function exportStl(res: EvalResult, bodyFilter?: string | null): { text: string; triangles: number; bodies: string[] } {
  const bodies = bodyFilter ? res.bodies.filter((b) => b.name === bodyFilter) : res.bodies
  if (bodyFilter && bodies.length === 0) throw new Error(`Body "${bodyFilter}" not found`)
  if (bodies.length === 0) throw new Error('There is no body to export')
  const out: string[] = []
  let triangles = 0
  for (const body of bodies) {
    const safe = body.name.replace(/[^A-Za-z0-9_-]+/g, '_')
    out.push(`solid ${safe}`)
    const pos = body.geometry.getAttribute('position') as BufferAttribute
    const idx = body.geometry.getIndex()
    const count = idx ? idx.count : pos.count
    for (let i = 0; i + 2 < count; i += 3) {
      const i0 = idx ? idx.getX(i) : i
      const i1 = idx ? idx.getX(i + 1) : i + 1
      const i2 = idx ? idx.getX(i + 2) : i + 2
      const ax = pos.getX(i0),
        ay = pos.getY(i0),
        az = pos.getZ(i0)
      const bx = pos.getX(i1),
        by = pos.getY(i1),
        bz = pos.getZ(i1)
      const cx = pos.getX(i2),
        cy = pos.getY(i2),
        cz = pos.getZ(i2)
      const ux = bx - ax,
        uy = by - ay,
        uz = bz - az
      const vx = cx - ax,
        vy = cy - ay,
        vz = cz - az
      let nx = uy * vz - uz * vy
      let ny = uz * vx - ux * vz
      let nz = ux * vy - uy * vx
      const len = Math.hypot(nx, ny, nz) || 1
      nx /= len
      ny /= len
      nz /= len
      out.push(
        `  facet normal ${fnum(nx)} ${fnum(ny)} ${fnum(nz)}`,
        '    outer loop',
        `      vertex ${fnum(ax)} ${fnum(ay)} ${fnum(az)}`,
        `      vertex ${fnum(bx)} ${fnum(by)} ${fnum(bz)}`,
        `      vertex ${fnum(cx)} ${fnum(cy)} ${fnum(cz)}`,
        '    endloop',
        '  endfacet',
      )
      triangles++
      if (triangles > 400000) throw new Error('Model is too large for a text STL export (over 400,000 triangles)')
    }
    out.push(`endsolid ${safe}`)
  }
  return { text: out.join('\n') + '\n', triangles, bodies: bodies.map((b) => b.name) }
}

export { evaluateDocument }
