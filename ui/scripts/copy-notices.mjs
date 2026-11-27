import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
const dest = new URL('../dist/licenses/', import.meta.url)
await mkdir(dest, { recursive: true })
await cp(new URL('../licenses/', import.meta.url), dest, { recursive: true })
const project = new URL('../', import.meta.url)
const lock = JSON.parse(await readFile(new URL('package-lock.json', project), 'utf8'))
const licenses = ['LICENSE', 'LICENSE.txt', 'LICENSE.md']
for (const [location, info] of Object.entries(lock.packages)) {
  if (!location || info.dev) continue
  const path = new URL(location + '/', project)
  let notice
  for (const file of licenses) {
    try {
      notice = await readFile(new URL(file, path))
      break
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  // These npm archives omit the license shared by both packages in the upstream repository.
  if (!notice && ['node_modules/@headless-tree/core', 'node_modules/@headless-tree/react'].includes(location)) {
    notice = await readFile(new URL('../licenses/headless-tree.txt', import.meta.url))
  }
  if (!notice && !info.optional) throw new Error('Missing license for ' + location)
  if (notice) await writeFile(new URL(location.slice('node_modules/'.length).replaceAll('/', '-') + '.txt', dest), notice)
}
