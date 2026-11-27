import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { activeRecord } from '../packaging/open.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const desktop = process.env.PARAREPO_HOME ? null : await activeRecord()
// Vite serves the UI. The API server still requires its static root to exist on first run.
await mkdir(new URL('../ui/dist/', import.meta.url), { recursive: true })
const backend = spawn(process.execPath, ['src/cli.ts', 'serve', '--host', '127.0.0.1', '--port', '0'], {
  cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
})
let frontend
let stopping = false
function stop(code) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  frontend?.kill()
  backend.kill()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(0))
backend.once('error', error => { console.error(error.message); stop(1) })
backend.once('exit', code => stop(code ?? 1))
const lines = createInterface({ input: backend.stdout })
for await (const line of lines) {
  if (!frontend && !stopping) {
    const address = JSON.parse(line).url
    frontend = spawn(process.execPath, ['ui/node_modules/vite/bin/vite.js', 'ui', '--config', 'ui/vite.config.ts', ...process.argv.slice(2)], {
      cwd: root, stdio: 'inherit',
      env: { ...process.env, PARAREPO_DEV_API: address, PARAREPO_DEV_AGENT_API: desktop?.url ?? address },
    })
    frontend.once('error', error => { console.error(error.message); stop(1) })
    frontend.once('exit', code => stop(code ?? 1))
  }
}
