import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, existsSync, chmodSync, statSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginName = '@pararepo/deepseek-host'
const adapterHashes = new Set([
  '7b43223f92eb8229f361209b6c510c00b86a033212f0d69141bc313d0b743c66',
  'c893cde11ac8e4188cdd5caa7fabe0fa7020da80b894271e2299ae7e1cd3e28d',
])
// Published values for the managed locale file, shared by both installer editions.
const localeHashes = new Set([
  'b7cff76c23b57d272d833e0b3eb70f60ff87b6b0c96718042470cad2d7d25566',
  '50c2eeccb16b6c998cc3afae26add97ee246ecc0b43f7f4d8ae2029d6062cb6d',
])
function canUpgradeFile(name: string, bytes: string) {
  const digest = createHash('sha256').update(bytes).digest('hex')
  return (name === 'index.js' && adapterHashes.has(digest)) || (name === 'locale/zh.json' && localeHashes.has(digest))
}
function managedFile(target: string, name: string) {
  const path = join(target, name)
  if (realpathSync(path) !== join(realpathSync(target), name) || !lstatSync(path).isFile())
    throw new Error('The existing DeepSeek bundle contains an unmanaged file.')
  return readFileSync(path, 'utf8')
}
const source = fileURLToPath(new URL('./bundle/', import.meta.url))
const files = ['package.json', 'index.js', 'locale/en.json', 'locale/zh.json', 'cordis.patch.yml']

export type DeepSeekBundleInput = { directory: string; nodePath: string; cliPath: string; pararepoHome?: string }
export type DeepSeekHostOptions = DeepSeekBundleInput & { executable: string; profile: string; dshHome?: string; hostHome?: string }

export const deepSeekDesktopMessages = {
  deepseek_desktop_launcher_required: '当前 dsh 无法管理桌面配置。请将 DeepSeek Harness 桌面应用安装到“应用程序”后重试。',
  deepseek_plugin_change_failed: 'DeepSeek 未能完成插件配置。请检查桌面配置是否可写，再重新检测连接状态。',
  deepseek_desktop_uninitialized: '请先打开一次 DeepSeek Harness 桌面应用，完成初始化后完全退出，再连接。',
  deepseek_desktop_busy: 'DeepSeek 的设置正在使用。请退出应用或等当前操作完成后重试。',
} as const

export class DeepSeekDesktopError extends Error {
  readonly code: keyof typeof deepSeekDesktopMessages

  constructor(code: keyof typeof deepSeekDesktopMessages) {
    super(deepSeekDesktopMessages[code])
    this.code = code
  }
}

export function prepareDeepSeekBundle(input: DeepSeekBundleInput): string {
  for (const value of [input.directory, input.nodePath, input.cliPath]) {
    if (!isAbsolute(value)) throw new Error('The DeepSeek bundle needs absolute installation paths')
  }
  for (const file of [input.nodePath, input.cliPath]) {
    if (!statSync(file).isFile()) throw new Error('The installed Pararepo executable could not be opened')
  }
  const target = resolve(input.directory)
  const contents = new Map(files.map(name => [name, readFileSync(join(source, name), 'utf8')]))
  const mcp = [
    "    - id: pararepo-native-mcp",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: pararepo",
    "        transport: stdio",
    '        command: ' + JSON.stringify(input.nodePath),
    '        args: ' + JSON.stringify([input.cliPath, 'mcp']),
  ]
  if (input.pararepoHome) {
    if (!isAbsolute(input.pararepoHome)) throw new Error('Pararepo home must be an absolute trusted installation path')
    mcp.push('        env: ' + JSON.stringify({ PARAREPO_HOME: input.pararepoHome }))
  }
  contents.set('cordis.patch.yml', contents.get('cordis.patch.yml')!.trimEnd() + '\n' + mcp.join('\n') + '\n')
  contents.set('runtime.json', JSON.stringify({ nodePath: input.nodePath, cliPath: input.cliPath, pararepoHome: input.pararepoHome }) + '\n')
  if (existsSync(target)) {
    const upgrades: string[] = []
    for (const [name,expected] of contents) {
      const previous = managedFile(target, name)
      if (previous === expected) continue
      if (canUpgradeFile(name, previous)) { upgrades.push(name); continue }
      throw new Error('Choose a new bundle directory for this Pararepo installation; its current contents differ')
    }
    for (const name of upgrades) {
      const expected = contents.get(name)!
      const tmp = join(target, '.update-' + randomUUID())
      try {
        writeFileSync(tmp, expected, {flag:'wx',mode:0o600})
        const previous = managedFile(target, name)
        if (previous === expected) continue
        if (!canUpgradeFile(name, previous)) throw new Error('Bundle changed during upgrade.')
        renameSync(tmp, join(target, name))
      } finally { rmSync(tmp, {force:true}) }
    }
    return target
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(dirname(target), '.pararepo-dsh-'))
  try {
    mkdirSync(join(staging, 'locale'))
    for (const [name, content] of contents) writeFileSync(join(staging, name), content, { flag: 'wx', mode: 0o600 })
    chmodSync(staging, 0o700)
    renameSync(staging, target)
  } finally { rmSync(staging, { recursive: true, force: true }) }
  return target
}

function profilePath(input: DeepSeekHostOptions): string {
  const home = input.hostHome ?? homedir()
  const value = (input.dshHome ?? process.env.DSH_HOME ?? '').trim()
  const dshHome = !value ? join(home, '.dsh') : value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : resolve(value)
  return join(dshHome, 'profiles', input.profile)
}

// DSH's profile writer records its process ID in this lock. Only DSH may recover a stale lock.
function desktopWriterIsActive(input: DeepSeekHostOptions): boolean {
  if (input.profile !== 'desktop') return false
  const lock = join(profilePath(input), 'package.json.lock')
  let pid: number
  try {
    const stat = lstatSync(lock)
    if (!stat.isFile() || stat.size > 24) return false
    const value = readFileSync(lock, 'utf8').trim()
    if (!/^[1-9]\d{0,9}$/.test(value)) return false
    pid = Number(value)
    if (pid > 0x7fffffff) return false
  } catch { return false }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function manage(input: DeepSeekHostOptions, args: string[]): void {
  if (!isAbsolute(input.executable) || !/^[a-z\d][a-z\d-]*$/i.test(input.profile)) throw new Error('DeepSeek needs an absolute launcher and a valid profile')
  if (input.dshHome && !isAbsolute(input.dshHome)) throw new Error('DeepSeek home must be absolute')
  if (desktopWriterIsActive(input)) throw new DeepSeekDesktopError('deepseek_desktop_busy')
  try {
    execFileSync(input.executable, ['plugin', '--profile', input.profile, ...args], {
      cwd: dirname(input.directory), env: { ...process.env, ...(input.hostHome ? { HOME: input.hostHome } : {}), ...(input.dshHome ? { DSH_HOME: input.dshHome } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 1024 * 1024,
    })
  } catch (error) {
    const diagnostic = String((error as {stderr?:Buffer}).stderr ?? '')
    if (input.profile === 'desktop' && diagnostic.includes('managed exclusively by the Electron application')) {
      throw new DeepSeekDesktopError('deepseek_desktop_launcher_required')
    }
    if (diagnostic.includes('Open DeepSeek Harness Desktop once')) {
      throw new DeepSeekDesktopError('deepseek_desktop_uninitialized')
    }
    if (input.profile === 'desktop' && (diagnostic.includes('timed out waiting for the writer lock') || desktopWriterIsActive(input))) {
      throw new DeepSeekDesktopError('deepseek_desktop_busy')
    }
    throw new DeepSeekDesktopError('deepseek_plugin_change_failed')
  }
}

/** Saved profile registration only. Runtime events provide separate evidence of actual activation. */
export function inspectDeepSeekHost(input: DeepSeekHostOptions): 'absent'|'partial'|'present'|'conflict' {
  if (!/^[a-z\d][a-z\d-]*$/i.test(input.profile) || !isAbsolute(input.directory)) return 'conflict'
  const profile = profilePath(input)
  const file = join(profile, 'package.json')
  if (!existsSync(file)) return 'absent'
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    const dependency = manifest.dependencies?.[pluginName]
    const selected = manifest.dsh?.profile?.bundles?.includes(pluginName) === true
    const installed = join(profile, 'node_modules', pluginName)
    if (!selected && !dependency) {
      // pnpm can leave an unreferenced local link after removal. It does not activate a bundle.
      if (!existsSync(installed)) return 'absent'
      return realpathSync(installed) === realpathSync(input.directory) ? 'absent' : 'conflict'
    }
    // Inspect the direct link even when pnpm's installed entry is absent/damaged.
    if (dependency) {
      if (typeof dependency !== 'string' || !dependency.startsWith('link:')) return 'conflict'
      const dependencyPath = resolve(profile, dependency.slice(5))
      if (realpathSync(dependencyPath) !== realpathSync(input.directory)) return 'conflict'
    }
    if (!existsSync(installed)) return 'partial'
    if (realpathSync(installed) !== realpathSync(input.directory)) return 'conflict'
    const runtime = JSON.parse(readFileSync(join(installed, 'runtime.json'), 'utf8'))
    if (runtime.nodePath !== input.nodePath || runtime.cliPath !== input.cliPath || runtime.pararepoHome !== input.pararepoHome) return 'conflict'
    const bundle = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
    if (bundle.name !== pluginName || bundle.dsh?.bundle?.patch !== './cordis.patch.yml') return 'conflict'
    let outdated = false
    for (const name of ['index.js', 'locale/zh.json']) {
      const previous = managedFile(installed, name)
      if (previous === readFileSync(join(source,name),'utf8')) continue
      if (!canUpgradeFile(name, previous)) return 'conflict'
      outdated = true
    }
    return selected && dependency && !outdated ? 'present' : 'partial'
  } catch { return 'conflict' }
}

export function installDeepSeekHost(input: DeepSeekHostOptions): { profile: string; directory: string; activation: string } {
  const state = inspectDeepSeekHost(input)
  if (state === 'conflict') throw new Error('Existing DeepSeek bundle registration belongs to a different installation')
  if (state !== 'present' && desktopWriterIsActive(input)) throw new DeepSeekDesktopError('deepseek_desktop_busy')
  const directory = prepareDeepSeekBundle(input)
  if (inspectDeepSeekHost(input) !== 'present') manage(input, ['add', directory])
  if (inspectDeepSeekHost(input) !== 'present') throw new Error('DeepSeek did not select the installed Pararepo bundle')
  return { profile: input.profile, directory, activation: 'awaiting-native-event' }
}

export function uninstallDeepSeekHost(input: DeepSeekHostOptions): void {
  const state = inspectDeepSeekHost(input)
  if (state === 'absent') return
  if (state === 'conflict') throw new Error('Existing DeepSeek bundle registration belongs to a different installation')
  manage(input, ['remove', pluginName])
  if (inspectDeepSeekHost(input) !== 'absent') throw new Error('The DeepSeek profile still contains the Pararepo registration')
}
