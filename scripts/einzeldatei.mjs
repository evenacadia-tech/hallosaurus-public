// Builds the chat page and the style editor as self-contained HTML files (JS and CSS
// inlined) that open straight from disk, without a server:
// dist-einzeln/hallosaurus.html and dist-einzeln/hallosaurus-editor.html.
// The chat page carries the style editor inside its display; hallosaurus-editor.html is
// the same editor as a page of its own and is optional.
// Usage: npm run build:einzeln [-- <target file for the chat page>]
import { build, loadEnv } from 'vite'
import { readFileSync, readdirSync, writeFileSync, copyFileSync, rmSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  devTalkMigration, editorialApiMigration, eveningReviewMigration, sharedStyleMigration,
  callMigration, questionsMigration, chatComfortMigration,
} from './schema.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// The pages talk to the Supabase project named in .env (or in the environment).
const settings = loadEnv('production', root, 'VITE_')
for (const name of ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON']) {
  if (!settings[name]?.trim()) throw new Error('Für den Bau fehlt ' + name + ' in .env (Vorlage: .env.example).')
}
const out = join(root, 'dist-einzeln')
rmSync(out, { recursive: true, force: true })

async function singleFile(page, name) {
  const dir = join(out, `tmp-${name}`)
  await build({
    root,
    configFile: false,
    base: './',
    logLevel: 'warn',
    build: {
      outDir: dir,
      emptyOutDir: true,
      copyPublicDir: false,
      cssCodeSplit: false,
      modulePreload: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      rollupOptions: { input: join(root, page), output: { inlineDynamicImports: true } },
    },
  })

  const assets = join(dir, 'assets')
  const file = f => readFileSync(join(assets, f), 'utf8')
  const js = readdirSync(assets).filter(f => f.endsWith('.js'))
  const css = readdirSync(assets).filter(f => f.endsWith('.css'))
  if (js.length !== 1) throw new Error(`${page}: expected one script, got ${js.join(', ')}`)

  let html = readFileSync(join(dir, page), 'utf8')
    .replace(/\s*<link rel="manifest"[^>]*>/, '')
    .replace(/\s*<link rel="apple-touch-icon"[^>]*>/, '')
    .replace(/<script type="module"[^>]*src="[^"]*"[^>]*><\/script>/, '')
    .replace(/<link rel="stylesheet"[^>]*href="[^"]*"[^>]*>/g, '')
  const styles = css.map(f => `<style>\n${file(f)}\n</style>`).join('\n')
  const script = `<script type="module">\n${file(js[0]).replaceAll('</script', '<\\/script')}\n</script>`
  // Insert the bundles literally. A replacement string would expand JavaScript such as $& or $`.
  html = html.replace('</head>', () => `${styles}\n</head>`).replace('</body>', () => `${script}\n</body>`)
  if (/(src|href)="\.?\/?assets\//.test(html)) throw new Error(`${page}: asset reference left in the page`)

  const target = join(out, `${name}.html`)
  writeFileSync(target, html)
  rmSync(dir, { recursive: true, force: true })
  console.log(`built ${target} (${Math.round(html.length / 1024)} KB)`)
  return target
}

const chat = await singleFile('index.html', 'hallosaurus')
const editor = await singleFile('editor.html', 'hallosaurus-editor')
writeFileSync(join(out,'hallosaurus-dev-talk.sql'), devTalkMigration())
writeFileSync(join(out,'hallosaurus-deutschlehrer.sql'), editorialApiMigration())
writeFileSync(join(out,'hallosaurus-deutschlehrer-abend.sql'), eveningReviewMigration())
writeFileSync(join(out,'hallosaurus-stil-beide.sql'), sharedStyleMigration())
writeFileSync(join(out,'hallosaurus-gespraeche.sql'), callMigration())
writeFileSync(join(out,'hallosaurus-fragen.sql'), questionsMigration())
writeFileSync(join(out,'hallosaurus-chat-komfort.sql'), chatComfortMigration())

if (process.argv[2]) {
  const target = resolve(process.argv[2])
  const editorTarget = join(dirname(target), 'hallosaurus-editor.html')
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(chat, target)
  copyFileSync(editor, editorTarget)
  console.log(`copied to ${target} and ${editorTarget}`)
}
