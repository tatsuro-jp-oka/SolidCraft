/**
 * SolidCraft Web — ChatGPT (OpenAI) API key onboarding ("tech touch").
 *
 *   openAiKeyModal()          the in-app setup card: get a key → paste → connection test → save,
 *                             plus the Worker-secret alternative and the ChatGPT MCP connector steps
 *   startTour()               spotlight-guided walkthrough of the key entry flow (5 steps)
 *   maybeShowGuideCallout()   one-time callout bubble anchored to the "🔑 ChatGPT キー" button
 *
 * Security: the key is only ever sent to this same origin (POST /api/ai/key) and is stored
 * server-side (D1 settings, or the Worker secret / env OPENAI_API_KEY, which takes precedence).
 * Status responses carry a masked hint only — the full key is never returned to the browser.
 */
import { esc, toast, showModal, closeModal } from './ui'

interface AiTest {
  ok: boolean
  at: string
  base_url: string
  model?: string
  models?: string[]
  reply?: string
  latency_ms?: number
  status?: number
  error?: string
}

interface AiStatus {
  configured: boolean
  source: 'env' | 'app' | null
  base_url: string
  model: string | null
  key_hint: string | null
  env_key_present: boolean
  last_test: AiTest | null
}

export interface GuideDeps {
  showMcpModal: () => void
  /** Open the in-app AI chat drawer (after the key is saved). */
  openChat?: () => void
}

let deps: GuideDeps = { showMcpModal: () => {} }
let status: AiStatus | null = null
let statusLoaded = false
let calloutEl: HTMLElement | null = null
let calloutAttempts = 0

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

const PREF_KEY = 'solidcraft.guide.v1'

function guidePrefs(): { callout: boolean; tour: boolean } {
  try {
    const raw = localStorage.getItem(PREF_KEY)
    const p = raw ? JSON.parse(raw) : {}
    return { callout: !!p.callout, tour: !!p.tour }
  } catch {
    return { callout: false, tour: false }
  }
}

function setGuidePref(key: 'callout' | 'tour') {
  try {
    const p = guidePrefs()
    p[key] = true
    localStorage.setItem(PREF_KEY, JSON.stringify(p))
  } catch {
    /* private mode — ignore */
  }
}

function fmtTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

async function apiPost(path: string, body?: unknown, method = 'POST'): Promise<{ ok: boolean; status: number; body: any }> {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, body: json }
}

/* ------------------------------------------------------------------ */
/* status                                                              */
/* ------------------------------------------------------------------ */

function statusHtml(): string {
  if (!statusLoaded) return '<span class="ai-status-text">状態を確認中…</span>'
  if (!status) return '<span class="ai-status-text">状態を取得できませんでした（サーバーに接続できません）</span>'
  const st = status
  const last = st.last_test
  const lastHtml = last
    ? last.ok
      ? `<span class="ai-last ok">✓ 直近の接続テスト成功 — ${esc(last.model ?? 'モデル不明')} · ${last.latency_ms ?? '—'} ms · ${esc(fmtTime(last.at))}</span>`
      : `<span class="ai-last bad">✗ 直近の接続テスト失敗 — ${esc(last.error ?? 'unknown error')} · ${esc(fmtTime(last.at))}</span>`
    : ''
  if (!st.configured) {
    return `<span class="ai-badge off">⚪ 未設定</span>
      <span class="ai-status-text">手順 1 → 2 で API キーを入力してください。キーはサーバー側にのみ保存され、画面には再表示されません。</span>${lastHtml}`
  }
  const where = st.source === 'env' ? 'Worker の secret / 環境変数 <code>OPENAI_API_KEY</code>' : 'このアプリ（D1）に保存'
  const extra: string[] = []
  extra.push(`保存先: ${where}`)
  extra.push(`キー: <code>${esc(st.key_hint ?? '')}</code>`)
  extra.push(`ベース URL: <code>${esc(st.base_url)}</code>`)
  if (st.model) extra.push(`モデル: <code>${esc(st.model)}</code>`)
  if (st.source === 'env' && st.key_hint) extra.push('<span class="ai-note-inline">secret が優先されます</span>')
  return `<span class="ai-badge on">🟢 設定済み</span>
    <span class="ai-status-text">${extra.join(' ｜ ')}</span>${lastHtml}`
}

function renderStatusBar(modal?: HTMLElement | null) {
  const scope: ParentNode = modal ?? document
  const bar = scope.querySelector('#ai-status-bar') as HTMLElement | null
  if (bar) bar.innerHTML = statusHtml()
  const base = scope.querySelector('#ai-base-input') as HTMLInputElement | null
  if (base && status && !base.value) base.placeholder = status.base_url || 'https://api.openai.com/v1'
  const model = scope.querySelector('#ai-model-input') as HTMLInputElement | null
  if (model && status && !model.value) model.placeholder = status.model || '空欄 = 自動検出'
  const clear = scope.querySelector('#ai-clear') as HTMLButtonElement | null
  if (clear) clear.style.display = status?.source === 'app' ? '' : 'none'
}

function refreshAiBadge() {
  const btn = document.getElementById('btn-ai')
  if (!btn) return
  const unconfigured = statusLoaded && !!status && !status.configured
  btn.classList.toggle('attn', unconfigured)
  btn.title =
    status && status.configured
      ? `ChatGPT (OpenAI) API キー: 設定済み（${status.key_hint ?? ''}）— クリックで設定ガイド`
      : 'ChatGPT (OpenAI) API キーの設定ガイド（キーの入力はこちら）'
}

async function refreshStatus(modal?: HTMLElement | null) {
  try {
    const res = await fetch('/api/ai/status', { headers: { Accept: 'application/json' } })
    if (res.ok) {
      status = (await res.json()) as AiStatus
      statusLoaded = true
    }
  } catch {
    /* offline: keep the previous state */
  }
  renderStatusBar(modal ?? null)
  refreshAiBadge()
}

/* ------------------------------------------------------------------ */
/* AI key modal                                                        */
/* ------------------------------------------------------------------ */

function aiModalHtml(): string {
  const endpoint = location.origin + '/mcp'
  const wranglerCmd = 'npx wrangler pages secret put OPENAI_API_KEY --project-name solidcraft-web'
  const gskCmd = 'gsk hosted secret_put --name OPENAI_API_KEY --value "$OPENAI_API_KEY"'
  const devVars = 'OPENAI_API_KEY=sk-...\nOPENAI_BASE_URL=https://api.openai.com/v1'
  return `<div class="modal-head">
      <h3>🔑 ChatGPT (OpenAI) API キーの設定ガイド</h3>
      <button class="close" data-close title="閉じる (Esc)">×</button>
    </div>
    <div class="modal-body ai-guide">
      <div id="ai-status-bar" class="ai-status-bar">${statusHtml()}</div>
      <ol class="ai-steps">
        <li class="ai-step" id="ai-get-section">
          <div class="ai-step-head"><span class="ai-step-no">1</span><h4>API キーを取得する</h4></div>
          <div class="ai-step-body">
            <ol class="ai-sublist">
              <li><a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener noreferrer">platform.openai.com/api-keys</a> を開いてログイン</li>
              <li><b>Create new secret key</b> をクリックし、名前（例: <code>solidcraft-web</code>）を付けて作成</li>
              <li>表示された <code>sk-…</code> をコピー（<b>この画面を閉じると二度と表示されません</b>）</li>
            </ol>
            <p class="ai-note">⚠ ChatGPT の月額プラン（Plus / Pro など）と API キーは別課金です。API を使うには OpenAI Platform の <b>Billing</b> で支払い方法の登録（クレジット / プリペイド）が必要です。</p>
            <a class="btn small" href="https://platform.openai.com/api-keys" target="_blank" rel="noopener noreferrer">↗ OpenAI API Keys を開く</a>
          </div>
        </li>
        <li class="ai-step" id="ai-input-section">
          <div class="ai-step-head"><span class="ai-step-no">2</span><h4>キーを入力 → 接続テスト → 保存</h4></div>
          <div class="ai-step-body">
            <div class="ai-field">
              <label for="ai-key-input">API キー</label>
              <div class="ai-input-row">
                <input id="ai-key-input" type="password" placeholder="sk-..." spellcheck="false" autocomplete="off" aria-describedby="ai-key-note" />
                <button class="btn small" id="ai-key-toggle" type="button" title="キーを表示 / 非表示">👁</button>
              </div>
              <span id="ai-key-note" class="ai-note-inline">キーはサーバー側にだけ保存され、画面には二度と表示されません（マスク表示のみ）。</span>
            </div>
            <details class="ai-advanced" id="ai-advanced">
              <summary>詳細設定（ベース URL / モデル）</summary>
              <div class="ai-field">
                <label for="ai-base-input">ベース URL</label>
                <input id="ai-base-input" spellcheck="false" placeholder="https://api.openai.com/v1" />
              </div>
              <div class="ai-field">
                <label for="ai-model-input">モデル（任意）</label>
                <input id="ai-model-input" spellcheck="false" placeholder="空欄 = 自動検出" />
              </div>
              <span class="ai-note-inline">OpenAI 互換のプロキシ / ゲートウェイを使う場合はベース URL を変更してください。</span>
            </details>
            <div class="ai-actions">
              <button class="btn" id="ai-btn-test" type="button">🔌 接続テスト</button>
              <button class="btn primary" id="ai-btn-save" type="button">💾 保存して有効化</button>
            </div>
            <div id="ai-test-result" class="ai-result" aria-live="polite"></div>
          </div>
        </li>
        <li class="ai-step" id="ai-secret-section">
          <div class="ai-step-head"><span class="ai-step-no">3</span><h4>Worker の secret として設定する（本番向け・任意）</h4></div>
          <div class="ai-step-body">
            <p>画面から保存する代わりに、<code>OPENAI_API_KEY</code> を環境変数 / secret として渡すこともできます。<b>secret が設定されている場合は、そちらが優先されます。</b></p>
            <h4>Cloudflare Pages（自分のアカウント）</h4>
            <div class="code-block"><pre>${esc(wranglerCmd)}</pre><button class="copy" data-copy="${esc(wranglerCmd)}">Copy</button></div>
            <h4>Genspark Hosted Deploy</h4>
            <div class="code-block"><pre>${esc(gskCmd)}</pre><button class="copy" data-copy="${esc(gskCmd)}">Copy</button></div>
            <h4>ローカル開発（.dev.vars — gitignore 済み）</h4>
            <div class="code-block"><pre>${esc(devVars)}</pre><button class="copy" data-copy="${esc(devVars)}">Copy</button></div>
            <p class="ai-note">Genspark の <b>API Keys タブ → Inject</b> でも sandbox に <code>OPENAI_API_KEY</code> / <code>OPENAI_BASE_URL</code> が注入されます（<code>~/.genspark_llm.yaml</code>）。Worker に渡すには上の secret か <code>.dev.vars</code> へ転記してください。</p>
          </div>
        </li>
        <li class="ai-step" id="ai-mcp-section">
          <div class="ai-step-head"><span class="ai-step-no">4</span><h4>ChatGPT から SolidCraft を操作する（MCP コネクタ）</h4></div>
          <div class="ai-step-body">
            <p>ChatGPT の<b>カスタム MCP コネクタ</b>にこのアプリの <code>/mcp</code> を登録すると、ChatGPT が同じタイムラインを直接編集できます。<b>コネクタ登録に API キーは不要です</b>（公開 HTTPS URL であることが条件）。</p>
            <div class="code-block"><pre id="ai-mcp-url">${esc(endpoint)}</pre><button class="copy" data-copy="${esc(endpoint)}">Copy</button></div>
            <ol class="ai-sublist">
              <li>ChatGPT（Web）を開き、<b>設定 → コネクタ（Connectors / Apps）</b> へ</li>
              <li><b>カスタム MCP サーバーを追加</b>（表示されない場合は Developer mode を有効化）</li>
              <li>名前: <code>SolidCraft Web</code>、URL: 上記エンドポイント（認証なし）で保存</li>
              <li>会話で「solidcraft-web の設計を inspect して、80×50×6 のプレートを作って」のように頼む</li>
            </ol>
            <div class="ai-actions">
              <button class="btn small" id="ai-open-mcp" type="button">⚡ MCP 接続情報（Claude Code 等）を表示</button>
            </div>
            <p class="ai-note">いま開いている URL（<code>${esc(location.origin)}</code>）が使われます。sandbox のプレビュー URL は sandbox の稼働中のみ有効なので、本番運用ではデプロイ後の URL を登録してください。</p>
          </div>
        </li>
      </ol>
      <div class="modal-actions ai-footer">
        <button class="btn ghost small" id="ai-rerun-tour" type="button">🪄 ガイドツアーを開始</button>
        <button class="btn primary small" id="ai-open-chat" type="button">💬 AI チャットを開く</button>
        <button class="btn small" id="ai-refresh" type="button">↻ 状態を再確認</button>
        <button class="btn small danger" id="ai-clear" type="button">🗑 保存したキーを削除</button>
        <button class="btn primary" data-close type="button">閉じる</button>
      </div>
    </div>`
}

function setBusy(modal: HTMLElement, busy: boolean) {
  modal
    .querySelectorAll<HTMLButtonElement>('#ai-btn-test, #ai-btn-save, #ai-clear, #ai-refresh')
    .forEach((b) => (b.disabled = busy))
  modal.classList.toggle('ai-busy', busy)
}

function testResultHtml(t: AiTest | null | undefined): string {
  if (!t) return ''
  if (t.ok) {
    return `<div class="ai-res-ok">✓ 接続成功 — モデル <code>${esc(t.model ?? '')}</code>・${t.latency_ms ?? '—'} ms${t.reply ? `・返答「${esc(t.reply)}」` : ''}</div>`
  }
  const code = t.status ? ` (HTTP ${t.status})` : ''
  let hint = ''
  if (t.status === 401) hint = ' — キーが無効か期限切れです。新しいキーを発行してください。'
  else if (t.status === 403) hint = ' — このキーではそのモデルを利用できません。'
  else if (t.status === 429) hint = ' — レート制限、またはクレジット残高の不足です。'
  return `<div class="ai-res-bad">✗ 接続失敗${code} — ${esc(t.error ?? 'unknown error')}${hint}</div>`
}

function wireAiModal(modal: HTMLElement) {
  const keyInput = modal.querySelector<HTMLInputElement>('#ai-key-input')!
  const baseInput = modal.querySelector<HTMLInputElement>('#ai-base-input')!
  const modelInput = modal.querySelector<HTMLInputElement>('#ai-model-input')!
  const testBtn = modal.querySelector<HTMLButtonElement>('#ai-btn-test')!
  const saveBtn = modal.querySelector<HTMLButtonElement>('#ai-btn-save')!
  const result = modal.querySelector<HTMLElement>('#ai-test-result')!
  const toggle = modal.querySelector<HTMLButtonElement>('#ai-key-toggle')!

  toggle.addEventListener('click', () => {
    keyInput.type = keyInput.type === 'password' ? 'text' : 'password'
    toggle.textContent = keyInput.type === 'password' ? '👁' : '🙈'
  })

  const payload = () => {
    const body: Record<string, string> = {}
    const k = keyInput.value.trim()
    if (k) body.api_key = k
    const b = baseInput.value.trim()
    if (b) body.base_url = b
    const m = modelInput.value.trim()
    if (m) body.model = m
    return body
  }

  testBtn.addEventListener('click', async () => {
    if (!keyInput.value.trim() && !status?.configured) {
      result.innerHTML = '<div class="ai-res-warn">API キーを入力してください（手順 1 で取得できます）。</div>'
      keyInput.focus()
      return
    }
    setBusy(modal, true)
    result.innerHTML = '<span class="ai-spin">⏳ サーバーから OpenAI へ接続をテスト中…</span>'
    try {
      const r = await apiPost('/ai/test', payload())
      if (r.body.status) {
        status = r.body.status
        statusLoaded = true
        renderStatusBar(modal)
        refreshAiBadge()
      }
      if (r.body.test) result.innerHTML = testResultHtml(r.body.test)
      else result.innerHTML = `<div class="ai-res-bad">✗ ${esc(r.body.error ?? 'テストに失敗しました')}</div>`
    } catch (e) {
      result.innerHTML = `<div class="ai-res-bad">✗ ${esc((e as Error).message)}</div>`
    } finally {
      setBusy(modal, false)
    }
  })

  saveBtn.addEventListener('click', async () => {
    const k = keyInput.value.trim()
    if (!k) {
      result.innerHTML = status?.configured
        ? '<div class="ai-res-warn">別のキーに変更する場合は、新しい API キーを入力してから保存してください。</div>'
        : '<div class="ai-res-warn">API キーを入力してください（手順 1 で取得できます）。</div>'
      keyInput.focus()
      return
    }
    setBusy(modal, true)
    result.innerHTML = '<span class="ai-spin">⏳ 接続テスト → 保存を実行中…</span>'
    try {
      const r = await apiPost('/ai/key', payload())
      if (r.body.status) {
        status = r.body.status
        statusLoaded = true
        renderStatusBar(modal)
        refreshAiBadge()
      }
      if (r.body.saved) {
        keyInput.value = ''
        result.innerHTML = `${testResultHtml(r.body.test)}<div class="ai-res-ok">✓ サーバー側に保存しました。以降はこの設定が使われます。</div>`
        toast('ChatGPT API キーを保存しました ✓')
      } else {
        result.innerHTML = `<div class="ai-res-bad">✗ ${esc(r.body.error ?? '保存できませんでした')}</div>${testResultHtml(r.body.test)}`
      }
    } catch (e) {
      result.innerHTML = `<div class="ai-res-bad">✗ ${esc((e as Error).message)}</div>`
    } finally {
      setBusy(modal, false)
    }
  })

  modal.querySelector('#ai-refresh')!.addEventListener('click', async () => {
    setBusy(modal, true)
    await refreshStatus(modal)
    result.innerHTML = '<div class="ai-res-ok">↻ 状態を更新しました</div>'
    setBusy(modal, false)
  })

  modal.querySelector('#ai-clear')!.addEventListener('click', async () => {
    if (!confirm('このアプリ（D1）に保存した OpenAI API キーを削除しますか？')) return
    setBusy(modal, true)
    try {
      const r = await apiPost('/ai/key', undefined, 'DELETE')
      if (r.body.status) {
        status = r.body.status
        renderStatusBar(modal)
        refreshAiBadge()
      }
      result.innerHTML = '<div class="ai-res-ok">🗑 保存したキーを削除しました</div>'
      toast('保存した API キーを削除しました')
    } catch (e) {
      result.innerHTML = `<div class="ai-res-bad">✗ ${esc((e as Error).message)}</div>`
    } finally {
      setBusy(modal, false)
    }
  })

  modal.querySelector('#ai-open-mcp')!.addEventListener('click', () => {
    if (tourActive()) finishTour(false)
    closeModal()
    deps.showMcpModal()
  })

  modal.querySelector('#ai-rerun-tour')!.addEventListener('click', () => {
    startTour()
  })

  modal.querySelector('#ai-open-chat')!.addEventListener('click', () => {
    if (tourActive()) finishTour(false)
    closeModal()
    if (deps.openChat) deps.openChat()
  })
}

export function openAiKeyModal() {
  hideCallout()
  setGuidePref('callout')
  const root = document.getElementById('modal-root')
  const existing = root?.querySelector<HTMLElement>('.ai-guide')
  if (existing) {
    // Already showing the guide — keep what the user typed, just refresh the status.
    void refreshStatus(existing.closest('.modal') as HTMLElement | null)
    return
  }
  const modal = showModal(aiModalHtml())
  wireAiModal(modal)
  renderStatusBar(modal)
  void refreshStatus(modal)
}

/* ------------------------------------------------------------------ */
/* spotlight tour                                                      */
/* ------------------------------------------------------------------ */

interface TourStep {
  target?: () => HTMLElement | null
  placement?: 'top' | 'bottom'
  title: string
  body: string
  before?: () => void
}

const TOUR_STEPS: TourStep[] = [
  {
    target: () => document.getElementById('btn-ai'),
    placement: 'bottom',
    title: '① ChatGPT API キーの入口はここ',
    body: 'トップバーの <b>「🔑 ChatGPT キー」</b> が、API キー設定ガイドの入口です。このガイドはいつでもこのボタンから再表示できます。',
  },
  {
    target: () => document.getElementById('ai-key-input'),
    placement: 'bottom',
    title: '② API キーを貼り付ける',
    body: 'OpenAI の <code>platform.openai.com/api-keys</code> で「Create new secret key」から発行した <code>sk-…</code> を、この入力欄に貼り付けます。キーは<b>サーバー側にだけ保存</b>され、画面には二度と表示されません。',
    before: () => openAiKeyModal(),
  },
  {
    target: () => document.getElementById('ai-btn-test'),
    placement: 'bottom',
    title: '③ 接続テスト → 保存して有効化',
    body: '<b>「接続テスト」</b>を押すと、サーバーから OpenAI へ ping して疎通を確認します。成功したら<b>「保存して有効化」</b>を押せば設定完了です。',
  },
  {
    target: () => document.getElementById('ai-secret-section'),
    placement: 'top',
    title: '④ 本番は Worker の secret に置く（上級）',
    body: 'Cloudflare の <b>secret</b>（<code>OPENAI_API_KEY</code>）や Genspark の API Keys タブから注入する方法もあります。secret が設定されている場合は、そちらが優先されます。',
  },
  {
    target: () => document.getElementById('ai-mcp-section'),
    placement: 'top',
    title: '⑤ ChatGPT から SolidCraft を操作する',
    body: 'ChatGPT の<b>カスタム MCP コネクタ</b>にこのアプリの <code>/mcp</code> を登録すると、ChatGPT が同じタイムラインを直接編集できます（コネクタ登録に API キーは不要）。',
  },
  {
    target: () => document.getElementById('btn-chat'),
    placement: 'bottom',
    title: '⑥ AI チャットでモデリング開始',
    body: 'トップバーの <b>「💬 AI チャット」</b> を押すと、右下にチャット画面が開きます。「80×50×6 のプレートを作って」のように話すだけで、AI が設計のタイムラインを直接編集します。',
    before: () => {
      // the modal covers the top bar — close it so the button is visible
      reopenGuideAfterTour = true
      document.body.classList.remove('tour-active')
      closeModal()
      document.body.classList.add('tour-active')
    },
  },
  {
    title: '準備完了 🎉',
    body: 'キーを入力して「接続テスト」→「保存して有効化」を実行すれば完了です。<br>あとは <b>「💬 AI チャット」</b> で話しかけるだけ。このガイドは <b>「🔑 ChatGPT キー」</b> ボタンからいつでも再表示できます。',
  },
]

let tourOverlay: HTMLElement | null = null
let tourIndex = 0
let tourSteps: TourStep[] = []
/** true while the chat step has closed the guide modal to reveal the top bar */
let reopenGuideAfterTour = false

function tourActive(): boolean {
  return document.body.classList.contains('tour-active')
}

function ensureOverlay(): HTMLElement {
  if (tourOverlay) return tourOverlay
  const el = document.createElement('div')
  el.id = 'tour-root'
  el.className = 'hidden'
  el.innerHTML = `<div class="tour-spot"></div><div class="tour-tip" role="dialog" aria-label="ガイド"></div>`
  el.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest?.('[data-tour]') as HTMLElement | null
    if (!b) return
    const act = b.getAttribute('data-tour')
    if (act === 'next') {
      if (tourIndex >= tourSteps.length - 1) finishTour(false)
      else showTourStep(tourIndex + 1)
    } else if (act === 'prev') {
      if (tourIndex > 0) showTourStep(tourIndex - 1)
    } else if (act === 'skip') {
      finishTour(true)
    }
  })
  document.body.appendChild(el)
  tourOverlay = el
  return el
}

function positionTour() {
  if (!tourActive() || !tourOverlay) return
  const step = tourSteps[tourIndex]
  if (!step) return
  const spot = tourOverlay.querySelector('.tour-spot') as HTMLElement
  const tip = tourOverlay.querySelector('.tour-tip') as HTMLElement
  const vw = window.innerWidth
  const vh = window.innerHeight
  let target: HTMLElement | null = step.target?.() ?? null
  if (target) {
    const r0 = target.getBoundingClientRect()
    if (r0.top < 4 || r0.bottom > vh - 4 || r0.left < 0 || r0.right > vw) {
      target.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
    const r = target.getBoundingClientRect()
    const pad = 6
    spot.style.display = 'block'
    spot.style.left = Math.max(2, r.left - pad) + 'px'
    spot.style.top = Math.max(2, r.top - pad) + 'px'
    spot.style.width = Math.max(8, r.width + pad * 2) + 'px'
    spot.style.height = Math.max(8, r.height + pad * 2) + 'px'
    tourOverlay.classList.remove('dim')

    const tw = tip.offsetWidth
    const th = tip.offsetHeight
    const gap = 12
    const preferTop = step.placement === 'top' || (r.bottom + th + gap > vh - 8 && r.top > th + gap)
    let top = preferTop ? r.top - th - gap : r.bottom + gap
    if (top < 8) top = Math.min(vh - th - 8, r.bottom + gap)
    if (top + th > vh - 8) top = Math.max(8, vh - th - 8)
    let left = r.left + r.width / 2 - tw / 2
    left = Math.min(Math.max(8, left), vw - tw - 8)
    tip.style.left = left + 'px'
    tip.style.top = top + 'px'
  } else {
    tourOverlay.classList.add('dim')
    const tw = tip.offsetWidth
    const th = tip.offsetHeight
    tip.style.left = Math.max(8, (vw - tw) / 2) + 'px'
    tip.style.top = Math.max(8, (vh - th) / 2) + 'px'
  }
}

function showTourStep(i: number) {
  const overlay = ensureOverlay()
  const step = tourSteps[i]
  if (!step) return finishTour(false)
  tourIndex = i
  step.before?.()
  const tip = overlay.querySelector('.tour-tip') as HTMLElement
  const last = i === tourSteps.length - 1
  tip.innerHTML = `<div class="tour-count">STEP ${i + 1} / ${tourSteps.length}</div>
    <h3>${step.title}</h3>
    <p>${step.body}</p>
    <div class="tour-actions">
      <button class="btn ghost small" data-tour="skip" type="button">スキップ</button>
      ${i > 0 ? '<button class="btn small" data-tour="prev" type="button">← 戻る</button>' : ''}
      <button class="btn primary small" data-tour="next" type="button">${last ? '完了' : '次へ →'}</button>
    </div>`
  // reset position so the tip card does not flash at the previous step's coordinates
  tip.style.left = '-9999px'
  tip.style.top = '-9999px'
  requestAnimationFrame(() => {
    positionTour()
    requestAnimationFrame(positionTour)
  })
}

function finishTour(closeAiModal: boolean) {
  if (tourOverlay) tourOverlay.classList.add('hidden')
  document.body.classList.remove('tour-active')
  setGuidePref('tour')
  if (closeAiModal) closeModal()
  // Completed (not skipped) after the chat step closed the modal → bring the guide back
  // so the user can still enter the key.
  const reopen = !closeAiModal && reopenGuideAfterTour
  reopenGuideAfterTour = false
  if (reopen) openAiKeyModal()
}

export function startTour() {
  hideCallout()
  // reset whatever is open so step 1 always points at the top-bar button
  if (tourActive()) finishTour(false)
  if (document.body.classList.contains('tour-active')) document.body.classList.remove('tour-active')
  closeModal()
  tourSteps = TOUR_STEPS
  const overlay = ensureOverlay()
  overlay.classList.remove('hidden')
  document.body.classList.add('tour-active')
  showTourStep(0)
}

/* ------------------------------------------------------------------ */
/* first-run callout                                                   */
/* ------------------------------------------------------------------ */

function hideCallout() {
  if (calloutEl) {
    calloutEl.remove()
    calloutEl = null
  }
}

function showCallout() {
  const btn = document.getElementById('btn-ai')
  if (!btn || calloutEl) return
  const el = document.createElement('div')
  el.className = 'guide-callout'
  el.id = 'guide-callout'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', 'ChatGPT API キーの入力ガイド')
  el.innerHTML = `<strong>👋 ChatGPT の API キー、どこに入れる？</strong>
    <p>「🔑 ChatGPT キー」から、キーの取得 → 入力 → 接続テストまでを 4 ステップでガイドします。</p>
    <div class="gc-actions">
      <button class="btn small ghost" data-gc="dismiss" type="button">あとで</button>
      <button class="btn small primary" data-gc="start" type="button">ガイド開始 →</button>
    </div>`
  document.body.appendChild(el)
  const place = () => {
    if (!calloutEl) return
    const r = btn.getBoundingClientRect()
    calloutEl.style.top = r.bottom + 12 + 'px'
    calloutEl.style.right = Math.max(8, window.innerWidth - r.right) + 'px'
  }
  place()
  window.addEventListener('resize', place)
  el.querySelector('[data-gc="dismiss"]')!.addEventListener('click', () => {
    hideCallout()
    setGuidePref('callout')
  })
  el.querySelector('[data-gc="start"]')!.addEventListener('click', () => {
    hideCallout()
    setGuidePref('callout')
    startTour()
  })
  calloutEl = el
}

/** Show the one-time onboarding bubble once the app has loaded (never on later visits). */
export function maybeShowGuideCallout() {
  if (guidePrefs().callout) return
  calloutAttempts++
  if (calloutAttempts > 6) return
  const modalRoot = document.getElementById('modal-root')
  if (document.body.classList.contains('tour-active') || (modalRoot && !modalRoot.classList.contains('hidden'))) {
    setTimeout(maybeShowGuideCallout, 4000)
    return
  }
  showCallout()
}

/* ------------------------------------------------------------------ */
/* init                                                                */
/* ------------------------------------------------------------------ */

export function initGuide(d: GuideDeps) {
  deps = d
  window.addEventListener('resize', () => {
    if (tourActive()) positionTour()
  })
  document.addEventListener('scroll', () => {
    if (tourActive()) positionTour()
  }, true)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tourActive()) finishTour(true)
  })
  void refreshStatus()
}
