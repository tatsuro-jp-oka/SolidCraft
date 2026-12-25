/**
 * SolidCraft Web — Hono entry point (Cloudflare Pages / Workers).
 *
 *   /               → the browser CAD app (dist/index.html, served as a static asset)
 *   /api/*          → REST API used by the browser UI
 *   /mcp  (/api/mcp) → MCP server (Streamable HTTP, stateless, JSON-RPC 2.0)
 */
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { registerApi } from './server/api'
import { handleMcp } from './server/mcp'
import type { Env } from './server/store'

type AppEnv = { Bindings: Env & { ASSETS?: Fetcher } }

const app = new Hono<AppEnv>()

app.use('/api/*', cors())

const api = new Hono<AppEnv>()
registerApi(api)
app.route('/api', api)

app.all('/mcp', (c) => handleMcp(c as any))
app.all('/api/mcp', (c) => handleMcp(c as any))

// The static index.html is excluded from the Worker route by _routes.json,
// so serve it here when a request reaches the Worker for `/`.
app.get('/', async (c) => {
  try {
    const assets = (c.env as { ASSETS?: Fetcher })?.ASSETS
    if (assets) {
      const r = await assets.fetch(new Request(new URL('/index.html', c.req.url).toString()))
      if (r.ok) return new Response(r.body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' } })
    }
  } catch {
    /* fall through */
  }
  return c.redirect('/index.html', 302)
})

app.notFound((c) => {
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'Not found' }, 404)
  return c.text('Not found', 404)
})

app.onError((err, c) => {
  console.error('Unhandled error:', err)
  if (c.req.path.startsWith('/api/')) return c.json({ error: err instanceof Error ? err.message : 'Internal error' }, 500)
  return c.text('Internal error', 500)
})

export default app
