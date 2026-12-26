/**
 * SolidCraft Web — MCP server (Model Context Protocol).
 *
 * Transport: Streamable HTTP, stateless, at POST /mcp (JSON-RPC 2.0).
 * A stateless transport is used because Cloudflare Workers have no per-connection
 * memory: every request carries its own JSON-RPC message and the design lives in D1.
 *
 * Tools let an AI agent drive the same command timeline the browser UI uses:
 *   inspect_design, execute, batch, set_parameter, measure, undo,
 *   list_commands, describe_command, list_designs, new_design, open_design, export_stl
 * Resources: solidcraft://design/{id} (the design document JSON)
 */
import type { Context } from 'hono'
import { COMMANDS, getCommandSpec, runCommand } from '../engine/commands'
import { evaluateDocument, disposeResult } from '../engine/geometry'
import {
  bodiesInError,
  createDesign,
  exportStl,
  getActiveDesignId,
  listDesigns,
  resolveDesign,
  saveDesign,
  setActiveDesign,
  summarize,
  undoDesign,
  type DesignRow,
  type Env,
} from './store'

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']
const DEFAULT_VERSION = '2025-06-18'

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS, DELETE',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Authorization, Last-Event-ID',
  'Access-Control-Expose-Headers': 'MCP-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
}

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message)
  }
}

class ToolError extends Error {}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } })
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function toolOk(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 1) }],
    structuredContent: data,
  }
}

function toolErr(message: string, data?: Record<string, unknown>) {
  return {
    isError: true,
    content: [{ type: 'text', text: message + (data ? '\n' + JSON.stringify(data, null, 1) : '') }],
    ...(data ? { structuredContent: data } : {}),
  }
}

type ToolHandler = (args: Record<string, any>, db: D1Database) => Promise<any>

const DESIGN_ARG = {
  type: 'string',
  description: 'Design id or name. Omit to use the active design (the one open in the browser).',
}

export const INSTRUCTIONS = `SolidCraft Web is a parametric 3D CAD (units: millimetres, +Z up). A design is a feature timeline: parameters (numbers or expressions like "width/2") drive shape features that create or combine named bodies.

Typical loop:
1. inspect_design - see parameters, timeline (feature status/errors), bodies (volume, bbox) and totals.
2. execute - run one modelling command from list_commands. Example: {"command":"solid.box","params":{"length":"width","width":40,"height":6,"body_name":"Plate"}} then {"command":"solid.cylinder","params":{"radius":"hole_d/2","height":20,"center":["width/2",20,-5],"operation":"subtract","targets":["Plate"]}}. Features with operation add/subtract/intersect target existing bodies by name (default: every body).
3. set_parameter (or execute parameters.change) - change a value; every feature rebuilds from the timeline.
4. measure - volumes/areas/bboxes. batch - several commands atomically (rolled back if any step or the final model fails). undo - step back.
5. export_stl - get a download URL for the active design.

Geometry commands: solid.box, solid.cylinder, solid.cone, solid.sphere, solid.torus, solid.prism (regular n-gon prism), solid.polygon (extruded outline with optional holes), solid.combine (boolean two bodies). Timeline commands: timeline.edit, timeline.delete, timeline.rename, timeline.suppress, timeline.reorder. Parameter commands: parameters.change, parameters.remove. Body/document: body.rename, document.rename. Use describe_command {id} for exact parameter docs.

Every execute/set_parameter persists immediately and the browser app updates within a couple of seconds - the user watches you model. The default target is the active design; open_design switches it, new_design creates and activates one.`

export const TOOLS = [
  {
    name: 'inspect_design',
    description:
      'Read the design as JSON: parameters (resolved values), timeline (id, name, type, status ok/error/suppressed, error text), bodies (volume_mm3, area_mm2, triangles, bbox, center_of_mass, watertight) and totals. Call this first before editing.',
    annotations: { title: 'Inspect design', readOnlyHint: true },
    inputSchema: { type: 'object', properties: { design: DESIGN_ARG } },
  },
  {
    name: 'execute',
    description:
      "Run one modelling command on the design and save it. commands: solid.box {length,width,height,corner?,body_name?,name?} | solid.cylinder {radius,height,center?,axis?,operation?,targets?} | solid.cone {radius,radius_top?,height,...} | solid.sphere {radius,center?} | solid.torus {radius,tube,center?} | solid.prism {sides,radius,height} | solid.polygon {points:[[x,y]...],depth,depth...,holes?} | solid.combine {tool,targets,operation} | timeline.edit {feature,params} | timeline.delete {feature} | timeline.rename {feature,name} | timeline.suppress {feature,suppressed} | timeline.reorder {feature,index} | parameters.change {changes:{name:value|expr}} | parameters.remove {name} | body.rename {body,name} | document.rename {name}. Dimensions accept expression strings that reference parameters. Returns the saved design revision, created/changed bodies, totals and any features now in error. On failure the design is left unchanged.",
    annotations: { title: 'Execute command', destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command id, e.g. "solid.box" or "parameters.change". See list_commands.' },
        params: { type: 'object', description: 'Command parameters (see describe_command).', additionalProperties: true },
        design: DESIGN_ARG,
      },
      required: ['command'],
    },
  },
  {
    name: 'batch',
    description:
      'Run several commands as one atomic edit: [{command, params}, ...]. Stops at the first failing step and rolls everything back. After all steps the model is evaluated; if any feature would end up in error the whole batch is rolled back unless allow_invalid is true. dry_run: true evaluates without saving. Returns per-step results, totals and the new revision.',
    annotations: { title: 'Batch commands', destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        commands: {
          type: 'array',
          description: 'Steps to run in order.',
          items: { type: 'object', properties: { command: { type: 'string' }, params: { type: 'object', additionalProperties: true } }, required: ['command'] },
        },
        allow_invalid: { type: 'boolean', description: 'Save even if features end up in error (default false).' },
        dry_run: { type: 'boolean', description: 'Evaluate the batch but do not save.' },
        design: DESIGN_ARG,
      },
      required: ['commands'],
    },
  },
  {
    name: 'set_parameter',
    description:
      'Create or change a user parameter and rebuild. value (or expression) is a number or an expression string referencing other parameters, e.g. {"name":"wall","value":"thickness/2"}. Returns the resolved value, the new revision, totals and any features in error. If the parameter expression itself is invalid nothing is changed.',
    annotations: { title: 'Set parameter', destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Parameter name (identifier).' },
        value: { anyOf: [{ type: 'number' }, { type: 'string' }], description: 'Number or expression, e.g. 40 or "width/2".' },
        expression: { anyOf: [{ type: 'number' }, { type: 'string' }], description: 'Alias of value.' },
        design: DESIGN_ARG,
      },
      required: ['name'],
    },
  },
  {
    name: 'measure',
    description: 'Measure the model: per-body volume_mm3, area_mm2, bbox, center_of_mass, triangles, watertight, plus design totals. Optional body name filters to one body.',
    annotations: { title: 'Measure', readOnlyHint: true },
    inputSchema: { type: 'object', properties: { body: { type: 'string', description: 'Optional body name.' }, design: DESIGN_ARG } },
  },
  {
    name: 'list_commands',
    description: 'List the modelling commands (id, label, description, parameter names). Optional filter (text match), prefix (e.g. "solid.") and compact: true for id+label only.',
    annotations: { title: 'List commands', readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string' },
        prefix: { type: 'string' },
        compact: { type: 'boolean' },
      },
    },
  },
  {
    name: 'describe_command',
    description: 'Show one command: description, mutating flag and every parameter with its meaning.',
    annotations: { title: 'Describe command', readOnlyHint: true },
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Command id, e.g. "solid.cylinder".' } }, required: ['id'] },
  },
  {
    name: 'list_designs',
    description: 'List all designs (id, name, revision, updated_at) and which one is active. The active design is the default target of every tool.',
    annotations: { title: 'List designs', readOnlyHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'new_design',
    description: 'Create a new empty design, make it active and return its id. The browser switches to it.',
    annotations: { title: 'New design' },
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Design name.' } }, required: ['name'] },
  },
  {
    name: 'open_design',
    description: 'Make an existing design (by id or name) the active design and return its summary. The browser switches to it.',
    annotations: { title: 'Open design' },
    inputSchema: { type: 'object', properties: { design: { type: 'string', description: 'Design id or name.' } }, required: ['design'] },
  },
  {
    name: 'undo',
    description: 'Undo the last change(s): restores the document of an earlier revision and saves it as a new revision. steps defaults to 1. Returns the restored revision and totals.',
    annotations: { title: 'Undo', destructiveHint: true },
    inputSchema: { type: 'object', properties: { steps: { type: 'integer', description: 'How many revisions to go back (default 1).' }, design: DESIGN_ARG } },
  },
  {
    name: 'export_stl',
    description: 'Get the STL download URL for the active design (or one body). The STL is generated on demand from the evaluated model.',
    annotations: { title: 'Export STL', readOnlyHint: true },
    inputSchema: { type: 'object', properties: { body: { type: 'string', description: 'Optional single body name.' }, design: DESIGN_ARG } },
  },
]

export const MCP_TOOL_NAMES = TOOLS.map((t) => t.name)

async function ensureDesign(db: D1Database, ref?: string): Promise<DesignRow> {
  if (ref) {
    const row = await resolveDesign(db, ref)
    if (!row) throw new ToolError(`Design "${ref}" not found. Call list_designs to see the available designs.`)
    return row
  }
  let row = await resolveDesign(db, null)
  if (!row) row = await createDesign(db, 'Untitled')
  return row
}

function designInfo(row: { id: string; name: string; revision: number }) {
  return { id: row.id, name: row.name, revision: row.revision }
}

const handlers: Record<string, ToolHandler> = {
  inspect_design: async (args, db) => {
    const row = await resolveDesign(db, str(args.design))
    if (!row) {
      return toolOk({ design: null, message: 'No design exists yet. Call new_design {name:"Part 1"}, then inspect_design again.', designs: await listDesigns(db) })
    }
    const res = evaluateDocument(row.doc)
    try {
      const active = (await getActiveDesignId(db)) === row.id
      return toolOk({ ...summarize(row, res), active, designs: (await listDesigns(db)).map((d) => ({ id: d.id, name: d.name, revision: d.revision })) })
    } finally {
      disposeResult(res)
    }
  },

  execute: async (args, db) => {
    const command = str(args.command)
    if (!command) throw new ToolError('command is required (see list_commands)')
    const spec = getCommandSpec(command)
    if (!spec) throw new ToolError(`Unknown command "${command}". Use list_commands to see the available commands.`)
    if (!spec.mutating) throw new ToolError(`"${command}" is read-only. Use inspect_design or measure instead.`)
    const row = await ensureDesign(db, str(args.design))
    let outcome
    try {
      outcome = runCommand(row.doc, command, args.params ?? {})
    } catch (e) {
      throw new ToolError((e as Error).message + ' (design unchanged)')
    }
    const res = evaluateDocument(outcome.doc)
    try {
      const newFeature = outcome.featureId ? res.features.find((f) => f.id === outcome.featureId) : undefined
      if (newFeature && newFeature.status === 'error') {
        return toolErr(`Command ${command} failed: ${newFeature.error} (design unchanged)`, {
          ok: false,
          error: newFeature.error,
          feature: { id: newFeature.id, name: newFeature.name, type: newFeature.type },
        })
      }
      const errors = bodiesInError(res)
      const saved = await saveDesign(db, row.id, outcome.doc, `${command}: ${outcome.summary}`, 'mcp')
      return toolOk({
        ok: true,
        summary: outcome.summary,
        feature: outcome.result.feature ?? null,
        design: designInfo(saved),
        bodies: res.metrics.map((m) => m.name),
        totals: res.total,
        ...(errors.length ? { errors } : {}),
      })
    } finally {
      disposeResult(res)
    }
  },

  batch: async (args, db) => {
    const commands = Array.isArray(args.commands) ? args.commands : null
    if (!commands || commands.length === 0) throw new ToolError('commands must be a non-empty array of {command, params}')
    if (commands.length > 60) throw new ToolError('Too many steps in one batch (max 60)')
    const row = await ensureDesign(db, str(args.design))
    const before = evaluateDocument(row.doc)
    const beforeErrorIds = new Set(before.features.filter((f) => f.status === 'error').map((f) => f.id))
    disposeResult(before)

    let cur = row.doc
    const steps: { index: number; command: string; summary: string }[] = []
    let failed: { index: number; command: string; error: string } | null = null
    for (let i = 0; i < commands.length; i++) {
      const step = commands[i] ?? {}
      let id = String(step.command ?? '')
      let stepParams: Record<string, unknown> = step.params && typeof step.params === 'object' ? step.params : {}
      try {
        // A step may name a tool instead of a command (set_parameter / execute), as in SolidCraft's batch.
        if (id === 'set_parameter') {
          const nm = str(stepParams.name)
          const vv = stepParams.value !== undefined ? stepParams.value : stepParams.expression
          if (!nm) throw new Error('set_parameter needs name')
          if (vv === undefined) throw new Error('set_parameter needs value')
          id = 'parameters.change'
          stepParams = { changes: { [nm]: vv } }
        } else if (id === 'execute') {
          const inner = stepParams
          id = String(inner.command ?? '')
          stepParams = inner.params && typeof inner.params === 'object' ? (inner.params as Record<string, unknown>) : {}
        }
        const spec = getCommandSpec(id)
        if (!spec) throw new Error(`Unknown command "${id}"`)
        if (!spec.mutating) throw new Error(`"${id}" is read-only and cannot be a batch step`)
        const out = runCommand(cur, id, stepParams)
        cur = out.doc
        steps.push({ index: i, command: id, summary: out.summary })
      } catch (e) {
        failed = { index: i, command: id, error: (e as Error).message }
        break
      }
    }
    if (failed) {
      return toolErr(`Batch failed at step ${failed.index} (${failed.command}): ${failed.error}. Nothing was applied (rolled back).`, {
        ok: false,
        rolled_back: true,
        failed,
        steps,
      })
    }
    const res = evaluateDocument(cur)
    try {
      const newErrors = res.features.filter((f) => f.status === 'error' && !beforeErrorIds.has(f.id)).map((f) => ({ feature: f.name, id: f.id, error: f.error }))
      const allowInvalid = args.allow_invalid === true
      const dryRun = args.dry_run === true
      if (newErrors.length && !allowInvalid) {
        return toolErr(`Batch rolled back: ${newErrors.length} feature(s) would fail: ${newErrors.map((e) => `${e.feature}: ${e.error}`).join('; ')}`, {
          ok: false,
          rolled_back: true,
          failing: newErrors,
          steps,
          totals: res.total,
        })
      }
      if (dryRun) {
        return toolOk({
          ok: true,
          dry_run: true,
          applied: 0,
          steps,
          totals: res.total,
          design: designInfo(row),
          ...(newErrors.length ? { errors: newErrors } : {}),
        })
      }
      const saved = await saveDesign(db, row.id, cur, `batch (${steps.length} steps): ${steps.map((s) => s.command).join(', ')}`, 'mcp')
      return toolOk({
        ok: true,
        applied: steps.length,
        steps,
        design: designInfo(saved),
        totals: res.total,
        ...(newErrors.length ? { errors: newErrors } : {}),
      })
    } finally {
      disposeResult(res)
    }
  },

  set_parameter: async (args, db) => {
    const name = str(args.name)
    if (!name) throw new ToolError('name is required')
    const value = args.value !== undefined ? args.value : args.expression
    if (value === undefined) throw new ToolError('value (a number or an expression string) is required')
    const row = await ensureDesign(db, str(args.design))
    let outcome
    try {
      outcome = runCommand(row.doc, 'parameters.change', { changes: { [name]: value } })
    } catch (e) {
      throw new ToolError((e as Error).message + ' (design unchanged)')
    }
    const res = evaluateDocument(outcome.doc)
    try {
      const perr = res.parameterErrors.find((p) => p.name === name)
      if (perr) return toolErr(`Parameter "${name}" is invalid: ${perr.error} (design unchanged)`)
      const errors = bodiesInError(res)
      const saved = await saveDesign(db, row.id, outcome.doc, `parameter ${name} = ${JSON.stringify(value)}`, 'mcp')
      return toolOk({
        ok: true,
        parameter: { name, value, resolved: res.params[name] },
        design: designInfo(saved),
        totals: res.total,
        ...(errors.length ? { errors } : {}),
      })
    } finally {
      disposeResult(res)
    }
  },

  measure: async (args, db) => {
    const row = await resolveDesign(db, str(args.design))
    if (!row) throw new ToolError('No design exists yet. Call new_design first.')
    const res = evaluateDocument(row.doc)
    try {
      const body = str(args.body)
      let metrics = res.metrics
      if (body) {
        metrics = res.metrics.filter((m) => m.name === body)
        if (!metrics.length) throw new ToolError(`Body "${body}" not found. Bodies: ${res.metrics.map((m) => m.name).join(', ') || '(none)'}`)
      }
      return toolOk({
        design: designInfo(row),
        bodies: metrics.map((m) => ({
          name: m.name,
          volume_mm3: m.volume_mm3,
          area_mm2: m.area_mm2,
          triangles: m.triangles,
          watertight: m.watertight,
          bbox: m.bbox,
          center_of_mass: m.center_of_mass,
        })),
        total: res.total,
      })
    } finally {
      disposeResult(res)
    }
  },

  list_commands: async (args) => {
    const filter = str(args.filter)?.toLowerCase()
    const prefix = str(args.prefix)?.toLowerCase()
    const list = COMMANDS.filter((c) => {
      const hay = `${c.id} ${c.label} ${c.description}`.toLowerCase()
      return (!filter || hay.includes(filter)) && (!prefix || c.id.toLowerCase().startsWith(prefix))
    })
    const commands = args.compact === true ? list.map((c) => ({ id: c.id, label: c.label })) : list.map((c) => ({ id: c.id, label: c.label, tab: c.tab, mutating: c.mutating, description: c.description, params: Object.keys(c.params) }))
    return toolOk({ commands, total: commands.length })
  },

  describe_command: async (args) => {
    const id = str(args.id)
    const spec = id ? getCommandSpec(id) : undefined
    if (!spec) throw new ToolError(`Unknown command "${id ?? ''}". Use list_commands to see the available commands.`)
    return toolOk({ id: spec.id, label: spec.label, tab: spec.tab, description: spec.description, mutating: spec.mutating, params: spec.params })
  },

  list_designs: async (_args, db) => {
    const designs = await listDesigns(db)
    const active = await getActiveDesignId(db)
    return toolOk({ active: designs.find((d) => d.id === active)?.id ?? designs[0]?.id ?? null, designs })
  },

  new_design: async (args, db) => {
    const name = str(args.name) || 'Untitled'
    const row = await createDesign(db, name)
    return toolOk({ ok: true, design: designInfo(row), active: true, message: `Created design "${row.name}" (${row.id}). It is now the active design.` })
  },

  open_design: async (args, db) => {
    const ref = str(args.design)
    if (!ref) throw new ToolError('design (id or name) is required')
    const row = await resolveDesign(db, ref)
    if (!row) throw new ToolError(`Design "${ref}" not found. Call list_designs to see the available designs.`)
    await setActiveDesign(db, row.id)
    const res = evaluateDocument(row.doc)
    try {
      return toolOk({ ok: true, ...summarize(row, res) })
    } finally {
      disposeResult(res)
    }
  },

  undo: async (args, db) => {
    const row = await ensureDesign(db, str(args.design))
    const steps = Number.isFinite(Number(args.steps)) ? Math.max(1, Math.floor(Number(args.steps))) : 1
    let saved: DesignRow
    try {
      saved = await undoDesign(db, row.id, steps)
    } catch (e) {
      throw new ToolError((e as Error).message)
    }
    const res = evaluateDocument(saved.doc)
    try {
      return toolOk({ ok: true, design: designInfo(saved), totals: res.total, timeline: summarize(saved, res).timeline })
    } finally {
      disposeResult(res)
    }
  },

  export_stl: async (args, db) => {
    const row = await resolveDesign(db, str(args.design))
    if (!row) throw new ToolError('No design exists yet.')
    const res = evaluateDocument(row.doc)
    try {
      const body = str(args.body)
      const out = exportStl(res, body)
      return toolOk({
        ok: true,
        url: `/api/designs/${row.id}/export.stl${body ? `?body=${encodeURIComponent(body)}` : ''}`,
        triangles: out.triangles,
        bodies: out.bodies,
        note: 'Relative to this SolidCraft Web server. GET it to download the STL.',
      })
    } finally {
      disposeResult(res)
    }
  },
}

export async function callTool(name: string, args: unknown, db: D1Database) {
  const handler = handlers[name]
  if (!handler) return toolErr(`Unknown tool "${name}". Available tools: ${MCP_TOOL_NAMES.join(', ')}`)
  const a = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, any>) : {}
  try {
    return await handler(a, db)
  } catch (e) {
    if (e instanceof ToolError) return toolErr(e.message)
    return toolErr(`Internal error: ${e instanceof Error ? e.message : String(e)}`)
  }
}

async function dispatch(method: string, params: any, db: D1Database): Promise<unknown> {
  switch (method) {
    case 'initialize': {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_VERSION,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
        serverInfo: { name: 'solidcraft-web', version: '1.0.0', title: 'SolidCraft Web — MCP-enabled parametric CAD' },
        instructions: INSTRUCTIONS,
      }
    }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: TOOLS }
    case 'tools/call': {
      const name = String(params?.name ?? '')
      return await callTool(name, params?.arguments, db)
    }
    case 'resources/list': {
      const designs = await listDesigns(db)
      return {
        resources: designs.map((d) => ({
          uri: `solidcraft://design/${d.id}`,
          name: d.name,
          description: `Design "${d.name}" (revision ${d.revision}) — the design document JSON`,
          mimeType: 'application/json',
        })),
      }
    }
    case 'resources/templates/list':
      return { resourceTemplates: [{ uriTemplate: 'solidcraft://design/{id}', name: 'Design document', description: 'The design document JSON (parameters + feature timeline)', mimeType: 'application/json' }] }
    case 'resources/read': {
      const uri = String(params?.uri ?? '')
      const m = /^solidcraft:\/\/design\/(.+)$/.exec(uri)
      if (!m) throw new RpcError(-32002, `Resource not found: ${uri}`)
      const row = await resolveDesign(db, decodeURIComponent(m[1]))
      if (!row) throw new RpcError(-32002, `Resource not found: ${uri}`)
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(row.doc, null, 1) }] }
    }
    case 'prompts/list':
      return { prompts: [] }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`)
  }
}

async function handleMessage(msg: any, db: D1Database): Promise<Record<string, unknown> | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const isNotification = msg.id === undefined || msg.id === null
  if (isNotification || msg.method.startsWith('notifications/')) return null
  try {
    const result = await dispatch(msg.method, msg.params ?? {}, db)
    return { jsonrpc: '2.0', id: msg.id, result }
  } catch (e) {
    if (e instanceof RpcError) return { jsonrpc: '2.0', id: msg.id, error: { code: e.code, message: e.message } }
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }
  }
}

/** POST /mcp — Streamable HTTP (stateless) JSON-RPC endpoint. */
export async function handleMcp(c: Context<{ Bindings: Env }>): Promise<Response> {
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (c.req.method !== 'POST') {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method Not Allowed: POST JSON-RPC messages to /mcp (stateless Streamable HTTP)' } }, 405)
  }
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: body must be JSON' } }, 400)
  }
  const db = c.env.DB
  if (Array.isArray(body)) {
    const out: Record<string, unknown>[] = []
    for (const m of body) {
      const r = await handleMessage(m, db)
      if (r) out.push(r)
    }
    if (out.length === 0) return new Response(null, { status: 202, headers: CORS })
    return json(out)
  }
  const resp = await handleMessage(body, db)
  if (!resp) return new Response(null, { status: 202, headers: CORS })
  return json(resp)
}
