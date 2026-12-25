/**
 * Design document validation / normalization and helpers.
 */
import type { DesignDoc, Feature, NumExpr, Parameter, Vec2, Vec3 } from './types'
import { emptyDoc } from './types'

export class DocError extends Error {}

export const FEATURE_TYPES = ['box', 'cylinder', 'cone', 'sphere', 'torus', 'prism', 'polygon', 'combine'] as const
export const OPERATIONS = ['new', 'add', 'subtract', 'intersect'] as const

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export function isNumExpr(v: unknown): v is NumExpr {
  return typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && v.trim().length > 0 && v.length <= 200
}

export function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  return Math.random().toString(36).slice(2, 18).padEnd(16, '0')
}

function parseVec3(v: unknown, what: string): Vec3 {
  if (!Array.isArray(v) || v.length !== 3) throw new DocError(`${what} must be [x, y, z]`)
  const out = v.map((x) => {
    if (!isNumExpr(x)) throw new DocError(`${what} entries must be numbers or expression strings`)
    return x
  })
  return out as Vec3
}

function parseVec2(v: unknown, what: string): Vec2 {
  if (!Array.isArray(v) || v.length !== 2) throw new DocError(`${what} must be [x, y]`)
  const out = v.map((x) => {
    if (!isNumExpr(x)) throw new DocError(`${what} entries must be numbers or expression strings`)
    return x
  })
  return out as Vec2
}

function reqExpr(v: unknown, what: string): NumExpr {
  if (!isNumExpr(v)) throw new DocError(`${what} must be a number or an expression string`)
  return v
}

function optExpr(v: unknown, what: string): NumExpr | undefined {
  if (v === undefined || v === null) return undefined
  return reqExpr(v, what)
}

const AXES = new Set(['x', 'y', 'z'])

/**
 * Validate and normalize a feature object. Unknown keys are dropped.
 * `id` / `name` are filled in when missing.
 */
export function normalizeFeature(input: unknown, index: number): Feature {
  if (!input || typeof input !== 'object') throw new DocError(`features[${index}] must be an object`)
  const f = input as Record<string, unknown>
  const type = f.type
  if (typeof type !== 'string' || !(FEATURE_TYPES as readonly string[]).includes(type)) {
    throw new DocError(`features[${index}].type must be one of ${FEATURE_TYPES.join(', ')}`)
  }
  const base: Record<string, unknown> = { type }
  base.id = typeof f.id === 'string' && ID_RE.test(f.id) ? f.id : newId()
  base.name = typeof f.name === 'string' && f.name.trim() ? f.name.trim().slice(0, 80) : type[0].toUpperCase() + type.slice(1) + (index + 1)
  if (f.operation !== undefined) {
    if (typeof f.operation !== 'string' || !(OPERATIONS as readonly string[]).includes(f.operation)) {
      throw new DocError(`features[${index}].operation must be one of ${OPERATIONS.join(', ')}`)
    }
    base.operation = f.operation
  }
  if (f.body_name !== undefined) {
    if (typeof f.body_name !== 'string' || !f.body_name.trim()) throw new DocError(`features[${index}].body_name must be a non-empty string`)
    base.body_name = f.body_name.trim().slice(0, 80)
  }
  if (f.targets !== undefined) {
    if (!Array.isArray(f.targets) || f.targets.some((t) => typeof t !== 'string')) throw new DocError(`features[${index}].targets must be an array of body names`)
    base.targets = (f.targets as string[]).map((t) => t.slice(0, 80))
  }
  if (f.suppressed !== undefined) base.suppressed = Boolean(f.suppressed)
  if (f.color !== undefined) {
    if (typeof f.color !== 'string' || !/^#[0-9a-fA-F]{3,8}$/.test(f.color)) throw new DocError(`features[${index}].color must be a hex colour like "#4f8ef7"`)
    base.color = f.color
  }

  const axis = (v: unknown): 'x' | 'y' | 'z' | undefined => {
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string' || !AXES.has(v)) throw new DocError(`features[${index}].axis must be 'x', 'y' or 'z'`)
    return v as 'x' | 'y' | 'z'
  }

  switch (type) {
    case 'box':
      base.length = reqExpr(f.length, `features[${index}].length`)
      base.width = reqExpr(f.width, `features[${index}].width`)
      base.height = reqExpr(f.height, `features[${index}].height`)
      if (f.corner !== undefined) base.corner = parseVec3(f.corner, `features[${index}].corner`)
      break
    case 'cylinder':
      base.radius = reqExpr(f.radius, `features[${index}].radius`)
      base.height = reqExpr(f.height, `features[${index}].height`)
      if (f.center !== undefined) base.center = parseVec3(f.center, `features[${index}].center`)
      if (axis(f.axis)) base.axis = axis(f.axis)
      break
    case 'cone':
      base.radius = reqExpr(f.radius, `features[${index}].radius`)
      if (f.radius_top !== undefined) base.radius_top = optExpr(f.radius_top, `features[${index}].radius_top`)
      base.height = reqExpr(f.height, `features[${index}].height`)
      if (f.center !== undefined) base.center = parseVec3(f.center, `features[${index}].center`)
      if (axis(f.axis)) base.axis = axis(f.axis)
      break
    case 'sphere':
      base.radius = reqExpr(f.radius, `features[${index}].radius`)
      if (f.center !== undefined) base.center = parseVec3(f.center, `features[${index}].center`)
      break
    case 'torus':
      base.radius = reqExpr(f.radius, `features[${index}].radius`)
      base.tube = reqExpr(f.tube, `features[${index}].tube`)
      if (f.center !== undefined) base.center = parseVec3(f.center, `features[${index}].center`)
      if (axis(f.axis)) base.axis = axis(f.axis)
      break
    case 'prism':
      base.sides = reqExpr(f.sides, `features[${index}].sides`)
      base.radius = reqExpr(f.radius, `features[${index}].radius`)
      base.height = reqExpr(f.height, `features[${index}].height`)
      if (f.center !== undefined) base.center = parseVec3(f.center, `features[${index}].center`)
      if (axis(f.axis)) base.axis = axis(f.axis)
      break
    case 'polygon': {
      if (!Array.isArray(f.points) || f.points.length < 3) throw new DocError(`features[${index}].points must be an array of at least 3 [x, y] points`)
      if (f.points.length > 200) throw new DocError(`features[${index}].points has too many vertices (max 200)`)
      base.points = f.points.map((p, i) => parseVec2(p, `features[${index}].points[${i}]`))
      base.depth = reqExpr(f.depth, `features[${index}].depth`)
      if (f.z !== undefined) base.z = optExpr(f.z, `features[${index}].z`)
      if (f.holes !== undefined) {
        if (!Array.isArray(f.holes)) throw new DocError(`features[${index}].holes must be an array`)
        base.holes = f.holes.map((h, hi) => {
          const hh = h as Record<string, unknown>
          if (!hh || typeof hh !== 'object') throw new DocError(`features[${index}].holes[${hi}] must be an object`)
          if (hh.type === 'circle') {
            return { type: 'circle', center: parseVec2(hh.center, `features[${index}].holes[${hi}].center`), radius: reqExpr(hh.radius, `features[${index}].holes[${hi}].radius`) }
          }
          if (hh.type === 'polygon') {
            if (!Array.isArray(hh.points) || hh.points.length < 3) throw new DocError(`features[${index}].holes[${hi}].points must have at least 3 points`)
            return { type: 'polygon', points: hh.points.map((p, i) => parseVec2(p, `features[${index}].holes[${hi}].points[${i}]`)) }
          }
          throw new DocError(`features[${index}].holes[${hi}].type must be 'circle' or 'polygon'`)
        })
      }
      break
    }
    case 'combine': {
      if (typeof f.tool !== 'string' || !f.tool.trim()) throw new DocError(`features[${index}].tool must be a body name`)
      base.tool = f.tool.trim().slice(0, 80)
      if (f.operation === undefined) base.operation = 'subtract'
      if (f.consume_tool !== undefined) base.consume_tool = Boolean(f.consume_tool)
      break
    }
  }
  return base as unknown as Feature
}

export function normalizeDoc(input: unknown): DesignDoc {
  if (!input || typeof input !== 'object') throw new DocError('Document must be an object')
  const d = input as Record<string, unknown>
  const out = emptyDoc(typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 120) : 'Untitled')
  if (d.parameters !== undefined) {
    if (!Array.isArray(d.parameters)) throw new DocError('parameters must be an array')
    if (d.parameters.length > 200) throw new DocError('Too many parameters (max 200)')
    const seen = new Set<string>()
    out.parameters = d.parameters.map((p, i) => {
      const pp = p as Record<string, unknown>
      if (!pp || typeof pp !== 'object') throw new DocError(`parameters[${i}] must be an object`)
      if (typeof pp.name !== 'string' || !NAME_RE.test(pp.name)) throw new DocError(`parameters[${i}].name must be an identifier (letters, digits, _)`)
      if (seen.has(pp.name)) throw new DocError(`Duplicate parameter "${pp.name}"`)
      seen.add(pp.name)
      if (pp.value === undefined) throw new DocError(`parameters[${i}].value is required`)
      const param: Parameter = { name: pp.name, value: reqExpr(pp.value, `parameters[${i}].value`) }
      if (typeof pp.comment === 'string') param.comment = pp.comment.slice(0, 200)
      return param
    })
  }
  if (d.features !== undefined) {
    if (!Array.isArray(d.features)) throw new DocError('features must be an array')
    if (d.features.length > 160) throw new DocError('Too many features (max 160)')
    const ids = new Set<string>()
    out.features = d.features.map((f, i) => {
      const nf = normalizeFeature(f, i)
      while (ids.has(nf.id)) nf.id = newId()
      ids.add(nf.id)
      return nf
    })
  }
  return out
}

export function findFeature(doc: DesignDoc, ref: string): Feature | undefined {
  const r = ref.trim()
  return doc.features.find((f) => f.id === r) || doc.features.find((f) => f.name === r)
}

/** Deep clone via JSON (documents are plain JSON data). */
export function cloneDoc(doc: DesignDoc): DesignDoc {
  return JSON.parse(JSON.stringify(doc)) as DesignDoc
}
