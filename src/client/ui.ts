/**
 * SolidCraft Web — shared browser UI helpers (modal, toast, copy-to-clipboard).
 * Used by main.ts and guide.ts (the ChatGPT API key onboarding).
 */

export const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T

export function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

export function toast(msg: string, isErr = false) {
  const host = document.getElementById('toasts')
  if (!host) return
  const el = document.createElement('div')
  el.className = 'toast' + (isErr ? ' err' : '')
  el.textContent = msg
  host.appendChild(el)
  setTimeout(() => el.remove(), isErr ? 5000 : 2600)
}

/** Degated copy-to-clipboard for `<button class="copy" data-copy="…">` inside `root`. */
export function wireCopy(root: HTMLElement) {
  root.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement | null
    const btn = t?.closest?.('button.copy') as HTMLButtonElement | null
    if (!btn || !root.contains(btn)) return
    try {
      await navigator.clipboard.writeText(btn.getAttribute('data-copy') || '')
      const old = btn.textContent || 'Copy'
      btn.textContent = 'Copied'
      setTimeout(() => (btn.textContent = old), 1500)
    } catch {
      toast('コピーに失敗しました — 手動で選択してコピーしてください', true)
    }
  })
}

let modalReady = false
function initModal() {
  if (modalReady) return
  modalReady = true
  const root = $('#modal-root')
  root.addEventListener('click', (e) => {
    if (e.target === root) closeModal()
  })
  wireCopy(root)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal()
  })
}

export function closeModal() {
  // The guided tour owns the modal while it is running.
  if (document.body.classList.contains('tour-active')) return
  const root = document.getElementById('modal-root')
  if (!root) return
  root.classList.add('hidden')
  root.innerHTML = ''
}

export function showModal(html: string): HTMLElement {
  initModal()
  const root = $('#modal-root')
  root.innerHTML = `<div class="modal">${html}</div>`
  root.classList.remove('hidden')
  root.querySelectorAll('[data-close]').forEach((n) => n.addEventListener('click', closeModal))
  return root.querySelector('.modal') as HTMLElement
}
