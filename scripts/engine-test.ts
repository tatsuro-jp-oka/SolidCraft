import { normalizeDoc } from '../src/engine/doc'
import { runCommand } from '../src/engine/commands'
import { evaluateDocument, disposeResult } from '../src/engine/geometry'

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg)
}

const doc0 = normalizeDoc({ name: 'Test', parameters: [], features: [] })

// 1. shape commands + expressions
let d = doc0
d = runCommand(d, 'parameters.change', { changes: { width: 80, depth: 50, thickness: 6, hole_d: 9, inset: 8 } }).doc
d = runCommand(d, 'solid.box', { name: 'Plate', length: 'width', width: 'depth', height: 'thickness', body_name: 'Plate' }).doc
let out = runCommand(d, 'solid.cylinder', { name: 'Boss', radius: 11, height: 10, center: ['width/2', 'depth/2', 'thickness'], operation: 'add', targets: ['Plate'] })
d = out.doc
d = runCommand(d, 'solid.cylinder', { name: 'Hole1', radius: 'hole_d/2', height: 'thickness + 2', center: ['inset', 'inset', -1], operation: 'subtract', targets: ['Plate'] }).doc
d = runCommand(d, 'solid.cylinder', { name: 'Hole2', radius: 'hole_d/2', height: 'thickness + 2', center: ['width - inset', 'inset', -1], operation: 'subtract', targets: ['Plate'] }).doc
d = runCommand(d, 'solid.cylinder', { name: 'Hole3', radius: 'hole_d/2', height: 'thickness + 2', center: ['inset', 'depth - inset', -1], operation: 'subtract', targets: ['Plate'] }).doc
d = runCommand(d, 'solid.cylinder', { name: 'Hole4', radius: 'hole_d/2', height: 'thickness + 2', center: ['width - inset', 'depth - inset', -1], operation: 'subtract', targets: ['Plate'] }).doc

let t0 = performance.now()
let res = evaluateDocument(d)
console.log('features:', res.features.map((f) => `${f.name}:${f.status}${f.error ? '(' + f.error + ')' : ''} (${f.ms}ms)`).join(', '))
console.log('bodies:', res.metrics.map((m) => `${m.name} vol=${m.volume_mm3} area=${m.area_mm2} tris=${m.triangles} watertight=${m.watertight}`).join(' | '))
console.log('total:', JSON.stringify(res.total), 'eval ms', (performance.now() - t0).toFixed(0))
const expected = 80 * 50 * 6 + Math.PI * 121 * 10 - 4 * Math.PI * 4.5 * 4.5 * 6
console.log('expected approx', expected.toFixed(1), 'actual', res.total.volume_mm3)
assert(res.total.bodies === 1, 'one body')
assert(res.features.every((f) => f.status === 'ok'), 'all features ok')
assert(Math.abs(res.total.volume_mm3 - expected) / expected < 0.01, 'volume within 1%')

// 2. parameter change recomputes
d = runCommand(d, 'parameters.change', { changes: { width: 120 } }).doc
res = evaluateDocument(d)
const expected2 = 120 * 50 * 6 + Math.PI * 121 * 10 - 4 * Math.PI * 4.5 * 4.5 * 6
console.log('after width=120:', res.total.volume_mm3, 'expected', expected2.toFixed(1))
assert(Math.abs(res.total.volume_mm3 - expected2) / expected2 < 0.01, 'recompute volume ok')

// 3. invalid feature reports error, rest still evaluate
d = runCommand(d, 'timeline.edit', { feature: 'Hole1', params: { radius: 'missing_param' } }).doc
res = evaluateDocument(d)
const hole1 = res.features.find((f) => f.name === 'Hole1')!
console.log('Hole1 status:', hole1.status, hole1.error)
assert(hole1.status === 'error', 'invalid expression reported')
assert(res.total.bodies === 1, 'body survives')

// 4. delete a feature
d = runCommand(d, 'timeline.delete', { feature: 'Hole1' }).doc
res = evaluateDocument(d)
assert(res.features.length === 5, "feature deleted")
assert(res.features.every((f) => f.status === 'ok'), 'all ok after delete')

// 5. combine
let d2 = normalizeDoc({ name: 'Combine', parameters: [], features: [] })
d2 = runCommand(d2, 'solid.box', { length: 20, width: 20, height: 20, body_name: 'A' }).doc
d2 = runCommand(d2, 'solid.cylinder', { radius: 5, height: 40, center: [10, 10, -10], body_name: 'Cutter' }).doc
out = runCommand(d2, 'solid.combine', { tool: 'Cutter', targets: ['A'], operation: 'subtract' })
res = evaluateDocument(out.doc)
console.log('combine bodies:', res.metrics.map((m) => `${m.name} vol=${m.volume_mm3}`), res.features.map((f) => f.status))
assert(res.total.bodies === 1, 'combine consumed cutter')
assert(Math.abs(res.total.volume_mm3 - (8000 - Math.PI * 25 * 20)) < 30, 'combine vol')

// 6. polygon with hole
let d3 = normalizeDoc({ name: 'Poly', parameters: [{ name: 'w', value: 60 }, { name: 'h', value: 40 }], features: [] })
d3 = runCommand(d3, 'solid.polygon', { points: [[0, 0], ['w', 0], ['w', 'h'], [0, 'h']], depth: 5, holes: [{ type: 'circle', center: ['w/2', 'h/2'], radius: 6 }], body_name: 'Window' }).doc
res = evaluateDocument(d3)
console.log('polygon vol:', res.total.volume_mm3, 'expected', (60 * 40 - Math.PI * 36) * 5)
assert(Math.abs(res.total.volume_mm3 - (60 * 40 - Math.PI * 36) * 5) < 40, 'polygon hole volume')

// 7. body rename updates references
let d4 = normalizeDoc({ name: 'Rename', parameters: [], features: [] })
d4 = runCommand(d4, 'solid.box', { length: 10, width: 10, height: 10, body_name: 'Base' }).doc
d4 = runCommand(d4, 'solid.cylinder', { radius: 3, height: 20, center: [5, 5, -5], operation: 'subtract', targets: ['Base'], body_name: 'HoleTool' }).doc
d4 = runCommand(d4, 'body.rename', { body: 'Base', name: 'Housing' }).doc
res = evaluateDocument(d4)
console.log('renamed body:', res.metrics.map((m) => `${m.name} ${m.volume_mm3}`))
assert(res.metrics.length === 1 && res.metrics[0].name === 'Housing', 'rename works')

disposeResult(res)
console.log('ENGINE TESTS PASSED')
