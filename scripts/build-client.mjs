// Browser build: bundles the SolidCraft Web client (three.js + CSG + UI) with esbuild
// and copies the static assets into dist/.
import { build } from 'esbuild'
import { cp, mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

const root = process.cwd()
const dist = path.join(root, 'dist')
const pub = path.join(root, 'public')

await rm(dist, { recursive: true, force: true })
await mkdir(path.join(dist, 'static'), { recursive: true })
await cp(pub, dist, { recursive: true })

const outfile = path.join(dist, 'static', 'app.js')
await build({
  entryPoints: [path.join(root, 'src/client/main.ts')],
  bundle: true,
  format: 'esm',
  target: ['es2022'],
  minify: true,
  sourcemap: false,
  outfile,
  legalComments: 'none',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
})

const kb = async (p) => ((await stat(p)).size / 1024).toFixed(0) + ' KB'
console.log(`client: dist/static/app.js ${await kb(outfile)}`)
