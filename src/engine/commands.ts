/**
 * SolidCraft Web — command layer.
 *
 * Every edit to a design is a named command with JSON parameters (the same ids the
 * SolidCraft command palette uses where they exist: solid.box, solid.cylinder,
 * parameters.change, timeline.delete, ...). The browser UI, the REST API and the MCP
 * tools all go through `runCommand`, so humans and AI agents edit the same timeline.
 */
import type { DesignDoc, Feature, FeatureType, NumExpr } from './types'
import { cloneDoc, findFeature, newId, normalizeFeature, normalizeDoc, DocError } from './doc'

export class CommandError extends Error {}

export interface CommandSpec {
  id: string
  label: string
  tab: string
  description: string
  /** parameter name -> description */
  params: Record<string, string>
  mutating: boolean
}

const SHAPE_COMMON: Record<string, string> = {
  name: 'Feature name shown in the timeline (optional).',
  operation: "'new' (default) creates a body; 'add' | 'subtract' | 'intersect' combines with the bodies in targets.",
  body_name: "Name of the body this feature creates (operation 'new'). Defaults to the feature name.",
  targets: 'Body names a combine operation applies to. Default: every existing body.',
  color: 'Body colour (hex, e.g. "#4f8ef7"), used when the feature creates a body.',
  suppressed: 'true skips the feature.',
}

export const COMMANDS: CommandSpec[] = [
  {
    id: 'solid.box',
    label: 'Box',
    tab: 'Create',
    description: 'Create a box (or combine it with existing bodies). The corner is the minimum corner; the box extends +X, +Y, +Z.',
    params: { length: 'Size along X (number or expression).', width: 'Size along Y.', height: 'Size along Z.', corner: 'Minimum corner [x, y, z]. Default [0, 0, 0].', ...SHAPE_COMMON },
    mutating: true,
  },
  {
    id: 'solid.cylinder',
    label: 'Cylinder',
    tab: 'Create',
    description: 'Create a cylinder. center is the centre of the base circle; the solid extends along +axis.',
    params: { radius: 'Radius (number or expression).', height: 'Height along the axis.', center: 'Centre of the base circle [x, y, z]. Default [0, 0, 0].', axis: "Extrusion axis: 'x', 'y' or 'z' (default 'z').", ...SHAPE_COMMON },
    mutating: true,
  },
  {
    id: 'solid.cone',
    label: 'Cone',
    tab: 'Create',
    description: 'Create a cone (or a truncated cone when radius_top > 0).',
    params: { radius: 'Base radius.', radius_top: 'Top radius. Default 0 (a point).', height: 'Height along the axis.', center: 'Centre of the base circle [x, y, z].', axis: "Extrusion axis: 'x', 'y' or 'z'.", ...SHAPE_COMMON },
    mutating: true,
  },
  {
    id: 'solid.sphere',
    label: 'Sphere',
    tab: 'Create',
    description: 'Create a sphere centred on center.',
    params: { radius: 'Radius.', center: 'Centre [x, y, z]. Default [0, 0, 0].', ...SHAPE_COMMON },
    mutating: true,
  },
  {
    id: 'solid.torus',
    label: 'Torus',
    tab: 'Create',
    description: 'Create a torus. radius is the distance from the centre to the tube centre; tube is the tube radius.',
    params: { radius: 'Major radius (must be > tube).', tube: 'Tube radius.', center: 'Centre [x, y, z].', axis: "Axis the ring is normal to: 'x', 'y' or 'z'.", ...SHAPE_COMMON },
    mutating: true,
  },
  {
    id: 'solid.prism',
    label: 'Prism',
    tab: 'Create',
    description: 'Create a regular n-sided prism (hexagon, octagon, ...).',
    params: { sides: 'Number of sides (3-64).', radius: 'Circumradius.', height: 'Height along the axis.', center: 'Centre of the base.', axis: "Extrusion axis: 'x', 'y' or 'z'.", ...SHAPE_COMMON },
    mutating: true,
  },
  {
    id: 'solid.polygon',
    label: 'Polygon extrude',
    tab: 'Create',
    description: 'Extrude a closed 2D outline (points in the XY plane) along +Z. Optional holes: circles or polygon holes.',
    params: {
      points: 'Outline vertices [[x, y], ...] (at least 3, counter-clockwise).',
      depth: 'Extrusion depth along +Z.',
      z: 'Z of the base of the extrusion. Default 0.',
      holes: "Holes: [{type:'circle', center:[x,y], radius} | {type:'polygon', points:[[x,y],...]}].",
      ...SHAPE_COMMON,
    },
    mutating: true,
  },
  {
    id: 'solid.combine',
    label: 'Combine',
    tab: 'Modify',
    description: 'Boolean-combine an existing body (tool) into other bodies (targets): add, subtract or intersect.',
    params: { tool: 'Name of the body used as the tool.', targets: 'Bodies the tool is combined into. Default: all other bodies.', operation: "'add' | 'subtract' (default) | 'intersect'.", consume_tool: 'Remove the tool body afterwards (default true).', name: 'Feature name (optional).' },
    mutating: true,
  },
  {
    id: 'timeline.edit',
    label: 'Edit feature',
    tab: 'Timeline',
    description: 'Change parameters of an existing feature (merged into the feature).',
    params: { feature: 'Feature id or name.', params: 'Object of feature fields to change (e.g. {radius: "d/2"}).' },
    mutating: true,
  },
  {
    id: 'timeline.delete',
    label: 'Delete feature',
    tab: 'Timeline',
    description: 'Delete a feature from the timeline. Bodies it created disappear; later features that referenced them report errors.',
    params: { feature: 'Feature id or name.' },
    mutating: true,
  },
  {
    id: 'timeline.rename',
    label: 'Rename feature',
    tab: 'Timeline',
    description: 'Rename a feature.',
    params: { feature: 'Feature id or name.', name: 'New name.' },
    mutating: true,
  },
  {
    id: 'timeline.suppress',
    label: 'Suppress feature',
    tab: 'Timeline',
    description: 'Suppress (temporarily disable) or unsuppress a feature.',
    params: { feature: 'Feature id or name.', suppressed: 'true (default) suppresses, false re-enables.' },
    mutating: true,
  },
  {
    id: 'timeline.reorder',
    label: 'Move feature',
    tab: 'Timeline',
    description: 'Move a feature to another position in the timeline (0-based index).',
    params: { feature: 'Feature id or name.', index: 'New 0-based position.' },
    mutating: true,
  },
  {
    id: 'parameters.change',
    label: 'Change parameters',
    tab: 'Parameters',
    description: 'Set one or more parameters (adds a parameter when the name does not exist yet). Values may be numbers or expressions.',
    params: { changes: 'Object of name -> number | expression, e.g. {"width": 40, "hole": "width/4"}.', name: 'Single parameter name (alternative to changes).', value: 'Value for `name`.' },
    mutating: true,
  },
  {
    id: 'parameters.remove',
    label: 'Remove parameter',
    tab: 'Parameters',
    description: 'Remove a parameter. Features that referenced it report errors until they are updated.',
    params: { name: 'Parameter name.' },
    mutating: true,
  },
  {
    id: 'body.rename',
    label: 'Rename body',
    tab: 'Modify',
    description: 'Rename a body and update every reference to it (targets, combine tools).',
    params: { body: 'Current body name.', name: 'New body name.' },
    mutating: true,
  },
  {
    id: 'document.rename',
    label: 'Rename design',
    tab: 'Document',
    description: 'Rename the design.',
    params: { name: 'New design name.' },
    mutating: true,
  },
  {
    id: 'document.inspect',
    label: 'Inspect design',
    tab: 'Inspect',
    description: 'Read-only summary of the design: parameters, timeline, bodies and totals.',
    params: {},
    mutating: false,
  },
  {
    id: 'inspect.measure',
    label: 'Measure',
    tab: 'Inspect',
    description: 'Read-only measurements of the bodies: volume, area, centre of mass, bounding box.',
    params: { body: 'Optional body name; omit to measure every body.' },
    mutating: false,
  },
]

export const COMMAND_INDEX = new Map(COMMANDS.map((c) => [c.id, c]))

export function getCommandSpec(id: string): CommandSpec | undefined {
  return COMMAND_INDEX.get(id)
}

export function isReadOnlyCommand(id: string): boolean {
  const s = COMMAND_INDEX.get(id)
  return !!s && !s.mutating
}

const SHAPE_COMMANDS: Record<string, FeatureType> = {
  'solid.box': 'box',
  'solid.cylinder': 'cylinder',
  'solid.cone': 'cone',
  'solid.sphere': 'sphere',
  'solid.torus': 'torus',
  'solid.prism': 'prism',
  'solid.polygon': 'polygon',
  'solid.combine': 'combine',
}

export function isShapeCommand(id: string): boolean {
  return id in SHAPE_COMMANDS
}

function featureTypeForCommand(id: string): FeatureType | undefined {
  return SHAPE_COMMANDS[id]
}

function uniqueFeatureName(doc: DesignDoc, base: string): string {
  const taken = new Set(doc.features.map((f) => f.name))
  if (!taken.has(base)) return base
  let i = 2
  while (taken.has(`${base} ${i}`)) i++
  return `${base} ${i}`
}

const TYPE_LABEL: Record<string, string> = {
  box: 'Box',
  cylinder: 'Cylinder',
  cone: 'Cone',
  sphere: 'Sphere',
  torus: 'Torus',
  prism: 'Prism',
  polygon: 'Polygon',
  combine: 'Combine',
}

export interface CommandOutcome {
  doc: DesignDoc
  result: Record<string, unknown>
  summary: string
  featureId?: string
}

function addShapeFeature(doc: DesignDoc, type: FeatureType, params: Record<string, unknown>): CommandOutcome {
  const input: Record<string, unknown> = { ...params, type, id: newId() }
  if (!input.name) input.name = uniqueFeatureName(doc, TYPE_LABEL[type] ?? type)
  let feature: Feature
  try {
    feature = normalizeFeature(input, doc.features.length)
  } catch (e) {
    throw new CommandError((e as DocError).message)
  }
  if (doc.features.length >= 160) throw new CommandError('Too many features (max 160)')
  // A combine tool that is the same as a default target would be a no-op: guard early.
  if (feature.type === 'combine') {
    if (feature.operation === 'new') throw new CommandError("solid.combine needs operation 'add', 'subtract' or 'intersect'")
  }
  doc.features.push(feature)
  return {
    doc,
    featureId: feature.id,
    summary: `Added ${feature.name} (${type})`,
    result: { feature: { id: feature.id, name: feature.name, type: feature.type, operation: feature.operation ?? 'new' } },
  }
}

function requireFeature(doc: DesignDoc, ref: unknown): Feature {
  if (typeof ref !== 'string' || !ref.trim()) throw new CommandError('feature (id or name) is required')
  const f = findFeature(doc, ref)
  if (!f) throw new CommandError(`Feature "${ref}" not found`)
  return f
}

const RESERVED_KEYS = new Set(['id', 'type'])

/**
 * Apply a mutating command to a copy of `doc`.
 * Read-only commands are handled by the caller (they need the evaluated model).
 */
export function runCommand(doc: DesignDoc, commandId: string, rawParams: unknown = {}): CommandOutcome {
  const spec = COMMAND_INDEX.get(commandId)
  if (!spec) throw new CommandError(`Unknown command "${commandId}". Use list_commands to see the available commands.`)
  if (!spec.mutating) throw new CommandError(`"${commandId}" is a read-only command`)
  if (rawParams === null || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
    throw new CommandError('params must be an object')
  }
  const params = rawParams as Record<string, unknown>
  const next = cloneDoc(doc)

  try {
    const shapeType = featureTypeForCommand(commandId)
    if (shapeType) {
      return addShapeFeature(next, shapeType, params)
    }

    switch (commandId) {
      case 'timeline.edit': {
        const f = requireFeature(next, params.feature)
        const patch = params.params
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new CommandError('params.params must be an object of fields to change')
        const merged: Record<string, unknown> = { ...(f as unknown as Record<string, unknown>) }
        for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
          if (RESERVED_KEYS.has(k)) continue
          merged[k] = v
        }
        const idx = next.features.findIndex((x) => x.id === f.id)
        const updated = normalizeFeature(merged, idx)
        updated.id = f.id
        next.features[idx] = updated
        return { doc: next, featureId: f.id, summary: `Edited ${updated.name}`, result: { feature: { id: updated.id, name: updated.name, type: updated.type } } }
      }
      case 'timeline.delete': {
        const f = requireFeature(next, params.feature)
        const idx = next.features.findIndex((x) => x.id === f.id)
        next.features.splice(idx, 1)
        return { doc: next, summary: `Deleted ${f.name}`, result: { deleted: { id: f.id, name: f.name, type: f.type } } }
      }
      case 'timeline.rename': {
        const f = requireFeature(next, params.feature)
        if (typeof params.name !== 'string' || !params.name.trim()) throw new CommandError('name must be a non-empty string')
        f.name = params.name.trim().slice(0, 80)
        return { doc: next, featureId: f.id, summary: `Renamed feature to ${f.name}`, result: { feature: { id: f.id, name: f.name } } }
      }
      case 'timeline.suppress': {
        const f = requireFeature(next, params.feature)
        f.suppressed = params.suppressed === false ? false : true
        return { doc: next, featureId: f.id, summary: `${f.suppressed ? 'Suppressed' : 'Unsuppressed'} ${f.name}`, result: { feature: { id: f.id, name: f.name, suppressed: !!f.suppressed } } }
      }
      case 'timeline.reorder': {
        const f = requireFeature(next, params.feature)
        const index = Number(params.index)
        if (!Number.isInteger(index)) throw new CommandError('index must be an integer (0-based)')
        const from = next.features.findIndex((x) => x.id === f.id)
        next.features.splice(from, 1)
        const to = Math.max(0, Math.min(next.features.length, index))
        next.features.splice(to, 0, f)
        return { doc: next, featureId: f.id, summary: `Moved ${f.name} to position ${to + 1}`, result: { feature: { id: f.id, name: f.name }, index: to } }
      }
      case 'parameters.change': {
        const changes: Record<string, unknown> = {}
        if (params.changes && typeof params.changes === 'object' && !Array.isArray(params.changes)) {
          Object.assign(changes, params.changes as Record<string, unknown>)
        }
        if (typeof params.name === 'string') {
          if (params.value === undefined) throw new CommandError('value is required when name is given')
          changes[params.name] = params.value
        }
        const entries = Object.entries(changes)
        if (entries.length === 0) throw new CommandError('changes must be a non-empty object of name -> value')
        const changed: string[] = []
        const added: string[] = []
        for (const [name, value] of entries) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new CommandError(`Parameter name "${name}" is not a valid identifier`)
          const v = typeof value === 'number' ? value : typeof value === 'string' ? value : null
          if (v === null || (typeof v === 'number' && !Number.isFinite(v))) throw new CommandError(`Value for "${name}" must be a number or an expression string`)
          if (typeof v === 'string' && !v.trim()) throw new CommandError(`Value for "${name}" must not be empty`)
          const existing = next.parameters.find((p) => p.name === name)
          if (existing) {
            existing.value = v as NumExpr
            changed.push(name)
          } else {
            next.parameters.push({ name, value: v as NumExpr })
            added.push(name)
          }
        }
        return { doc: next, summary: `Set ${entries.map(([n]) => n).join(', ')}`, result: { changed, added, parameters: next.parameters.map((p) => ({ name: p.name, value: p.value })) } }
      }
      case 'parameters.remove': {
        if (typeof params.name !== 'string') throw new CommandError('name is required')
        const idx = next.parameters.findIndex((p) => p.name === params.name)
        if (idx < 0) throw new CommandError(`Parameter "${params.name}" not found`)
        next.parameters.splice(idx, 1)
        return { doc: next, summary: `Removed parameter ${params.name}`, result: { removed: params.name } }
      }
      case 'body.rename': {
        if (typeof params.body !== 'string' || !params.body.trim()) throw new CommandError('body (current body name) is required')
        if (typeof params.name !== 'string' || !params.name.trim()) throw new CommandError('name (new body name) is required')
        const from = params.body.trim()
        const to = params.name.trim().slice(0, 80)
        if (from === to) throw new CommandError('The body already has that name')
        let found = false
        for (const f of next.features) {
          if (f.body_name === from) {
            f.body_name = to
            found = true
          }
          if (f.targets) f.targets = f.targets.map((t) => (t === from ? to : t))
          if (f.type === 'combine' && f.tool === from) f.tool = to
        }
        if (!found) throw new CommandError(`Body "${from}" not found (no feature creates it)`)
        return { doc: next, summary: `Renamed body ${from} → ${to}`, result: { from, to } }
      }
      case 'document.rename': {
        if (typeof params.name !== 'string' || !params.name.trim()) throw new CommandError('name must be a non-empty string')
        next.name = params.name.trim().slice(0, 120)
        return { doc: next, summary: `Renamed design to ${next.name}`, result: { name: next.name } }
      }
      default:
        throw new CommandError(`Unknown command "${commandId}"`)
    }
  } catch (e) {
    if (e instanceof CommandError) throw e
    if (e instanceof DocError) throw new CommandError(e.message)
    throw e
  }
}

export { normalizeDoc, cloneDoc, findFeature }
