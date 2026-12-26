// DOM test for the ChatGPT API key onboarding (tech touch):
//   status badge → first-run callout → spotlight tour → key input → connection test → save → MCP modal
// Runs src/client/guide.ts against jsdom with a stubbed fetch (no network, no browser).
import { JSDOM } from 'jsdom'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const html = `<!DOCTYPE html><html lang="ja"><body>
  <header id="topbar">
    <button id="btn-chat" class="btn primary">💬 AI チャット</button>
    <button id="btn-ai" class="btn ghost">🔑 ChatGPT キー</button>
    <button id="btn-mcp" class="btn primary">⚡ Connect AI (MCP)</button>
  </header>
  <div id="modal-root" class="hidden" role="dialog" aria-modal="true"></div>
  <div id="toasts" aria-live="assertive"></div>
</body></html>`

const dom = new JSDOM(html, { url: 'http://localhost:3000/', pretendToBeVisual: true })
const { window } = dom
globalThis.window = window
globalThis.document = window.document
globalThis.localStorage = window.localStorage
globalThis.location = window.location
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.HTMLElement = window.HTMLElement
globalThis.confirm = () => true
window.HTMLElement.prototype.scrollIntoView = function () {}
// fake layout: every element is a 100x30 box at (10, 10) so the tour has coordinates to work with
window.HTMLElement.prototype.getBoundingClientRect = function () {
  return { x: 10, y: 10, top: 10, left: 10, bottom: 40, right: 110, width: 100, height: 30, toJSON() {} }
}

/* ---------------- fetch stub ---------------- */
let configured = false
let lastTest = null
const calls = []
async function fakeFetch(url, init = {}) {
  const u = String(url)
  const method = (init.method || 'GET').toUpperCase()
  const body = init.body ? JSON.parse(init.body) : null
  calls.push({ url: u, method, body })
  const json = (status, data) => ({ ok: status < 400, status, json: async () => data })
  if (u === '/api/ai/status') {
    return json(200, {
      configured,
      source: configured ? 'app' : null,
      base_url: 'https://api.openai.com/v1',
      model: configured ? 'gpt-5-mini' : null,
      key_hint: configured ? 'sk-…abcd' : null,
      env_key_present: false,
      last_test: lastTest,
    })
  }
  if (u === '/api/ai/test') {
    if (body.api_key === 'sk-invalid-key-0000') {
      const test = { ok: false, at: new Date().toISOString(), base_url: 'https://api.openai.com/v1', status: 401, error: 'Incorrect API key provided', latency_ms: 50 }
      return json(200, { ok: false, test, status: { configured, source: null, base_url: 'https://api.openai.com/v1', model: null, key_hint: null, env_key_present: false, last_test: test } })
    }
    const test = { ok: true, at: new Date().toISOString(), base_url: 'https://api.openai.com/v1', model: 'gpt-5-mini', reply: 'pong', latency_ms: 120 }
    return json(200, { ok: true, test, status: { configured, source: null, base_url: 'https://api.openai.com/v1', model: null, key_hint: null, env_key_present: false, last_test: test } })
  }
  if (u === '/api/ai/key' && method === 'POST') {
    if (body.api_key === 'sk-invalid-key-0000') {
      return json(400, { error: '接続テストに失敗したため保存しませんでした: Incorrect API key provided', saved: false, test: { ok: false, status: 401, error: 'Incorrect API key provided', base_url: 'x', at: new Date().toISOString() } })
    }
    configured = true
    lastTest = { ok: true, at: new Date().toISOString(), base_url: 'https://api.openai.com/v1', model: 'gpt-5-mini', latency_ms: 120, reply: 'pong' }
    return json(200, { ok: true, saved: true, test: lastTest, status: { configured: true, source: 'app', base_url: 'https://api.openai.com/v1', model: 'gpt-5-mini', key_hint: 'sk-…abcd', env_key_present: false, last_test: lastTest } })
  }
  if (u === '/api/ai/key' && method === 'DELETE') {
    configured = false
    lastTest = null
    return json(200, { ok: true, status: { configured: false, source: null, base_url: 'https://api.openai.com/v1', model: null, key_hint: null, env_key_present: false, last_test: null } })
  }
  return json(404, { error: 'not stubbed: ' + u })
}
globalThis.fetch = fakeFetch
window.fetch = fakeFetch

/* ---------------- build guide.ts for node ---------------- */
const tmp = await mkdtemp(path.join(os.tmpdir(), 'sc-ui-test-'))
const out = path.join(tmp, 'guide.mjs')
await build({
  entryPoints: [path.resolve('src/client/guide.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile: out,
  logLevel: 'error',
})
const guide = await import(pathToFileURL(out).href)

let passed = 0
let failed = 0
function ok(cond, label) {
  if (cond) {
    passed++
    console.log('ok - ' + label)
  } else {
    failed++
    console.log('FAIL - ' + label)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]

/* ---------------- 1. init + status ---------------- */
let mcpModalShown = 0
guide.initGuide({ showMcpModal: () => mcpModalShown++ })
await sleep(30)
ok(calls.some((c) => c.url === '/api/ai/status'), 'initGuide fetches /api/ai/status')
ok($('#btn-ai').classList.contains('attn'), 'unconfigured → #btn-ai gets attention pulse class')
ok(($('#btn-ai').title || '').includes('API キー'), '#btn-ai tooltip describes the key guide')

/* ---------------- 2. first-run callout ---------------- */
guide.maybeShowGuideCallout()
ok(!!$('#guide-callout'), 'first-run callout is shown')
ok(document.body.contains($('#guide-callout')), 'callout attached to body')
$('#guide-callout [data-gc="start"]').click()
ok(document.body.classList.contains('tour-active'), '“ガイド開始” starts the spotlight tour')
ok(!$('#guide-callout'), 'callout is dismissed when the tour starts')
ok($('#tour-root') && !$('#tour-root').classList.contains('hidden'), 'tour overlay visible')
await sleep(40)

/* ---------------- 3. tour step 1 ---------------- */
ok($('.tour-count').textContent === 'STEP 1 / 7', 'tour shows STEP 1 / 7')
ok($('.tour-spot').style.display === 'block', 'step 1 spotlight targets a visible element (btn-ai)')
ok(($('.tour-spot').style.left || '') !== '' && $('.tour-tip').style.left !== '-9999px', 'spotlight + tooltip are positioned')
ok($('.tour-tip h3').textContent.includes('入口'), 'step 1 title points at the top-bar entry')

/* ---------------- 4. step 2 opens the guide modal ---------------- */
$('[data-tour="next"]').click()
await sleep(40)
ok($('.tour-count').textContent === 'STEP 2 / 7', 'next → STEP 2 / 7')
ok(!!$('.ai-guide'), 'step 2 opens the AI key guide modal')
ok(!!$('#ai-key-input') && $('#ai-key-input').type === 'password', 'API key input exists and is a password field')
ok($$('.ai-step').length === 4, 'guide has 4 numbered steps (get / input / secret / mcp)')
ok($('#ai-status-bar').textContent.includes('未設定'), 'status bar shows 未設定')

/* ---------------- 5. password toggle ---------------- */
$('#ai-key-toggle').click()
ok($('#ai-key-input').type === 'text', 'password toggle reveals the key')
$('#ai-key-toggle').click()
ok($('#ai-key-input').type === 'password', 'password toggle hides it again')

/* ---------------- 6. invalid key → contextual error, nothing saved ---------------- */
$('#ai-key-input').value = 'sk-invalid-key-0000'
$('#ai-btn-test').click()
await sleep(30)
ok($('#ai-test-result').textContent.includes('接続失敗') && $('#ai-test-result').textContent.includes('401'), 'invalid key → 接続失敗 (HTTP 401) shown')
ok($('#ai-test-result').textContent.includes('キーが無効'), '401 error carries a hint')
$('#ai-btn-save').click()
await sleep(30)
ok($('#ai-test-result').textContent.includes('保存しませんでした'), 'invalid key → save refused')
ok(calls.some((c) => c.url === '/api/ai/key' && c.method === 'POST' && c.body.api_key === 'sk-invalid-key-0000'), 'save posts the key to /api/ai/key (same origin)')
ok($('#ai-status-bar').textContent.includes('未設定'), 'status stays 未設定 after a failed save')

/* ---------------- 7. valid key → test ok → save ---------------- */
$('#ai-key-input').value = 'sk-test-valid-key-1234567890'
$('#ai-btn-test').click()
await sleep(30)
ok($('#ai-test-result').textContent.includes('接続成功') && $('#ai-test-result').textContent.includes('gpt-5-mini'), 'valid key → 接続成功 with detected model')
$('#ai-btn-save').click()
await sleep(40)
ok($('#ai-test-result').textContent.includes('保存しました'), 'valid key → saved message')
ok($('#ai-status-bar').textContent.includes('設定済み'), 'status bar switches to 設定済み')
ok(!$('#ai-status-bar').textContent.includes('sk-test-valid-key-1234567890'), 'full key is never rendered in the status bar')
ok($('#ai-status-bar').textContent.includes('sk-…abcd'), 'only the masked hint is shown')
ok(!$('#btn-ai').classList.contains('attn'), 'attention pulse is removed once configured')
ok($('#ai-key-input').value === '', 'key input is cleared after saving')
ok($('#ai-clear').style.display !== 'none', 'delete button is shown for app-stored keys')
ok(!document.body.textContent.includes('sk-test-valid-key-1234567890'), 'full key does not appear anywhere in the DOM')

/* ---------------- 8. tour steps 3..6 ---------------- */
$('[data-tour="next"]').click()
await sleep(30)
ok($('.tour-count').textContent === 'STEP 3 / 7', 'next → STEP 3 / 7 (connection test / save)')
ok($('.tour-tip h3').textContent.includes('接続テスト'), 'step 3 highlights the connection test')
$('[data-tour="next"]').click()
await sleep(30)
ok($('.tour-count').textContent === 'STEP 4 / 7', 'next → STEP 4 / 7 (worker secret)')
$('[data-tour="next"]').click()
await sleep(30)
ok($('.tour-count').textContent === 'STEP 5 / 7', 'next → STEP 5 / 7 (ChatGPT MCP connector)')
$('[data-tour="next"]').click()
await sleep(30)
ok($('.tour-count').textContent === 'STEP 6 / 7', 'next → STEP 6 / 7 (AI chat)')
ok($('.tour-tip h3').textContent.includes('AI チャット'), 'step 6 introduces the in-app AI chat')
ok($('#modal-root').classList.contains('hidden'), 'step 6 closes the guide modal so the top bar is visible')
$('[data-tour="next"]').click()
await sleep(30)
ok($('.tour-count').textContent === 'STEP 7 / 7', 'next → STEP 7 / 7 (done)')
ok($('.tour-tip h3').textContent.includes('準備完了'), 'final step is the completion card')
$('[data-tour="next"]').click()
await sleep(20)
ok(!document.body.classList.contains('tour-active'), '完了 ends the tour')
ok($('#tour-root').classList.contains('hidden'), 'tour overlay hidden after completion')
ok(!!$('.ai-guide'), 'guide modal is reopened after the tour (user can continue from the key form)')

/* ---------------- 9. modal still usable after the tour ---------------- */
$('#ai-key-input').value = 'sk-another-key-9999999999'
$('#ai-key-input').dispatchEvent(new window.Event('input'))
$('#ai-key-input').value = ''
$('#ai-btn-test').click()
await sleep(30)
ok($('#ai-test-result').textContent.includes('API キーを入力') || $('#ai-test-result').textContent.includes('接続'), 'test button handles an empty input gracefully')

/* ---------------- 10. MCP modal hand-off ---------------- */
$('#ai-open-mcp').click()
ok(mcpModalShown === 1, '“MCP 接続情報を表示” hands off to the MCP modal')
ok($('#modal-root').classList.contains('hidden'), 'guide modal is closed on hand-off')

/* ---------------- 11. re-open + delete ---------------- */
guide.openAiKeyModal()
await sleep(30)
ok(!!$('.ai-guide'), 'openAiKeyModal re-opens the guide')
$('#ai-clear').click()
await sleep(30)
ok(calls.some((c) => c.url === '/api/ai/key' && c.method === 'DELETE'), 'delete calls DELETE /api/ai/key')
ok($('#ai-status-bar').textContent.includes('未設定'), 'status returns to 未設定 after delete')

/* ---------------- 12. tour can be restarted from the modal footer ---------------- */
$('#ai-rerun-tour').click()
await sleep(40)
ok(document.body.classList.contains('tour-active') && $('.tour-count').textContent === 'STEP 1 / 7', '“ガイドツアーを開始” restarts the tour from step 1')
window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
ok(!document.body.classList.contains('tour-active'), 'Escape closes the tour')

await rm(tmp, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
console.log('UI GUIDE TEST PASSED')
