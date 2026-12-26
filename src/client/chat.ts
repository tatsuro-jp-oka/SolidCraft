/**
 * SolidCraft Web — in-app AI chat drawer (ChatGPT).
 *
 * The chat posts the transcript to POST /api/ai/chat. The server runs a tool
 * loop against the OpenAI-compatible API with the same 12 MCP tools the app
 * exposes (inspect_design, execute, batch, set_parameter, ...), so the AI
 * edits the active design directly. After a reply the design is reloaded
 * via deps.onDesignChanged().
 *
 * The API key never reaches the browser. When no key is configured the chat
 * routes the user to the key guide (deps.openKeyGuide()).
 */
import { $, esc, toast } from './ui'

export interface ChatDeps {
  /** Reload the active design after the AI changed it. */
  onDesignChanged: () => Promise<void> | void
  /** Open the ChatGPT API key setup guide. */
  openKeyGuide: () => void
}

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  toolCalls?: Array<{ name: string; ok: boolean; summary: string }>
  error?: boolean
}

interface ChatResponse {
  reply?: string
  tool_calls?: Array<{ name: string; ok: boolean; summary: string }>
  design?: { id: string; name: string; revision: number }
  changed?: boolean
  model?: string
  error?: string
  code?: string
}

const STORE_KEY = 'solidcraft.chat.v1'
const MAX_HISTORY = 20 // messages sent to the API (keeps context bounded)

let deps: ChatDeps = { onDesignChanged: () => {}, openKeyGuide: () => {} }
let messages: ChatMessage[] = []
let sending = false
let lastModel: string | null = null
let keyConfigured: boolean | null = null
let panelReady = false

/* ------------------------------------------------------------------ */
/* persistence (localStorage, best effort)                             */
/* ------------------------------------------------------------------ */

function loadMessages(): ChatMessage[] {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return []
    const p = JSON.parse(raw)
    if (!Array.isArray(p)) return []
    return p
      .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-40)
      .map((m: any) => ({
        role: m.role,
        content: String(m.content),
        toolCalls: Array.isArray(m.toolCalls) ? m.toolCalls.slice(0, 30) : undefined,
        error: !!m.error,
      }))
  } catch {
    return []
  }
}

function saveMessages() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(messages.slice(-40)))
  } catch {
    /* private mode / quota — ignore */
  }
}

/* ------------------------------------------------------------------ */
/* markup                                                              */
/* ------------------------------------------------------------------ */

const SUGGESTIONS = [
  '80×50×6 のプレートを作って（パラメータで寸法を変えられるように）',
  '中央に半径 8mm・高さ 14mm のボスを追加して',
  '四隅に Φ6mm の貫通穴を 4 つ開けて',
  '今の設計の寸法と体積を教えて',
]

function panelHtml(): string {
  return `<header class="chat-head">
      <div class="chat-title">💬 AI チャット <span id="chat-model" class="chat-model"></span></div>
      <button class="chat-close" id="chat-close" title="閉じる" aria-label="チャットを閉じる">×</button>
    </header>
    <div id="chat-msgs" class="chat-msgs" role="log" aria-live="polite" aria-label="チャットの履歴"></div>
    <div id="chat-suggest" class="chat-suggest"></div>
    <form id="chat-form" class="chat-form" autocomplete="off">
      <textarea id="chat-input" rows="2" placeholder="例: 80×50×6 のプレートを作って、四隅に Φ6 の穴を開けて" aria-label="AI へのメッセージ"></textarea>
      <button type="submit" id="chat-send" class="btn primary chat-send" title="送信 (Enter)">送信</button>
    </form>
    <div class="chat-note">Enter で送信 / Shift+Enter で改行 — AI はこの設計のタイムラインを直接編集します。<span id="chat-key-note"></span></div>`
}

function toolCallsHtml(calls?: ChatMessage['toolCalls']): string {
  if (!calls || !calls.length) return ''
  return `<div class="chat-tools">${calls
    .map(
      (c) =>
        `<span class="chat-tool ${c.ok ? 'ok' : 'bad'}" title="${esc(c.summary)}"><code>${esc(c.name)}</code> ${esc(
          c.summary.length > 46 ? c.summary.slice(0, 46) + '…' : c.summary,
        )}</span>`,
    )
    .join('')}</div>`
}

function messageHtml(m: ChatMessage): string {
  const cls = m.role === 'user' ? 'user' : 'assistant' + (m.error ? ' err' : '')
  // keep the AI reply readable: escape, then light markdown (bold + inline code + line breaks)
  const body =
    m.role === 'user'
      ? esc(m.content).replace(/\n/g, '<br>')
      : esc(m.content)
          .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\n/g, '<br>')
  return `<div class="chat-msg ${cls}">
      <div class="chat-bubble">${body}</div>
      ${m.role === 'assistant' ? toolCallsHtml(m.toolCalls) : ''}
    </div>`
}

function renderMessages() {
  const el = $('#chat-msgs')
  if (!el) return
  if (!messages.length) {
    el.innerHTML = `<div class="chat-empty">
        <div class="chat-empty-icon">◆</div>
        <h4>AI に話しかけてモデリング</h4>
        <p>下に作りたい形を書くだけで、AI が設計のタイムラインを直接編集します（<code>inspect_design</code> / <code>execute</code> / <code>set_parameter</code> などの MCP ツールを使用）。</p>
      </div>`
  } else {
    el.innerHTML = messages.map(messageHtml).join('')
  }
  el.scrollTop = el.scrollHeight
}

function renderSuggestions() {
  const el = $('#chat-suggest')
  if (!el) return
  if (messages.length) {
    el.innerHTML = ''
    el.classList.add('hidden')
    return
  }
  el.classList.remove('hidden')
  el.innerHTML = SUGGESTIONS.map((s) => `<button type="button" class="chat-chip" data-suggest="${esc(s)}">${esc(s)}</button>`).join('')
}

function renderKeyNote() {
  const el = $('#chat-key-note')
  if (!el) return
  el.innerHTML =
    keyConfigured === false
      ? ' <b style="color:var(--warn)">ChatGPT の API キーが未設定です</b> — <button type="button" class="chat-link" id="chat-open-key">🔑 キーを設定</button>'
      : ''
  const btn = document.getElementById('chat-open-key')
  if (btn) {
    btn.addEventListener('click', () => {
      deps.openKeyGuide()
    })
  }
}

function renderSending() {
  const el = $('#chat-msgs')
  const send = document.getElementById('chat-send') as HTMLButtonElement | null
  if (send) {
    send.disabled = sending
    send.textContent = sending ? '…' : '送信'
  }
  $('#chat-form')?.classList.toggle('busy', sending)
  if (el && sending) {
    const tip = document.createElement('div')
    tip.className = 'chat-msg assistant chat-typing'
    tip.id = 'chat-typing'
    tip.innerHTML = '<div class="chat-bubble"><span class="chat-dot"></span><span class="chat-dot"></span><span class="chat-dot"></span></div>'
    el.appendChild(tip)
    el.scrollTop = el.scrollHeight
  } else {
    document.getElementById('chat-typing')?.remove()
  }
}

/* ------------------------------------------------------------------ */
/* actions                                                             */
/* ------------------------------------------------------------------ */

async function refreshKeyState() {
  try {
    const res = await fetch('/api/ai/status', { headers: { Accept: 'application/json' } })
    if (!res.ok) return
    const st: any = await res.json()
    keyConfigured = !!st.configured
    if (st.model) lastModel = st.model
    const modelEl = document.getElementById('chat-model')
    if (modelEl) modelEl.textContent = st.configured && (st.model || lastModel) ? '· ' + (st.model || lastModel) : ''
    renderKeyNote()
  } catch {
    /* offline */
  }
}

async function send(text?: string) {
  if (sending) return
  const input = $('#chat-input') as HTMLTextAreaElement | null
  const content = (text ?? input?.value ?? '').trim()
  if (!content) {
    input?.focus()
    return
  }
  if (input) input.value = ''

  messages.push({ role: 'user', content })
  saveMessages()
  renderMessages()
  renderSuggestions()

  sending = true
  renderSending()

  try {
    const history = messages
      .filter((m) => !m.error)
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role, content: m.content }))
    const res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ messages: history }),
    })
    const body = (await res.json().catch(() => ({}))) as ChatResponse
    if (!res.ok) {
      if (body.code === 'no_key') {
        keyConfigured = false
        const errMsg = body.error || 'ChatGPT の API キーが設定されていません。'
        messages.push({ role: 'assistant', content: errMsg, error: true })
        saveMessages()
        sending = false
        renderSending()
        renderMessages()
        renderKeyNote()
        toast('先に ChatGPT の API キーを設定してください', true)
        deps.openKeyGuide()
        return
      }
      throw new Error(body.error || `HTTP ${res.status}`)
    }

    keyConfigured = true
    if (body.model) {
      lastModel = body.model
      const modelEl = document.getElementById('chat-model')
      if (modelEl) modelEl.textContent = '· ' + body.model
    }
    messages.push({
      role: 'assistant',
      content: body.reply || '(空の返答)',
      toolCalls: body.tool_calls && body.tool_calls.length ? body.tool_calls : undefined,
    })
    saveMessages()
    sending = false
    renderSending()
    renderMessages()
    const root = document.getElementById('chat-msgs')
    if (root) root.scrollTop = root.scrollHeight

    if (body.changed) {
      try {
        await deps.onDesignChanged()
      } catch {
        /* the 2s poll will pick it up anyway */
      }
    }
    void refreshKeyState()
  } catch (e) {
    sending = false
    renderSending()
    const msg = (e as Error).message || 'AI に接続できませんでした'
    messages.push({ role: 'assistant', content: '⚠ ' + msg, error: true })
    saveMessages()
    renderMessages()
    toast('チャット送信に失敗しました', true)
  }
}

function simplify(text: string): string {
  const t = text.trim()
  return t.length > 46 ? t.slice(0, 46) + '…' : t
}

/* ------------------------------------------------------------------ */
/* open / close                                                        */
/* ------------------------------------------------------------------ */

export function isChatOpen(): boolean {
  const el = document.getElementById('chat-panel')
  return !!el && !el.classList.contains('hidden')
}

export function openChat() {
  ensurePanel()
  const el = document.getElementById('chat-panel')!
  el.classList.remove('hidden')
  const btn = document.getElementById('btn-chat')
  btn?.classList.add('active')
  btn?.setAttribute('aria-expanded', 'true')
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  setTimeout(() => input?.focus(), 0)
  void refreshKeyState()
}

export function closeChat() {
  const el = document.getElementById('chat-panel')
  if (!el) return
  el.classList.add('hidden')
  const btn = document.getElementById('btn-chat')
  btn?.classList.remove('active')
  btn?.setAttribute('aria-expanded', 'false')
}

export function toggleChat() {
  if (isChatOpen()) closeChat()
  else openChat()
}

export function clearChat() {
  messages = []
  saveMessages()
  renderMessages()
  renderSuggestions()
}

/* ------------------------------------------------------------------ */
/* init                                                                */
/* ------------------------------------------------------------------ */

function wirePanel() {
  const sendBtn = document.getElementById('chat-send')
  const form = document.getElementById('chat-form') as HTMLFormElement | null
  const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
  const closeBtn = document.getElementById('chat-close')
  const suggest = document.getElementById('chat-suggest')

  form?.addEventListener('submit', (e) => {
    e.preventDefault()
    void send()
  })
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      void send()
    }
  })
  closeBtn?.addEventListener('click', closeChat)
  suggest?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest?.('[data-suggest]') as HTMLElement | null
    if (b) void send(b.getAttribute('data-suggest') || '')
  })
}

function ensurePanel() {
  if (panelReady) return
  panelReady = true
  let el = document.getElementById('chat-panel')
  if (!el) {
    el = document.createElement('aside')
    el.id = 'chat-panel'
    el.className = 'chat-panel hidden'
    el.setAttribute('aria-label', 'AI チャット')
    document.body.appendChild(el)
  }
  // index.html ships an empty <aside id="chat-panel"> — always fill it (idempotent).
  if (!el.querySelector('.chat-head')) el.innerHTML = panelHtml()
  wirePanel()
  messages = loadMessages()
  renderMessages()
  renderSuggestions()
  renderKeyNote()
}

export function initChat(d: ChatDeps) {
  deps = d
  ensurePanel()
  const btn = document.getElementById('btn-chat')
  btn?.addEventListener('click', toggleChat)
  void refreshKeyState()
}
