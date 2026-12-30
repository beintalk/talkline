// esbuild: src/entry.js -> dist/talkline.mjs, ONE self-contained, UNMINIFIED ESM file for node >= 22.12 (readable, reviewable: every
// module keeps its own comment banner). Runtime dependencies (MCP SDK, zod, noble crypto) are bundled, so the npm package and the
// .mcpb have no node_modules. The build FAILS if anything from the Beintalk web app (app/web) or anything native reaches the bundle.
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const out = path.join(here, 'dist/talkline.mjs')
const r = await build({
  entryPoints: [path.join(here, 'src/entry.js')], outfile: out,
  bundle: true, platform: 'node', target: 'node22', format: 'esm',
  banner: { js: 'import { createRequire as __bt_createRequire } from "node:module";\nconst require = __bt_createRequire(import.meta.url);' },
  legalComments: 'inline', minify: false, metafile: true, logLevel: 'warning'
})
const inputs = Object.keys(r.metafile.inputs)
const leaked = inputs.filter(f => /app\/web|(^|\/)keyring|@napi-rs|\.node$/.test(f) || path.resolve(here, f).includes(`${path.sep}app${path.sep}web${path.sep}`))
if (leaked.length) { console.error(`dist/talkline.mjs must not contain app code or native modules: ${leaked.slice(0, 5).join(', ')}`); process.exit(1) }
const text = fs.readFileSync(out, 'utf8')
if (/app\/web\//.test(text)) { console.error('dist/talkline.mjs mentions app/web paths'); process.exit(1) }
fs.chmodSync(out, 0o755)
console.log(`dist/talkline.mjs ${Math.round(fs.statSync(out).size / 1024)} KB, ${inputs.length} inputs (none from app/web)`)
