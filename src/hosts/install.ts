import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

export type JsonHookHost = 'codex' | 'claude'
export interface HookInstallOptions {
  host: JsonHookHost
  configDirectory: string
  /** A trusted, absolute, shell-quoted launcher command produced by the installer. */
  command: string
}
type ObjectValue = Record<string, unknown>
const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']
const matchers:Record<string,string> = {
  PreToolUse:'^mcp__pararepo__.*$',
}
const label = 'Pararepo workspace contract'
const object = (v: unknown): v is ObjectValue => v !== null && typeof v === 'object' && !Array.isArray(v)

export function hostHookFile({ host, configDirectory }: Pick<HookInstallOptions, 'host' | 'configDirectory'>): string {
  if (host !== 'codex' && host !== 'claude') throw new Error('Unknown JSON-hook host')
  if (!isAbsolute(configDirectory)) throw new Error('An absolute host configuration directory is required')
  return join(configDirectory, host === 'codex' ? 'hooks.json' : 'settings.json')
}

function isOurGroup(value: unknown, cmd: string): boolean {
  if (!object(value) || !Array.isArray(value.hooks) || value.hooks.length !== 1) return false
  const h = value.hooks[0]
  return object(h) && h.type === 'command' && h.command === cmd && h.statusMessage === label
}

export function inspectHostHooks(options: HookInstallOptions): 'absent'|'partial'|'present'|'conflict' {
  const file=hostHookFile(options)
  if (!existsSync(file)) return 'absent'
  const json:unknown=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/u,''))
  if (!object(json) || (json.hooks!==undefined && !object(json.hooks))) return 'conflict'
  const hooks=(json.hooks??{}) as ObjectValue
  let present=0
  for(const event of events){
    const groups=hooks[event]??[]
    if (!Array.isArray(groups)) return 'conflict'
    if (groups.some(g=>object(g)&&Array.isArray(g.hooks)&&g.hooks.some((h:unknown)=>object(h)&&h.statusMessage===label&&h.command!==options.command))) return 'conflict'
    if (groups.some(g=>isOurGroup(g,options.command) && object(g) && g.matcher === matchers[event])) present++
  }
  return present===0 ? 'absent' : present===events.length ? 'present' : 'partial'
}

function changeHooks(options: HookInstallOptions, install: boolean) {
  if (!options.command.trim() || /[\0\r\n]/u.test(options.command)) throw new Error('Invalid Pararepo launcher')
  let file = hostHookFile(options)
  if (!install && !existsSync(file)) return { file, changed: false }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Preserve dotfiles managed by a symlink, including their permissions.
  if (existsSync(file)) file = realpathSync(file)
  else {
    try { lstatSync(file); throw new Error('Cannot update a broken host configuration link') }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  }
  const lock = file + '.pararepo.lock'
  const fd = openSync(lock, 'wx', 0o600)
  let temporary: string | undefined
  try {
    const old = existsSync(file) ? readFileSync(file, 'utf8') : null
    const json: unknown = old === null ? {} : JSON.parse(old.replace(/^\uFEFF/u, ''))
    if (!object(json) || (json.hooks !== undefined && !object(json.hooks))) throw new Error('Invalid existing host configuration; kept original')
    const hooks = (json.hooks ?? {}) as ObjectValue
    let changed = false
    for (const event of events) {
      const groups = hooks[event] ?? []
      if (!Array.isArray(groups)) throw new Error('Unexpected host hook schema; kept original')
      if (install && !groups.some(g => isOurGroup(g,options.command) && object(g) && g.matcher === matchers[event])) {
        const other = groups.filter(g=>!isOurGroup(g,options.command))
        hooks[event] = [...other, { ...(matchers[event] ? {matcher:matchers[event]} : {}), hooks: [{ type: 'command', command: options.command, statusMessage: label, timeout: 15 }] }]
        changed = true
      } else if (!install) {
        const kept = groups.filter(g => !isOurGroup(g, options.command))
        if (kept.length !== groups.length) {
          if (kept.length) hooks[event] = kept
          else delete hooks[event]
          changed = true
        }
      }
    }
    if (!changed) return { file, changed: false }
    if (Object.keys(hooks).length) json.hooks = hooks
    else delete json.hooks
    const mode = old === null ? 0o600 : lstatSync(file).mode & 0o777
    temporary = resolve(dirname(file), '.pararepo-' + randomUUID() + '.tmp')
    const out = openSync(temporary, 'wx', mode)
    try {
      fchmodSync(out, mode)
      writeFileSync(out, JSON.stringify(json, null, 2) + '\n')
      fsyncSync(out)
    } finally { closeSync(out) }
    if ((existsSync(file) ? readFileSync(file, 'utf8') : null) !== old) throw new Error('Host configuration changed during update; retry')
    renameSync(temporary, file)
    temporary = undefined
    return { file, changed: true }
  } finally {
    closeSync(fd)
    if (temporary && existsSync(temporary)) unlinkSync(temporary)
    unlinkSync(lock)
  }
}

export const installHostHooks = (options: HookInstallOptions) => changeHooks(options, true)
export const uninstallHostHooks = (options: HookInstallOptions) => changeHooks(options, false)
