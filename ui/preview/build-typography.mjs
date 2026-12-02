import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const destination = process.argv[2]
if (!destination) throw new Error('Usage: node ui/preview/build-typography.mjs <output.html>')
const preview = dirname(fileURLToPath(import.meta.url))
const ui = resolve(preview, '..')
const asset = await readFile(join(ui, 'src/assets/pararepo-mark.svg'), 'utf8')
const layers = asset.match(/<defs>([\s\S]+?)<\/defs>/)?.[1]
assert(layers?.includes('id="layers"'), 'Expected the product mark’s layers')

function substitute(source, original, replacement) {
  assert.equal(source.split(original).length, 2, `Expected one occurrence of ${original}`)
  return source.replace(original, () => replacement)
}

// A file:// preview has no app pathname, loopback hostname or external SVG sprite.
// Limit these adaptations to the application’s three browser-context readers.
const page = '(globalThis.__PARAREPO_PREVIEW_PAGE__ || "/")'
const context = {
  name: 'typography-preview-context',
  enforce: 'pre',
  transform(source, id) {
    switch (id) {
      case join(ui, 'src/main.tsx'):
        source = substitute(source, 'window.location.pathname', page)
        source = substitute(source, "const brandIcon = new URL('./assets/pararepo-mark.svg?no-inline', import.meta.url).href", '')
        return substitute(source, "<use href={brandIcon + '#layers'} />", layers.trim())
      case join(ui, 'src/AgentSettings.tsx'):
        source = substitute(source, 'window.location.hostname', '"localhost"')
        return substitute(source, 'location.pathname', page)
      case join(ui, 'src/use-catalog.ts'):
        return substitute(source, 'location.hostname', '"localhost"')
    }
  },
}

const bundle = await build({
  root: ui,
  configFile: join(ui, 'vite.config.ts'),
  plugins: [context],
  logLevel: 'error',
  build: {
    write: false,
    assetsInlineLimit: () => true,
    cssCodeSplit: false,
    modulePreload: false,
    reportCompressedSize: false,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
})
const scripts = bundle.output.filter(item => item.type === 'chunk')
const styles = bundle.output.filter(item => item.fileName.endsWith('.css'))
assert.equal(scripts.length, 1, 'The document must contain the complete app script')
assert.equal(styles.length, 1, 'The document must contain all product styles')
const stylesheet = String(styles[0].source)
for (const [, url] of stylesheet.matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
  assert(url.startsWith('data:') || url.startsWith('#'), 'Product CSS refers to an external resource')
}

// Use the distribution’s existing license collection, including all bundled fonts.
await import('../scripts/copy-notices.mjs')
const notices = join(ui, 'dist/licenses')
const licenses = {}
for (const name of (await readdir(notices)).sort()) {
  licenses[name] = await readFile(join(notices, name), 'utf8')
}
const [typography, fixture, shell] = await Promise.all(
  ['typography.css', 'typography-fixture.js', 'typography-shell.html']
    .map(name => readFile(join(preview, name), 'utf8')),
)
const payload = {
  javascript: scripts[0].code,
  stylesheet,
  typography,
  fixture,
  logo: 'data:image/svg+xml;base64,' + Buffer.from(asset).toString('base64'),
  licenses,
}
const json = JSON.stringify(payload).replaceAll('<', '\\u003c')
const html = substitute(shell, '<!--PREVIEW_PAYLOAD-->',
  `<script type="application/json" id="preview-payload">${json}</script>`)
await mkdir(dirname(resolve(destination)), { recursive: true })
await writeFile(destination, html)
console.log(`${resolve(destination)} (${Buffer.byteLength(html).toLocaleString('en-US')} bytes)`)
