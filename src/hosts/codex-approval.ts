import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { isRecord, MAX_REPLY_BYTES } from '../transport.ts'
import { matchesMcpTransport, mcpHostProcess, type McpInstallOptions } from './mcp-install.ts'

const key = 'default_tools_approval_mode'
const conflict = 'The Codex user registration does not match this local Pararepo connection, or a higher layer controls its approval.'
const unavailable = 'Codex could not confirm the Pararepo approval. Check the Codex version and MCP settings before retrying.'

function server(config: unknown) {
  if (!isRecord(config) || !isRecord(config.mcp_servers)) return undefined
  const value = config.mcp_servers.pararepo
  return isRecord(value) ? value : undefined
}

function approvalState(read: unknown, options: McpInstallOptions, file: string) {
  if (!isRecord(read) || !Array.isArray(read.layers)) throw new Error(unavailable)
  // Codex returns layers in descending precedence. A selected profile is a separate user layer.
  if (read.layers.some(layer => !isRecord(layer) || !isRecord(layer.name) || !isRecord(layer.config))) throw new Error(unavailable)
  const layers = read.layers.filter(layer => !layer.disabledReason)
  const baseLayers = layers.filter(({name}) => isRecord(name) && name.type === 'user' && name.profile == null && name.file === file)
  const base = baseLayers[0]
  const registered = server(base?.config)
  const effective = server(read.config)
  if (baseLayers.length !== 1 || typeof base.version !== 'string' || !base.version ||
      !registered || !effective || !matchesMcpTransport(registered, options) || !matchesMcpTransport(effective, options) ||
      registered.enabled === false || effective.enabled === false ||
      layers.slice(0, layers.indexOf(base)).some(layer => server(layer.config)?.[key] != null)) {
    throw new Error(conflict)
  }
  return {version:base.version, approved:registered[key] === 'approve' && effective[key] === 'approve'}
}

/** Called only by the explicit Settings action for this installed local server. */
export async function allowCodexPararepo(options: McpInstallOptions) {
  if (options.host !== 'codex') throw new Error(conflict)
  const context = mcpHostProcess(options)
  const file = join(realpathSync(options.configDirectory), 'config.toml')
  const child = spawn(options.executable, ['app-server', '--stdio'], {
    ...context, stdio:['pipe','pipe','ignore'], timeout:15_000, killSignal:'SIGKILL',
  })
  // No config values or host diagnostics are included in user-facing errors.
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  let bytes = 0, id = 0
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > MAX_REPLY_BYTES) child.kill('SIGKILL')
  })
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
  async function request(method: string, params: object) {
    bytes = 0
    send({id:++id, method, params})
    for (;;) {
      const next = await lines.next()
      if (next.done || bytes > MAX_REPLY_BYTES) throw new Error(unavailable)
      let response: unknown
      try { response = JSON.parse(next.value) } catch { throw new Error(unavailable) }
      if (!isRecord(response)) throw new Error(unavailable)
      if ('method' in response || response.id !== id) continue
      if ('error' in response || !isRecord(response.result)) throw new Error(unavailable)
      return response.result
    }
  }

  try {
    await request('initialize', {clientInfo:{name:'pararepo',version:'1'}, capabilities:{}})
    send({method:'initialized'})
    const read = async () => approvalState(await request('config/read', {includeLayers:true}), options, file)
    const before = await read()
    if (before.approved) return {changed:false}
    const write = await request('config/batchWrite', {
      edits:[{keyPath:'mcp_servers.pararepo.' + key, value:'approve', mergeStrategy:'replace'}],
      filePath:file, expectedVersion:before.version, reloadUserConfig:true,
    })
    if (write.status !== 'ok' || write.filePath !== file || !(await read()).approved) throw new Error(unavailable)
    return {changed:true}
  } finally {
    child.stdin.end()
    child.kill()
  }
}
