import build from '@hono/vite-build/cloudflare-pages'
import { defineConfig } from 'vite'

// Server (Worker) build only — produces dist/_worker.js + dist/_routes.json.
// The browser bundle and static assets are produced by scripts/build-client.mjs (esbuild).
export default defineConfig({
  plugins: [build()],
  build: {
    outDir: 'dist',
    emptyOutDir: false,
  },
})
