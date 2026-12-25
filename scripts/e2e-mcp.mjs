// End-to-end test: a real MCP client (official SDK, Streamable HTTP) drives SolidCraft Web.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const BASE = process.env.BASE_URL || 'http://localhost:3000'
const client = new Client({ name: 'solidcraft-e2e', version: '1.0.0' })
await client.connect(new StreamableHTTPClientTransport(new URL(BASE + '/mcp')))
const tool = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args })
  const text = r.content?.[0]?.text ?? ''
  return { isError: !!r.isError, text, structured: r.structuredContent, json: (() => { try { return JSON.parse(text) } catch { return null } })() }
}
const check = (ok, msg) => { if (!ok) { console.error('FAIL:', msg); process.exitCode = 1 } else console.log('ok -', msg) }

const tools = await client.listTools()
check(tools.tools.length === 12, `tools/list returns ${tools.tools.length} tools`)

let r = await tool('new_design', { name: 'E2E Bracket' })
check(r.json?.ok && r.json.design?.id, 'new_design created ' + r.json?.design?.id)

r = await tool('set_parameter', { name: 'width', value: 80 })
check(r.json?.parameter?.resolved === 80, 'set_parameter width=80')

r = await tool('batch', { commands: [
  { command: 'set_parameter', params: { name: 'depth', value: 50 } },
  { command: 'set_parameter', params: { name: 't', value: 6 } },
  { command: 'set_parameter', params: { name: 'hole_d', value: 9 } },
  { command: 'set_parameter', params: { name: 'inset', value: 9 } },
  { command: 'solid.box', params: { name: 'Plate', length: 'width', width: 'depth', height: 't', body_name: 'Plate' } },
  { command: 'solid.cylinder', params: { name: 'Boss', radius: 11, height: 10, center: ['width/2', 'depth/2', 't'], operation: 'add', targets: ['Plate'] } },
  { command: 'solid.cylinder', params: { name: 'Hole 1', radius: 'hole_d/2', height: 't + 2', center: ['inset', 'inset', -1], operation: 'subtract', targets: ['Plate'] } },
  { command: 'solid.cylinder', params: { name: 'Hole 2', radius: 'hole_d/2', height: 't + 2', center: ['width - inset', 'inset', -1], operation: 'subtract', targets: ['Plate'] } },
  { command: 'solid.cylinder', params: { name: 'Hole 3', radius: 'hole_d/2', height: 't + 2', center: ['inset', 'depth - inset', -1], operation: 'subtract', targets: ['Plate'] } },
  { command: 'solid.cylinder', params: { name: 'Hole 4', radius: 'hole_d/2', height: 't + 2', center: ['width - inset', 'depth - inset', -1], operation: 'subtract', targets: ['Plate'] } },
] })
check(r.json?.ok && r.json.applied === 10, 'batch applied 10 steps, volume=' + r.json?.totals?.volume_mm3)

r = await tool('inspect_design')
check(r.json?.timeline?.length === 6 && r.json.timeline.every((t) => t.status === 'ok'), 'inspect_design timeline all ok')
check(r.json?.bodies?.length === 1 && r.json.bodies[0].name === 'Plate', 'inspect_design one body Plate')
const v80 = r.json.total.volume_mm3

r = await tool('execute', { command: 'parameters.change', params: { changes: { width: 120 } } })
check(r.json?.ok, 'parameters.change width=120')

r = await tool('measure')
const v120 = r.json.total.volume_mm3
const expected = 120 * 50 * 6 + Math.PI * 121 * 10 - 4 * Math.PI * 4.5 * 4.5 * 6
check(Math.abs(v120 - expected) < 80, `parametric rebuild: volume ${v120} ≈ expected ${expected.toFixed(1)} (was ${v80})`)
check(r.json.bodies[0].bbox.max[0] === 120, 'bbox follows width=120')

// validation: bad expression must not save
r = await tool('execute', { command: 'solid.cylinder', params: { radius: 'nope/2', height: 5, operation: 'subtract', targets: ['Plate'] } })
check(r.isError === true, 'invalid expression rejected: ' + r.text.split('\n')[0].slice(0, 80))
r = await tool('inspect_design')
check(r.json?.timeline?.length === 6, 'design unchanged after failed execute')

// failed batch rolls back
r = await tool('batch', { commands: [ { command: 'parameters.change', params: { changes: { width: 200 } } }, { command: 'solid.box', params: { length: 'bogus', width: 1, height: 1 } } ] })
check(r.isError === true && r.structured?.rolled_back === true, 'failed batch rolled back')
r = await tool('measure')
check(Math.abs(r.json.total.volume_mm3 - v120) < 0.01, 'volume unchanged after rolled back batch')

// undo
r = await tool('undo', { steps: 1 })
check(r.json?.ok, 'undo ok (revision ' + r.json?.design?.revision + ')')

// STL export
r = await tool('export_stl', {})
check(r.json?.ok && r.json.triangles > 100, 'export_stl url=' + r.json?.url + ' triangles=' + r.json?.triangles)
const stl = await fetch(BASE + r.json.url)
const stlText = await stl.text()
check(stl.ok && stlText.startsWith('solid ') && stlText.includes('facet normal'), 'STL downloads (' + stl.headers.get('content-type') + ', ' + stlText.length + ' bytes)')

// resources
const res = await client.listResources()
check(res.resources.length >= 1, 'resources/list returns ' + res.resources.length + ' design(s)')
const doc = await client.readResource({ uri: res.resources[0].uri })
check(JSON.parse(doc.contents[0].text).features.length >= 1, 'resources/read returns the design JSON')

r = await tool('list_commands', { prefix: 'solid.' })
check(r.json?.total >= 8, 'list_commands prefix solid. → ' + r.json?.total)
r = await tool('describe_command', { id: 'solid.box' })
check(r.json?.params && Object.keys(r.json.params).length > 0, 'describe_command solid.box has params')

await client.close()
console.log(process.exitCode ? 'E2E FAILED' : 'E2E MCP PASSED')
