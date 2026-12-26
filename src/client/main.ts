/**
 * SolidCraft Web — browser client.
 * 3D viewport (three.js) + panels. Geometry is evaluated locally with the shared
 * engine for instant feedback; every edit is saved through the REST API and the
 * design is polled so MCP changes from an AI agent appear within seconds.
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { evaluateDocument, disposeResult, type EvalResult } from '../engine/geometry'
import type { DesignDoc } from '../engine/types'
import { initChat } from './chat'

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T

interface ClientDesign {
  id: string
  name: string
  revision: number
  updated_at?: string
}

let design: ClientDesign = { id: '', name: '', revision: -1 }
let doc: DesignDoc = { version: 1, name: 'Untitled', parameters: [], features: [] }
let evalResult: EvalResult | null = null
let selectedFeature: string | null = null
let polling = false
let applying = false

/* ---------------- three.js viewport ---------------- */
const viewport = $('#viewport')
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
renderer.setSize(viewport.clientWidth || 640, viewport.clientHeight || 480)
renderer.setClearColor(0x0f141c, 1)
viewport.appendChild(renderer.domElement)

const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(42, (viewport.clientWidth || 640) / (viewport.clientHeight || 480), 0.1, 20000)
camera.up.set(0, 0, 1)
camera.position.set(120, -120, 95)

const controls = new OrbitControls(camera, renderer.domElement)
controls.enableDamping = true
controls.dampingFactor = 0.12
controls.target.set(0, 0, 10)

scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x1a2230, 1.5))
const keyLight = new THREE.DirectionalLight(0xffffff, 2.2)
keyLight.position.set(120, -80, 180)
scene.add(keyLight)
const fillLight = new THREE.DirectionalLight(0x9db8ff, 0.9)
fillLight.position.set(-140, 90, 60)
scene.add(fillLight)

// ground grid on z = 0
const grid = new THREE.GridHelper(400, 40, 0x2a3648, 0x1e2836)
scene.add(grid)

const modelGroup = new THREE.Group()
scene.add(modelGroup)

const meshByBody = new Map<string, THREE.Mesh>()

function rebuildMeshes() {
  for (const m of meshByBody.values()) {
    modelGroup.remove(m)
    ;(m.material as THREE.Material).dispose()
  }
  meshByBody.clear()
  if (!evalResult) return
  for (const body of evalResult.bodies) {
    const geo = body.geometry
    if (!geo.getAttribute('normal')) geo.computeVertexNormals()
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(body.color),
      metalness: 0.15,
      roughness: 0.55,
      flatShading: false,
      side: THREE.DoubleSide,
    })
    const mesh = new THREE.Mesh(geo, mat)
    mesh.name = body.name
    mesh.userData.body = body.name
    modelGroup.add(mesh)
    meshByBody.set(body.name, mesh)
    // crisp edges
    const edges = new THREE.EdgesGeometry(geo, 28)
    const line = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0x0b1220, transparent: true, opacity: 0.55 }))
    mesh.add(line)
  }
}

function frameAll() {
  if (!evalResult || evalResult.bodies.length === 0) {
    controls.target.set(0, 0, 10)
    camera.position.set(120, -120, 95)
    controls.update()
    return
  }
  const box = new THREE.Box3().setFromObject(modelGroup)
  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const radius = Math.max(size.x, size.y, size.z, 5) * 0.5
  const dist = radius / Math.tan((camera.fov * Math.PI) / 360) * 1.9
  const dir = new THREE.Vector3(1, -1, 0.8).normalize()
  controls.target.copy(center)
  camera.position.copy(center).addScaledVector(dir, dist)
  camera.near = Math.max(0.01, dist / 500)
  camera.far = dist * 100
  camera.updateProjectionMatrix()
  controls.update()
}

function setView(kind: string) {
  const box = modelGroup.children.length ? new THREE.Box3().setFromObject(modelGroup) : new THREE.Box3(new THREE.Vector3(-20, -20, 0), new THREE.Vector3(20, 20, 20))
  const center = box.getCenter(new THREE.Vector3())
  const radius = Math.max(box.getSize(new THREE.Vector3()).length() * 0.5, 5)
  const dist = (radius / Math.tan((camera.fov * Math.PI) / 360)) * 1.7
  const dirs: Record<string, THREE.Vector3> = {
    iso: new THREE.Vector3(1, -1, 0.8).normalize(),
    top: new THREE.Vector3(0.001, -0.001, 1).normalize(),
    front: new THREE.Vector3(0, -1, 0.001).normalize(),
    right: new THREE.Vector3(1, 0, 0.001).normalize(),
  }
  if (kind === 'fit') return frameAll()
  const dir = dirs[kind] ?? dirs.iso
  controls.target.copy(center)
  camera.position.copy(center).addScaledVector(dir, dist)
  controls.update()
}

function onResize() {
  const w = viewport.clientWidth || 640
  const h = viewport.clientHeight || 480
  renderer.setSize(w, h)
  camera.aspect = w / h
  camera.updateProjectionMatrix()
}
window.addEventListener('resize', onResize)

function animate() {
  controls.update()
  renderer.render(scene, camera)
  requestAnimationFrame(animate)
}
animate()

/* ---------------- helpers ---------------- */
function toast(msg: string, isErr = false) {
  const el = document.createElement('div')
  el.className = 'toast' + (isErr ? ' err' : '')
  el.textContent = msg
  $('#toasts').appendChild(el)
  setTimeout(() => el.remove(), isErr ? 5000 : 2600)
}

function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

async function api(path: string, init?: RequestInit) {
  const res = await fetch('/api' + path, { headers: { 'Content-Type': 'application/json' }, ...init })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((body as any).error || `HTTP ${res.status}`)
  return body as any
}

/* ---------------- state sync ---------------- */
function setDoc(newDoc: DesignDoc, newDesign: ClientDesign) {
  const changed = newDesign.revision !== design.revision || newDesign.id !== design.id
  doc = newDoc
  design = newDesign
  if (!changed) return
  recompute()
}

function recompute() {
  if (evalResult) disposeResult(evalResult)
  try {
    evalResult = evaluateDocument(doc)
  } catch (e) {
    evalResult = null
    toast('Evaluate error: ' + (e as Error).message, true)
  }
  rebuildMeshes()
  renderAll()
}

async function refreshDesigns() {
  try {
    const r = await api('/designs')
    const sel = $('#design-select') as HTMLSelectElement
    sel.innerHTML = (r.designs as any[]).map((d) => `<option value="${esc(d.id)}">${esc(d.name)} <small>rev ${d.revision}</small></option>`).join('')
    sel.value = design.id
  } catch (e) {
    /* ignore */
  }
}

async function loadActive() {
  const r = await api('/designs/active')
  setDoc(r.doc, r.design)
  await refreshDesigns()
  if (design.revision < 0) (document.querySelector('#design-select') as HTMLSelectElement).value = design.id
  frameAll()
}

/** Reload the active design in place (used after the AI chat edited it). No camera jump. */
async function reloadActive() {
  try {
    const r = await api('/designs/active')
    setDoc(r.doc, r.design)
    await refreshDesigns()
  } catch {
    /* the 2s poll will pick it up anyway */
  }
}

async function poll() {
  if (polling || !design.id) return
  polling = true
  try {
    const meta = await api(`/designs/${design.id}?meta=1`)
    if (meta.design && meta.design.revision !== design.revision) {
      const full = await api(`/designs/${design.id}`)
      setDoc(full.doc, full.design)
      toast('Design updated (revision ' + meta.design.revision + ')')
      await refreshDesigns()
    }
  } catch {
    /* offline: ignore */
  } finally {
    polling = false
  }
}
setInterval(poll, 2000)

/* ---------------- commands ---------------- */
async function run(command: string, params: Record<string, unknown> = {}) {
  if (applying) return
  applying = true
  try {
    const r = await api(`/designs/${design.id}/commands`, { method: 'POST', body: JSON.stringify({ command, params }) })
    setDoc(r.doc, r.design)
    if (r.summary) setStatus(r.summary)
    await refreshDesigns()
    return r
  } catch (e) {
    toast((e as Error).message, true)
    return null
  } finally {
    applying = false
  }
}

/* ---------------- rendering panels ---------------- */
function setStatus(msg: string) {
  const el = document.getElementById('status-msg')
  if (el) el.textContent = msg
}

function renderAll() {
  renderTimeline()
  renderParams()
  renderBodies()
  renderStatus()
  ;($('#rev-badge') as HTMLElement).textContent = 'rev ' + design.revision
  const exportBtn = $('#btn-export') as HTMLAnchorElement
  exportBtn.href = `/api/designs/${design.id}/export.stl`
  exportBtn.setAttribute('download', (design.name || 'design').replace(/[^A-Za-z0-9_-]+/g, '_') + '.stl')
}

function renderTimeline() {
  const el = $('#timeline')
  if (!evalResult) {
    el.innerHTML = '<div class="empty">No model yet.</div>'
    return
  }
  if (doc.features.length === 0) {
    el.innerHTML = '<div class="empty">Empty timeline — add a shape from the toolbox or let an AI agent model via MCP.</div>'
    return
  }
  el.innerHTML = doc.features
    .map((f, i) => {
      const r = evalResult!.features[i]
      const cls = r?.status === 'error' ? 'err' : r?.status === 'suppressed' ? 'sup' : ''
      const detail = [f.type, f.operation && f.operation !== 'new' ? f.operation : null, f.targets && f.targets.length ? '→ ' + f.targets.join(', ') : null].filter(Boolean).join(' · ')
      return `<div class="tl-item ${cls}" data-id="${esc(f.id)}">
        <div class="tl-main" data-open="${esc(f.id)}">
          <div class="tl-name">${i + 1}. ${esc(f.name)}</div>
          <div class="tl-type">${esc(detail)}${r?.ms ? ` · ${r.ms.toFixed(0)}ms` : ''}</div>
          ${r?.status === 'error' ? `<div class="tl-err">${esc(r.error)}</div>` : ''}
        </div>
        <div class="tl-actions">
          <button title="Suppress / unsuppress" data-sup="${esc(f.id)}">${f.suppressed ? '▷' : '⏸'}</button>
          <button title="Move up" data-up="${esc(f.id)}">↑</button>
          <button title="Move down" data-down="${esc(f.id)}">↓</button>
          <button title="Delete" class="del" data-del="${esc(f.id)}">✕</button>
        </div>
      </div>`
    })
    .join('')

  el.querySelectorAll('[data-open]').forEach((n) =>
    n.addEventListener('click', () => {
      selectedFeature = n.getAttribute('data-open')
      openFeatureEditor(selectedFeature!)
    }),
  )
  el.querySelectorAll('[data-sup]').forEach((n) =>
    n.addEventListener('click', (ev) => {
      ev.stopPropagation()
      const id = n.getAttribute('data-sup')!
      const f = doc.features.find((x) => x.id === id)
      run('timeline.suppress', { feature: id, suppressed: !f?.suppressed })
    }),
  )
  el.querySelectorAll('[data-up]').forEach((n) =>
    n.addEventListener('click', async (ev) => {
      ev.stopPropagation()
      const id = n.getAttribute('data-up')!
      const idx = doc.features.findIndex((x) => x.id === id)
      if (idx > 0) await run('timeline.reorder', { feature: id, index: idx - 1 })
    }),
  )
  el.querySelectorAll('[data-down]').forEach((n) =>
    n.addEventListener('click', async (ev) => {
      ev.stopPropagation()
      const id = n.getAttribute('data-down')!
      const idx = doc.features.findIndex((x) => x.id === id)
      if (idx >= 0 && idx < doc.features.length - 1) await run('timeline.reorder', { feature: id, index: idx + 1 })
    }),
  )
  el.querySelectorAll('[data-del]').forEach((n) =>
    n.addEventListener('click', async (ev) => {
      ev.stopPropagation()
      if (!confirm('Delete this feature?')) return
      await run('timeline.delete', { feature: n.getAttribute('data-del') })
    }),
  )
}

function renderParams() {
  const el = $('#params-list')
  if (doc.parameters.length === 0) {
    el.innerHTML = '<div class="empty">No parameters. Add one below and use it in any dimension.</div>'
    return
  }
  el.innerHTML = doc.parameters
    .map((p) => {
      const resolved = evalResult?.params[p.name]
      const title = resolved !== undefined && typeof p.value === 'string' ? `= ${resolved}` : ''
      return `<div class="param-row" title="${esc(title)}">
        <span class="p-name">${esc(p.name)}</span>
        <input data-param="${esc(p.name)}" value="${esc(p.value)}" spellcheck="false" />
        <button class="x" title="Remove" data-param-del="${esc(p.name)}">✕</button>
      </div>`
    })
    .join('')
  el.querySelectorAll<HTMLInputElement>('[data-param]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const name = inp.getAttribute('data-param')!
      const r = await run('parameters.change', { changes: { [name]: inp.value.trim() } })
      if (!r) renderParams()
    })
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') (inp as HTMLInputElement).blur()
    })
  })
  el.querySelectorAll('[data-param-del]').forEach((n) =>
    n.addEventListener('click', () => run('parameters.remove', { name: n.getAttribute('data-param-del') })),
  )
}

function renderBodies() {
  const el = $('#bodies-list')
  if (!evalResult || evalResult.metrics.length === 0) {
    el.innerHTML = '<div class="empty">No bodies yet.</div>'
    return
  }
  el.innerHTML = evalResult.metrics
    .map(
      (m) => `<div class="body-row">
        <span class="dot" style="background:${esc(m.color)}"></span>
        <div class="b-main">
          <div class="b-name">${esc(m.name)}</div>
          <div class="b-meta">${m.volume_mm3.toLocaleString()} mm³ · ${m.triangles.toLocaleString()} tris${m.watertight ? '' : ' · ⚠ open mesh'}</div>
        </div>
        <button class="btn small" title="Rename body" data-body-rename="${esc(m.name)}">✎</button>
      </div>`,
    )
    .join('')
  el.querySelectorAll('[data-body-rename]').forEach((n) =>
    n.addEventListener('click', async () => {
      const from = n.getAttribute('data-body-rename')!
      const to = prompt('New body name', from)
      if (to && to.trim() && to.trim() !== from) await run('body.rename', { body: from, name: to.trim() })
    }),
  )
}

function renderStatus() {
  const el = $('#status')
  const t = evalResult?.total
  const errs = evalResult?.features.filter((f) => f.status === 'error').length ?? 0
  el.innerHTML = `<span class="pill live" id="live-pill" title="Changes from MCP tools appear here automatically">Connected · rev ${design.revision}</span>
    <span class="pill">${t ? `${t.bodies} bodies · ${t.volume_mm3.toLocaleString()} mm³ · ${t.triangles.toLocaleString()} tris` : 'no model'}</span>
    ${errs ? `<span class="pill" style="color:var(--err)">${errs} feature error${errs > 1 ? 's' : ''}</span>` : ''}
    <span class="pill" id="status-msg"></span>`
}

/* ---------------- feature editor modal ---------------- */
function closeModal() {
  $('#modal-root').classList.add('hidden')
  $('#modal-root').innerHTML = ''
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal()
})

function showModal(html: string) {
  const root = $('#modal-root')
  root.innerHTML = `<div class="modal">${html}</div>`
  root.classList.remove('hidden')
  root.querySelectorAll('[data-close]').forEach((n) => n.addEventListener('click', closeModal))
  root.addEventListener('click', (e) => {
    if (e.target === root) closeModal()
  })
}

function openFeatureEditor(id: string) {
  const f = doc.features.find((x) => x.id === id)
  if (!f) return
  const { id: _id, type, ...fields } = f as any
  const editable: Record<string, unknown> = { ...fields }
  delete editable.name
  showModal(`<div class="modal-head"><h3>Edit — ${esc(f.name)} <span class="badge">${esc(type)}</span></h3><button class="close" data-close title="Close">×</button></div>
    <div class="modal-body">
      <p>Feature fields as JSON. Numbers or expression strings (e.g. <code>"width / 2"</code>).</p>
      <textarea id="fe-json" spellcheck="false">${esc(JSON.stringify(editable, null, 1))}</textarea>
      <div class="modal-actions">
        <button class="btn" data-close>Cancel</button>
        <button class="btn primary" id="fe-save">Apply</button>
      </div>
    </div>`)
  $('#fe-save').addEventListener('click', async () => {
    try {
      const patch = JSON.parse(($('#fe-json') as HTMLTextAreaElement).value)
      const r = await run('timeline.edit', { feature: id, params: patch })
      if (r) closeModal()
    } catch (e) {
      toast('Invalid JSON: ' + (e as Error).message, true)
    }
  })
}

/* ---------------- Connect AI (MCP) modal ---------------- */
function mcpUrl() {
  return location.origin + '/mcp'
}

function showMcpModal() {
  const url = mcpUrl()
  const claudeCode = `claude mcp add --transport http solidcraft-web ${url}`
  const jsonConfig = JSON.stringify({ mcpServers: { 'solidcraft-web': { type: 'http', url } } }, null, 2)
  const tools = ['inspect_design', 'execute', 'batch', 'set_parameter', 'measure', 'undo', 'list_commands', 'describe_command', 'list_designs', 'new_design', 'open_design', 'export_stl']
  showModal(`<div class="modal-head"><h3>⚡ Connect an AI agent via MCP</h3><button class="close" data-close title="Close">×</button></div>
    <div class="modal-body">
      <p>SolidCraft Web には <strong>MCP (Model Context Protocol)</strong> サーバーが内蔵されています。Claude Code / Codex / Cursor などの MCP クライアントを下記エンドポイントに接続すると、AI がこのブラウザの設計を直接編集できます。</p>
      <h4>Endpoint — Streamable HTTP (MCP 2025-06-18 / 2025-03-26 / 2024-11-05)</h4>
      <div class="code-block"><pre id="mcp-endpoint">${esc(url)}</pre><button class="copy" data-copy="${esc(url)}">Copy</button></div>
      <h4>Claude Code</h4>
      <div class="code-block"><pre>${esc(claudeCode)}</pre><button class="copy" data-copy="${esc(claudeCode)}">Copy</button></div>
      <h4>MCP client config (JSON)</h4>
      <div class="code-block"><pre>${esc(jsonConfig)}</pre><button class="copy" data-copy="${esc(jsonConfig)}">Copy</button></div>
      <h4>Tools exposed</h4>
      <div class="mcp-tools">${tools.map((t) => `<code>${esc(t)}</code>`).join('')}</div>
      <div class="mcp-status" id="mcp-status"><span class="dot"></span><span class="txt">Checking endpoint…</span></div>
      <p style="margin-top:12px">AI からの編集はこの画面に 2 秒以内で反映されます（右下の <code>Connected</code> がライブ状態です）。<br/>Prompt example: <em>"Use solidcraft-web: inspect the design, then make a 80×50×6 plate named Plate with a 11 mm boss at the centre and four Ø9 mm corner holes, parameterised by width/depth/inset."</em></p>
    </div>`)
  $('#modal-root')
    .querySelectorAll<HTMLButtonElement>('.copy')
    .forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(b.getAttribute('data-copy') || '')
          b.textContent = 'Copied'
          setTimeout(() => (b.textContent = 'Copy'), 1500)
        } catch {
          toast('Copy failed — select and copy manually', true)
        }
      }),
    )
  // live check: MCP initialize
  fetch('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'solidcraft-web-ui', version: '1.0.0' } } }),
  })
    .then((r) => r.json())
    .then((r) => {
      const el = document.getElementById('mcp-status')
      if (!el) return
      if (r.result?.serverInfo) {
        el.classList.add('ok')
        el.querySelector('.txt')!.textContent = `MCP server is live — ${r.result.serverInfo.name} ${r.result.serverInfo.version} (protocol ${r.result.protocolVersion})`
      } else {
        el.classList.add('bad')
        el.querySelector('.txt')!.textContent = 'MCP server responded with an error'
      }
    })
    .catch(() => {
      const el = document.getElementById('mcp-status')
      if (el) {
        el.classList.add('bad')
        el.querySelector('.txt')!.textContent = 'MCP server unreachable'
      }
    })
}

/* ---------------- wire up ---------------- */
const NEW_SHAPES: Record<string, { command: string; params: Record<string, unknown> }> = {
  box: { command: 'solid.box', params: { length: 40, width: 30, height: 20 } },
  cylinder: { command: 'solid.cylinder', params: { radius: 10, height: 25 } },
  cone: { command: 'solid.cone', params: { radius: 12, height: 25 } },
  sphere: { command: 'solid.sphere', params: { radius: 15, center: [0, 0, 15] } },
  torus: { command: 'solid.torus', params: { radius: 18, tube: 5, center: [0, 0, 5] } },
  prism: { command: 'solid.prism', params: { sides: 6, radius: 15, height: 15 } },
  polygon: { command: 'solid.polygon', params: { points: [[0, 0], [40, 0], [40, 30], [0, 30]], depth: 10, holes: [{ type: 'circle', center: [20, 15], radius: 6 }] } },
}

document.querySelectorAll<HTMLButtonElement>('[data-add]').forEach((b) =>
  b.addEventListener('click', async () => {
    const spec = NEW_SHAPES[b.getAttribute('data-add')!]
    if (!spec) return
    const r = await run(spec.command, spec.params)
    if (r) frameAll()
  }),
)

$('#btn-undo').addEventListener('click', async () => {
  try {
    const r = await api(`/designs/${design.id}/undo`, { method: 'POST', body: JSON.stringify({ steps: 1 }) })
    setDoc(r.doc, r.design)
    toast('Undo → revision ' + r.design.revision)
    await refreshDesigns()
  } catch (e) {
    toast((e as Error).message, true)
  }
})

$('#btn-mcp').addEventListener('click', showMcpModal)

// In-app AI chat: the ChatGPT tool loop runs server-side (/api/ai/chat) and edits the active design
initChat({
  onDesignChanged: reloadActive,
})
$('#btn-new-design').addEventListener('click', async () => {
  const name = prompt('Design name', 'Part ' + ((doc.features.length ? 1 : 0) + Math.floor(Math.random() * 90 + 10)))
  if (!name) return
  const r = await api('/designs', { method: 'POST', body: JSON.stringify({ name }) })
  setDoc(r.doc, r.design)
  await refreshDesigns()
  frameAll()
})

;($('#design-select') as HTMLSelectElement).addEventListener('change', async (e) => {
  const id = (e.target as HTMLSelectElement).value
  const r = await api(`/designs/${id}/activate`, { method: 'POST', body: '{}' })
  setDoc(r.doc, r.design)
  frameAll()
})

$('#param-add').addEventListener('submit', async (e) => {
  e.preventDefault()
  const name = ($('#param-name') as HTMLInputElement).value.trim()
  const value = ($('#param-value') as HTMLInputElement).value.trim()
  if (!name || !value) return
  const r = await run('parameters.change', { changes: { [name]: value } })
  if (r) {
    ;($('#param-name') as HTMLInputElement).value = ''
    ;($('#param-value') as HTMLInputElement).value = ''
  }
})

document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => b.addEventListener('click', () => setView(b.getAttribute('data-view')!)))

// Double click a body to frame it
renderer.domElement.addEventListener('dblclick', () => frameAll())

loadActive().catch((e) => {
  toast('Failed to load design: ' + (e as Error).message, true)
  setStatus('load failed')
})
