import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { isRecord } from '../transport.ts'
import type { JsonHookHost } from './install.ts'

export interface McpInstallOptions {
  host: JsonHookHost
  executable: string
  configDirectory: string
  argv: string[]
  pararepoHome?: string
  homeDirectory?: string
}
export function matchesMcpTransport(current: unknown, options: McpInstallOptions): boolean {
  if (!isRecord(current)) return false
  return (current.type == null || current.type === 'stdio') && current.url == null &&
    (current.environment_id == null || current.environment_id === 'local') &&
    current.command === options.argv[0] && current.cwd == null &&
    JSON.stringify(current.args ?? []) === JSON.stringify(options.argv.slice(1)) &&
    JSON.stringify(current.env ?? {}) === JSON.stringify(options.pararepoHome ? {PARAREPO_HOME:options.pararepoHome} : {}) &&
    (current.env_vars == null || (Array.isArray(current.env_vars) && current.env_vars.length === 0))
}

export function mcpHostProcess(options: McpInstallOptions) {
  const {host, executable, configDirectory, argv} = options
  if (!isAbsolute(executable) || !isAbsolute(configDirectory) || !argv.length || !isAbsolute(argv[0]) || argv.some(s => typeof s !== 'string' || s.includes('\0'))) {
    throw new Error('A trusted, absolute host executable, config directory, and MCP launcher are required')
  }
  if (options.pararepoHome && !isAbsolute(options.pararepoHome)) throw new Error('Invalid local state path')
  const home = resolve(options.homeDirectory ?? homedir())
  const env: NodeJS.ProcessEnv = {...process.env, HOME: home}
  const customClaude = resolve(configDirectory) !== join(home, '.claude') || (process.env.CLAUDE_CONFIG_DIR !== undefined && resolve(process.env.CLAUDE_CONFIG_DIR) === resolve(configDirectory))
  if (host === 'codex') Object.assign(env, {CODEX_HOME:configDirectory})
  if (host === 'claude' && customClaude) Object.assign(env, {CLAUDE_CONFIG_DIR:configDirectory})
  else if (host === 'claude') delete env.CLAUDE_CONFIG_DIR

  return {cwd:home, env}
}

function registry(options: McpInstallOptions) {
  const {host, executable, configDirectory} = options
  const {cwd:home, env} = mcpHostProcess(options)
  function call(args: string[], allowMissing = false) {
    const result = spawnSync(executable, ['mcp', ...args], {cwd:home, env, encoding:'utf8', timeout:15000, maxBuffer:8*1024*1024})
    if (allowMissing && !result.error && result.status === 1 && !result.stdout.trim() &&
        result.stderr.trim() === "Error: No MCP server named 'pararepo' found.") return null
    if (result.error || result.status !== 0) throw new Error(host + ' could not update/read its MCP configuration; inspect its own settings.')
    return result.stdout
  }
  function inspect(): 'absent' | 'present' | 'conflict' {
    if (!existsSync(configDirectory) && host === 'codex') return 'absent'
    let current: unknown
    if (host === 'codex') {
      // Listing all servers can wait for authentication checks against unrelated remote MCPs.
      const output = call(['get', 'pararepo', '--json'], true)
      if (output === null) return 'absent'
      const existing = JSON.parse(output) as {name:string;transport:unknown;enabled?:boolean;enabled_tools?:unknown;disabled_tools?:unknown} | null
      if (existing?.name !== 'pararepo' || !existing.transport || typeof existing.transport !== 'object' || Array.isArray(existing.transport)) return 'conflict'
      if (existing.enabled===false || Array.isArray(existing.enabled_tools) || (Array.isArray(existing.disabled_tools) && existing.disabled_tools.length)) return 'conflict'
      current = existing.transport
    } else {
      // 'claude mcp get' health-checks the selected server. Inspect the documented user-scope
      // registration itself so checking a same-name conflict cannot launch another command.
      const globalConfig = join(env.CLAUDE_CONFIG_DIR ? configDirectory : home, '.claude.json')
      if (existsSync(globalConfig)) current = JSON.parse(readFileSync(globalConfig, 'utf8')).mcpServers?.pararepo
    }
    return !current ? 'absent' : matchesMcpTransport(current, options) ? 'present' : 'conflict'
  }
  return {call, inspect}
}

export const inspectHostMcp = (options: McpInstallOptions) => registry(options).inspect()
function update(options: McpInstallOptions, installing: boolean) {
  const {host,configDirectory,argv}=options
  const {call,inspect}=registry(options)
  const current=inspect()
  if (current==='conflict') throw new Error('The host already has a different MCP server named pararepo; its configuration was preserved.')
  if ((current==='present')===installing) return {changed:false}
  if (installing) {
    mkdirSync(configDirectory,{recursive:true,mode:0o700})
    if (host === 'codex') call(['add', 'pararepo', ...(options.pararepoHome ? ['--env', 'PARAREPO_HOME=' + options.pararepoHome] : []), '--', ...argv])
    else call(['add-json','--scope','user','pararepo',JSON.stringify({type:'stdio',command:argv[0],args:argv.slice(1),env:options.pararepoHome ? {PARAREPO_HOME:options.pararepoHome} : undefined})])
  } else {
    if (host === 'codex') call(['remove','pararepo'])
    else call(['remove','--scope','user','pararepo'])
  }
  return {changed:true}
}
export const installHostMcp = (options: McpInstallOptions) => update(options, true)
export const uninstallHostMcp = (options: McpInstallOptions) => update(options, false)
