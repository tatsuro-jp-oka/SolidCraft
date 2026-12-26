import { JSDOM } from 'jsdom'
import { build } from 'esbuild'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

const html = readFileSync('public/index.html', 'utf8')
const dom = new JSDOM(html, { url: 'http://localhost:3000/', pretendToBeVisual: true })
const { window } = dom
globalThis.window = window
globalThis.document = window.document
globalThis.localStorage = window.localStorage
globalThis.location = window.location
globalThis.HTMLElement = window.HTMLElement
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)

const calls = []
let configured = false
let chatReply = { reply: 'プレートを作りました', tool_calls: [{ name: 'batch', ok: true, summary: '2 commands → rev 1' }], design: { id: 'd1', name: 'Part 1', revision: 1 }, changed: true, model: 'gpt-4o' }
window.fetch = globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const method = (init.method || 'GET').toUpperCase()
  calls.push({ url: u, method, body: init.body ? JSON.parse(init.body) : null })
  const json = (status, data) => ({ ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) })
  if (u === '/api/ai/status') return json(200, { configured, source: configured ? 'app' : null, base_url: 'https://api.openai.com/v1', model: 'gpt-4o', key_hint: 'sk-…abcd', env_key_present: false, last_test: null })
  if (u === '/api/ai/chat') {
    if (!configured) return json(400, { error: 'ChatGPT の API キーが設定されていません。', code: 'no_key' })
    return json(200, chatReply)
  }
  if (u === '/api/ai/key' && method === 'POST') {
    configured = true
    return json(200, { ok: true, saved: true, test: { ok: true, model: 'gpt-4o' }, status: { configured: true, model: 'gpt-4o' } })
  }
  return json(404, { error: 'not stubbed ' + u })
}

const tmp = await mkdtemp(path.join(os.tmpdir(), 'sc-chat-test-'))
const out = path.join(tmp, 'chat.mjs')
await build({ entryPoints: [path.resolve('src/client/chat.ts')], bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], outfile: out, logLevel: 'error' })
const chat = await import(pathToFileURL(out).href)

let passed = 0, failed = 0
const ok = (c, l) => { if (c) { passed++; console.log('ok - ' + l) } else { failed++; console.log('FAIL - ' + l) } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const $ = (s) => document.querySelector(s)

let designChanged = 0
chat.initChat({ onDesignChanged: () => { designChanged++ } })
await sleep(20)

ok(!!$('#chat-panel .chat-head'), 'index.html empty aside is now filled with the chat panel')
ok(!!$('#chat-input'), 'chat input exists')
ok(!!$('#chat-send'), 'chat send button exists')

$('#btn-chat').click()
ok(!$('#chat-panel').classList.contains('hidden'), '#btn-chat opens the chat panel')
ok($('#chat-msgs').textContent.includes('AI に話しかけてモデリング'), 'empty state is rendered')

// no key → chat API 400 no_key → inline key setup opens
$('#chat-input').value = '60x40x5 のプレートを作って'
$('#chat-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
await sleep(30)
ok(calls.some((c) => c.url === '/api/ai/chat' && c.method === 'POST'), 'submit posts to /api/ai/chat')
ok(calls.some((c) => c.url === '/api/ai/chat' && c.body?.messages?.[0]?.content === '60x40x5 のプレートを作って'), 'message content is sent')
ok($('#chat-keysetup').classList.contains('open'), 'no_key → opens the inline key setup form')
$('#chat-key-input').value = 'sk-test-1234567890'
$('#chat-key-save').click()
await sleep(30)
ok(calls.some((c) => c.url === '/api/ai/key' && c.method === 'POST' && c.body?.api_key === 'sk-test-1234567890'), 'key form posts to /api/ai/key')
ok(configured, 'key saved → chat is configured')
ok($('#chat-msgs').textContent.includes('API キーが設定されていません'), 'no_key error is shown in the transcript')

// now with key → reply + tool chips + design reload
$('#chat-input').value = 'プレートを作って'
$('#chat-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
await sleep(60)
ok($('#chat-msgs').textContent.includes('プレートを作りました'), 'assistant reply is rendered')
ok(!!$('.chat-tool'), 'tool call chips are rendered')
ok($('.chat-tool').textContent.includes('batch'), 'tool chip shows the tool name')
ok(designChanged === 1, 'changed=true → onDesignChanged called')

// history persisted
ok((localStorage.getItem('solidcraft.chat.v1') || '').includes('プレートを作りました'), 'chat history is saved to localStorage')

// suggestion chip (chips only show in the empty state → clear the transcript first)
chat.clearChat()
await sleep(5)
ok(!!$('#chat-suggest .chat-chip'), 'suggestion chips appear again after clearing the chat')
const before = calls.filter((c) => c.url === '/api/ai/chat').length
$('#chat-suggest .chat-chip').click()
await sleep(60)
ok(calls.filter((c) => c.url === '/api/ai/chat').length === before + 1, 'suggestion chip sends a message')

// close
$('#chat-close').click()
ok($('#chat-panel').classList.contains('hidden'), '#chat-close closes the panel')

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
