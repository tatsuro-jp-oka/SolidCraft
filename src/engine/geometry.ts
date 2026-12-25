/**
 * SolidCraft Web — geometry engine.
 *
 * Turns a parametric feature timeline (DesignDoc) into meshes by:
 *   1. resolving parameter expressions,
 *   2. building a THREE.BufferGeometry for each feature,
 *   3. combining them with CSG (three-bvh-csg) into named bodies,
 *   4. computing volume / area / bbox / centre of mass for every body.
 *
 * Runs unchanged in the Cloudflare Worker (MCP tools, export) and in the browser
 * (the viewport evaluates the same document locally for instant feedback).
 */
import * as THREE from 'three'
import { Brush, Evaluator, ADDITION, SUBTRACTION, INTERSECTION } from 'three-bvh-csg'
import type { Axis, DesignDoc, Feature, NumExpr, Vec2, Vec3 } from './types'
import { BODY_COLORS } from './types'
import { evalExpr, resolveParameters } from './expr'

export class GeometryError extends Error {}

export interface BodyState {
  name: string
  color: string
  geometry: THREE.BufferGeometry
  /** id of the feature that first created this body */
  createdBy: string
}

export type FeatureStatus = 'ok' | 'error' | 'suppressed' | 'skipped'

export interface FeatureEval {
  id: string
  name: string
  type: string
  status: FeatureStatus
  error?: string
  /** bodies this feature created, changed or removed */
  created?: string[]
  changed?: string[]
  removed?: string[]
  ms?: number
}

export interface BBox {
  min: [number, number, number]
  max: [number, number, number]
}

export interface BodyMetrics {
  name: string
  color: string
  volume_mm3: number
  area_mm2: number
  triangles: number
  vertices: number
  bbox: BBox
  center_of_mass: [number, number, number]
  watertight: boolean
  feature: string
}

export interface EvalResult {
  bodies: BodyState[]
  metrics: BodyMetrics[]
  features: FeatureEval[]
  params: Record<string, number>
  parameterErrors: { name: string; error: string }[]
  total: {
    bodies: number
    volume_mm3: number
    area_mm2: number
    triangles: number
    bbox: BBox | null
  }
}

/** Hard limits so a single request cannot blow the Workers CPU / memory budget. */
export const LIMITS = {
  maxFeatures: 160,
  maxSegments: 96,
  maxTriangles: 250000,
}

const evaluator = new Evaluator()
evaluator.attributes = ['position', 'normal']
evaluator.useGroups = false

function r3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function num(v: NumExpr | undefined, params: Record<string, number>, what: string, dflt?: number): number {
  if (v === undefined || v === null) {
    if (dflt !== undefined) return dflt
    throw new GeometryError(`Missing value for ${what}`)
  }
  try {
    const n = evalExpr(v, params)
    if (!Number.isFinite(n)) throw new GeometryError(`${what} is not a finite number`)
    return n
  } catch (e) {
    throw new GeometryError(`${what}: ${(e as Error).message}`)
  }
}

function vec(v: Vec3 | undefined, params: Record<string, number>, what: string, dflt: [number, number, number]): [number, number, number] {
  if (!v) return dflt
  if (!Array.isArray(v) || v.length !== 3) throw new GeometryError(`${what} must be [x, y, z]`)
  return [num(v[0], params, `${what}[0]`), num(v[1], params, `${what}[1]`), num(v[2], params, `${what}[2]`)]
}

function vec2(v: Vec2, params: Record<string, number>, what: string): [number, number] {
  if (!Array.isArray(v) || v.length !== 2) throw new GeometryError(`${what} must be [x, y]`)
  return [num(v[0], params, `${what}[0]`), num(v[1], params, `${what}[1]`)]
}

function stripGeo(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  geo.deleteAttribute('uv')
  geo.deleteAttribute('color')
  if (!geo.getAttribute('normal')) geo.computeVertexNormals()
  return geo
}

/** Rotate a geometry that spans z ∈ [0, height] onto +axis and move its base to `center`. */
function orient(geo: THREE.BufferGeometry, axis: Axis, center: [number, number, number]): THREE.BufferGeometry {
  if (axis === 'x') geo.rotateY(Math.PI / 2)
  else if (axis === 'y') geo.rotateX(-Math.PI / 2)
  geo.translate(center[0], center[1], center[2])
  return geo
}

/** Build a cylinder-family geometry spanning z ∈ [0, height], centred on the z axis in xy. */
function alongZ(rTop: number, rBottom: number, height: number, segments: number): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(rTop, rBottom, height, segments, 1, false)
  geo.rotateX(Math.PI / 2) // +Y axis -> +Z axis
  geo.translate(0, 0, height / 2)
  return geo
}

function clampSegments(n: number): number {
  return Math.max(8, Math.min(LIMITS.maxSegments, Math.round(n)))
}

/**
 * Build the local (world-space) tool geometry for one feature.
 * Throws GeometryError with a readable message when parameters are invalid.
 */
export function buildFeatureGeometry(feature: Feature, params: Record<string, number>): THREE.BufferGeometry {
  switch (feature.type) {
    case 'box': {
      const l = num(feature.length, params, 'length')
      const w = num(feature.width, params, 'width')
      const h = num(feature.height, params, 'height')
      if (!(l > 0) || !(w > 0) || !(h > 0)) throw new GeometryError('length, width and height must be > 0')
      if (l > 1e5 || w > 1e5 || h > 1e5) throw new GeometryError('box dimensions are too large')
      const c = vec(feature.corner, params, 'corner', [0, 0, 0])
      const geo = new THREE.BoxGeometry(l, w, h)
      geo.translate(c[0] + l / 2, c[1] + w / 2, c[2] + h / 2)
      return stripGeo(geo)
    }
    case 'cylinder': {
      const r = num(feature.radius, params, 'radius')
      const h = num(feature.height, params, 'height')
      if (!(r > 0) || !(h > 0)) throw new GeometryError('radius and height must be > 0')
      const c = vec(feature.center, params, 'center', [0, 0, 0])
      const geo = alongZ(r, r, h, clampSegments(64))
      return stripGeo(orient(geo, feature.axis ?? 'z', c))
    }
    case 'cone': {
      const r = num(feature.radius, params, 'radius')
      const rt = num(feature.radius_top, params, 'radius_top', 0)
      const h = num(feature.height, params, 'height')
      if (r < 0 || rt < 0 || !(h > 0) || (r === 0 && rt === 0)) throw new GeometryError('radius/radius_top must be >= 0 and height > 0 (not both radii 0)')
      const c = vec(feature.center, params, 'center', [0, 0, 0])
      const geo = alongZ(rt, r, h, clampSegments(64))
      return stripGeo(orient(geo, feature.axis ?? 'z', c))
    }
    case 'sphere': {
      const r = num(feature.radius, params, 'radius')
      if (!(r > 0)) throw new GeometryError('radius must be > 0')
      const c = vec(feature.center, params, 'center', [0, 0, 0])
      const geo = new THREE.SphereGeometry(r, 48, 24)
      geo.translate(c[0], c[1], c[2])
      return stripGeo(geo)
    }
    case 'torus': {
      const r = num(feature.radius, params, 'radius')
      const t = num(feature.tube, params, 'tube')
      if (!(r > 0) || !(t > 0) || !(r > t)) throw new GeometryError('torus needs radius > tube > 0')
      const c = vec(feature.center, params, 'center', [0, 0, 0])
      const geo = new THREE.TorusGeometry(r, t, 24, 64)
      const axis = feature.axis ?? 'z'
      if (axis === 'x') geo.rotateY(Math.PI / 2)
      else if (axis === 'y') geo.rotateX(Math.PI / 2)
      geo.translate(c[0], c[1], c[2])
      return stripGeo(geo)
    }
    case 'prism': {
      const sides = num(feature.sides, params, 'sides')
      if (!Number.isInteger(sides) || sides < 3 || sides > 64) throw new GeometryError('sides must be an integer between 3 and 64')
      const r = num(feature.radius, params, 'radius')
      const h = num(feature.height, params, 'height')
      if (!(r > 0) || !(h > 0)) throw new GeometryError('radius and height must be > 0')
      const c = vec(feature.center, params, 'center', [0, 0, 0])
      const geo = alongZ(r, r, h, sides)
      const flat = geo.toNonIndexed()
      flat.deleteAttribute('uv')
      flat.computeVertexNormals()
      return stripGeo(orient(flat, feature.axis ?? 'z', c))
    }
    case 'polygon': {
      if (!Array.isArray(feature.points) || feature.points.length < 3) throw new GeometryError('points must contain at least 3 [x, y] vertices')
      const depth = num(feature.depth, params, 'depth')
      const z = num(feature.z, params, 'z', 0)
      if (!(depth > 0)) throw new GeometryError('depth must be > 0')
      const shape = new THREE.Shape()
      feature.points.forEach((p, i) => {
        const [x, y] = vec2(p, params, `points[${i}]`)
        if (i === 0) shape.moveTo(x, y)
        else shape.lineTo(x, y)
      })
      shape.closePath()
      for (const [hi, hole] of (feature.holes ?? []).entries()) {
        const path = new THREE.Path()
        if (hole.type === 'circle') {
          const [cx, cy] = vec2(hole.center, params, `holes[${hi}].center`)
          const hr = num(hole.radius, params, `holes[${hi}].radius`)
          if (!(hr > 0)) throw new GeometryError(`holes[${hi}].radius must be > 0`)
          path.absarc(cx, cy, hr, 0, Math.PI * 2, true)
        } else if (hole.type === 'polygon') {
          if (!Array.isArray(hole.points) || hole.points.length < 3) throw new GeometryError(`holes[${hi}].points needs at least 3 vertices`)
          hole.points.forEach((p, i) => {
            const [x, y] = vec2(p, params, `holes[${hi}].points[${i}]`)
            if (i === 0) path.moveTo(x, y)
            else path.lineTo(x, y)
          })
          path.closePath()
        } else {
          throw new GeometryError(`holes[${hi}] must be {type:'circle'} or {type:'polygon'}`)
        }
        shape.holes.push(path)
      }
      const geo = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: 24, steps: 1 })
      geo.translate(0, 0, z)
      geo.deleteAttribute('uv')
      if (!geo.getAttribute('normal')) geo.computeVertexNormals()
      return geo
    }
    default:
      throw new GeometryError(`Unknown feature type "${(feature as Feature).type}"`)
  }
}

function csgOp(a: THREE.BufferGeometry, b: THREE.BufferGeometry, op: 'add' | 'subtract' | 'intersect'): THREE.BufferGeometry {
  const brushA = new Brush(a)
  brushA.updateMatrixWorld()
  const brushB = new Brush(b)
  brushB.updateMatrixWorld()
  const code = op === 'add' ? ADDITION : op === 'subtract' ? SUBTRACTION : INTERSECTION
  try {
    const res = evaluator.evaluate(brushA, brushB, code)
    return res.geometry
  } catch (e) {
    throw new GeometryError(`CSG ${op} failed: ${(e as Error).message}`)
  }
}

function triCount(geo: THREE.BufferGeometry): number {
  const idx = geo.getIndex()
  const pos = geo.getAttribute('position')
  if (!pos) return 0
  return Math.floor((idx ? idx.count : pos.count) / 3)
}

/** Compute volume, surface area, bounding box, centre of mass and watertightness. */
export function computeMetrics(geo: THREE.BufferGeometry): Omit<BodyMetrics, 'name' | 'color' | 'feature'> {
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const idx = geo.getIndex()
  const count = idx ? idx.count : pos.count
  let volume = 0
  let area = 0
  let cx = 0
  let cy = 0
  let cz = 0
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  const ax = new THREE.Vector3()
  const bx = new THREE.Vector3()
  const cxv = new THREE.Vector3()
  const cross = new THREE.Vector3()

  for (let i = 0; i < count; i += 3) {
    const i0 = idx ? idx.getX(i) : i
    const i1 = idx ? idx.getX(i + 1) : i + 1
    const i2 = idx ? idx.getX(i + 2) : i + 2
    ax.fromBufferAttribute(pos, i0)
    bx.fromBufferAttribute(pos, i1)
    cxv.fromBufferAttribute(pos, i2)
    for (const p of [ax, bx, cxv]) {
      if (p.x < min[0]) min[0] = p.x
      if (p.y < min[1]) min[1] = p.y
      if (p.z < min[2]) min[2] = p.z
      if (p.x > max[0]) max[0] = p.x
      if (p.y > max[1]) max[1] = p.y
      if (p.z > max[2]) max[2] = p.z
    }
    const tet = ax.dot(cross.crossVectors(bx, cxv)) / 6
    volume += tet
    cx += tet * ((ax.x + bx.x + cxv.x) / 4)
    cy += tet * ((ax.y + bx.y + cxv.y) / 4)
    cz += tet * ((ax.z + bx.z + cxv.z) / 4)
    area += cross.crossVectors(bx.clone().sub(ax), cxv.clone().sub(ax)).length() / 2
  }

  if (volume < 0) {
    volume = -volume
    cx = -cx
    cy = -cy
    cz = -cz
  }
  if (volume > 1e-9) {
    cx /= volume
    cy /= volume
    cz /= volume
  } else {
    cx = (min[0] + max[0]) / 2
    cy = (min[1] + max[1]) / 2
    cz = (min[2] + max[2]) / 2
  }

  return {
    volume_mm3: r3(volume),
    area_mm2: r3(area),
    triangles: Math.floor(count / 3),
    vertices: pos.count,
    bbox: { min: [r3(min[0]), r3(min[1]), r3(min[2])], max: [r3(max[0]), r3(max[1]), r3(max[2])] },
    center_of_mass: [r3(cx), r3(cy), r3(cz)],
    watertight: triCount(geo) <= 60000 ? isWatertight(pos, idx, count) : false,
  }
}

/** Edge-manifoldness check: every undirected edge appears exactly twice (within 1e-3 mm). */
function isWatertight(pos: THREE.BufferAttribute, idx: THREE.BufferAttribute | null, count: number): boolean {
  const vk = (i: number) => {
    const x = Math.round(pos.getX(i) * 1000)
    const y = Math.round(pos.getY(i) * 1000)
    const z = Math.round(pos.getZ(i) * 1000)
    return `${x},${y},${z}`
  }
  const edges = new Map<string, number>()
  for (let i = 0; i < count; i += 3) {
    const a = vk(idx ? idx.getX(i) : i)
    const b = vk(idx ? idx.getX(i + 1) : i + 1)
    const c = vk(idx ? idx.getX(i + 2) : i + 2)
    for (const [p, q] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      if (p === q) continue
      const key = p < q ? `${p}|${q}` : `${q}|${p}`
      edges.set(key, (edges.get(key) ?? 0) + 1)
    }
  }
  for (const n of edges.values()) if (n !== 2) return false
  return true
}

function nextColor(index: number): string {
  return BODY_COLORS[index % BODY_COLORS.length]
}

/**
 * Evaluate a design document into CSG bodies.
 * Invalid features are reported in `features` with status 'error' and skipped.
 */
export function evaluateDocument(doc: DesignDoc, opts: { stopOnError?: boolean } = {}): EvalResult {
  evaluator.reset()

  const parameterErrors: { name: string; error: string }[] = []
  let params: Record<string, number> = {}
  try {
    params = resolveParameters(doc.parameters ?? [])
  } catch (e) {
    // Resolve one by one so a single bad parameter does not hide the others.
    const resolved: Record<string, number> = {}
    for (const p of doc.parameters ?? []) {
      try {
        resolved[p.name] = evalExpr(p.value, resolved)
      } catch (err) {
        parameterErrors.push({ name: p.name, error: (err as Error).message })
      }
    }
    params = resolved
  }

  const features = doc.features ?? []
  if (features.length > LIMITS.maxFeatures) {
    throw new GeometryError(`Design has ${features.length} features; the limit is ${LIMITS.maxFeatures}`)
  }

  const bodies = new Map<string, BodyState>()
  const results: FeatureEval[] = []
  let colorIndex = 0

  for (const f of features) {
    const t0 = performance.now()
    const res: FeatureEval = { id: f.id, name: f.name, type: f.type, status: 'ok' }
    results.push(res)
    if (f.suppressed) {
      res.status = 'suppressed'
      continue
    }
    try {
      let toolGeo: THREE.BufferGeometry | null = null
      if (f.type === 'combine') {
        // combine consumes another existing body as the tool
        const toolName = f.tool
        const tool = bodies.get(toolName)
        if (!tool) throw new GeometryError(`Tool body "${toolName}" not found`)
        toolGeo = tool.geometry
      } else {
        toolGeo = buildFeatureGeometry(f, params)
      }

      let op: 'new' | 'add' | 'subtract' | 'intersect' = f.operation ?? 'new'
      if (f.type === 'combine') op = f.operation === 'new' ? 'add' : (f.operation ?? 'add')

      if (op === 'new') {
        let name: string
        if (f.type === 'combine') {
          throw new GeometryError('solid.combine needs operation add, subtract or intersect (not new)')
        }
        name = (f as any).body_name || f.name
        if (!name) name = `${f.type[0].toUpperCase()}${f.type.slice(1)}${bodies.size + 1}`
        if (bodies.has(name)) throw new GeometryError(`Body "${name}" already exists; pass body_name to use another name`)
        if (triCount(toolGeo) === 0) throw new GeometryError('Feature produced an empty solid')
        const color = f.color || nextColor(colorIndex++)
        bodies.set(name, { name, color, geometry: toolGeo, createdBy: f.id })
        res.created = [name]
      } else {
        const targets = f.targets && f.targets.length ? f.targets.slice() : [...bodies.keys()].filter((n) => !(f.type === 'combine' && f.tool === n))
        if (targets.length === 0) throw new GeometryError('There is no body to combine with; create a body first or name targets')
        const created: string[] = []
        const changed: string[] = []
        const removed: string[] = []
        for (const targetName of targets) {
          const body = bodies.get(targetName)
          if (!body) throw new GeometryError(`Target body "${targetName}" not found`)
          if (f.type === 'combine' && f.tool === targetName) throw new GeometryError('A body cannot combine with itself')
          const next = csgOp(body.geometry, toolGeo!, op as 'add' | 'subtract' | 'intersect')
          if (triCount(next) === 0) {
            bodies.delete(targetName)
            removed.push(targetName)
          } else {
            const before = body.geometry
            body.geometry = next
            if (before !== next) changed.push(targetName)
          }
        }
        if (f.type === 'combine' && f.consume_tool !== false) {
          const toolName = f.tool
          if (bodies.has(toolName)) {
            bodies.delete(toolName)
            removed.push(toolName)
          }
        }
        res.changed = changed
        res.removed = removed
      }
    } catch (e) {
      res.status = 'error'
      res.error = e instanceof Error ? e.message : String(e)
      if (opts.stopOnError) {
        res.ms = Math.round((performance.now() - t0) * 10) / 10
        break
      }
    }
    res.ms = Math.round((performance.now() - t0) * 10) / 10
  }

  const bodyList = [...bodies.values()]
  const metrics: BodyMetrics[] = []
  for (const b of bodyList) {
    const m = computeMetrics(b.geometry)
    metrics.push({ name: b.name, color: b.color, feature: b.createdBy, ...m })
  }

  let totalVolume = 0
  let totalArea = 0
  let totalTriangles = 0
  let tmin: [number, number, number] | null = null
  let tmax: [number, number, number] | null = null
  for (const m of metrics) {
    totalVolume += m.volume_mm3
    totalArea += m.area_mm2
    totalTriangles += m.triangles
    if (!tmin || !tmax) {
      tmin = [...m.bbox.min]
      tmax = [...m.bbox.max]
    } else {
      for (let i = 0; i < 3; i++) {
        if (m.bbox.min[i] < tmin[i]) tmin[i] = m.bbox.min[i]
        if (m.bbox.max[i] > tmax[i]) tmax[i] = m.bbox.max[i]
      }
    }
  }

  return {
    bodies: bodyList,
    metrics,
    features: results,
    params,
    parameterErrors,
    total: {
      bodies: metrics.length,
      volume_mm3: r3(totalVolume),
      area_mm2: r3(totalArea),
      triangles: totalTriangles,
      bbox: tmin && tmax ? { min: tmin, max: tmax } : null,
    },
  }
}

export function disposeResult(res: EvalResult): void {
  for (const b of res.bodies) b.geometry.dispose()
}
