import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

export class GovernanceError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'GovernanceError'
    this.code = code
  }
}

export function gitEnvironment(): NodeJS.ProcessEnv {
  // Honor the user's Git configuration but never inherit a different repository or index.
  const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM']) delete (env as NodeJS.ProcessEnv)[key]
  return env
}

export const gitOptions = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false']
export function gitResult(cwd: string, args: string[], input?: string | Buffer) {
  const result = spawnSync('git', [...gitOptions, ...args], {
    cwd, input, env: gitEnvironment(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result.error) throw new GovernanceError('git_unavailable', result.error.message)
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}
export function git(cwd: string, args: string[], input?: string | Buffer): string {
  const result = gitResult(cwd, args, input)
  if (result.status !== 0) throw new GovernanceError('git_failed', result.stderr.trim() || 'Git operation did not finish.')
  return result.stdout.replace(/\r?\n$/, '')
}

export function resolveCommit(cwd: string, value: string): string {
  const length = git(cwd, ['rev-parse', '--show-object-format']) === 'sha256' ? 64 : 40
  if (value.length !== length || !/^[a-f0-9]+$/.test(value)) throw new GovernanceError('invalid_commit', 'A complete lowercase commit identifier is required.')
  if (gitResult(cwd, ['cat-file', '-t', value]).stdout.trim() !== 'commit') throw new GovernanceError('missing_commit', 'The fixed commit is unavailable in this repository.')
  return value
}

export function zeroOid(cwd: string): string {
  return '0'.repeat(git(cwd, ['rev-parse', '--show-object-format']) === 'sha256' ? 64 : 40)
}
export function readRef(cwd: string, ref: string): string | null {
  const result = gitResult(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref])
  if (result.status === 1) return null
  if (result.status !== 0) throw new GovernanceError('invalid_reference', result.stderr.trim())
  return result.stdout.trim()
}
/** Inspect only the private checkout supplied by the caller. */
export function assertFixedWorktree(path: string, expectedHead?: string): void {
  const state = git(path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])
  if (state)
    throw new GovernanceError('unsubmitted_changes', 'The task worktree at ' + JSON.stringify(path) +
      ' has uncommitted changes. Preserve them in this task while it is editable, or transfer them to a follow-up task if its source is already accepted. Then retry.')
  if (expectedHead && readRef(path, 'HEAD') !== expectedHead)
    throw new GovernanceError('unsubmitted_changes', 'The task worktree at ' + JSON.stringify(path) +
      ' has moved from the fixed source ' + expectedHead + '. Preserve the new commit in a follow-up task and reconcile the registered worktree before retrying.')
}

export function validateTargetRef(cwd: string, ref: string): void {
  if (!ref.startsWith('refs/heads/') || !/^[^\s\0]+$/u.test(ref) || gitResult(cwd, ['check-ref-format', ref]).status !== 0) throw new GovernanceError('invalid_target', 'Choose a fully qualified, valid branch as the authority target.')
}

export function isTaskBranch(ref: string): boolean {
  return ref.startsWith('refs/heads/pararepo-task/') || ref.startsWith('refs/heads/pararepo-peer/')
}

export function repositoryHeads(cwd: string): [string, string][] {
  return git(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'])
    .split('\n').filter(Boolean).map(line => line.split(' ') as [string, string])
    .filter(([ref]) => !isTaskBranch(ref))
}

export function detachedBaseline(loc: RepositoryLocation, heads = repositoryHeads(loc.root)): string | null {
  return !loc.branchRef && heads.length === 1 && heads[0][1] === loc.head ? heads[0][0] : null
}

function remoteIdentity(url: string, cwd: string): string {
  let identity = url
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    try {
      const u = new URL(url)
      identity = u.protocol === 'file:' ? resolve(cwd, decodeURIComponent(u.pathname)) : u.host.toLowerCase() + '/' + u.pathname.replace(/^\/+/, '')
    } catch {
      // Opaque Git transports are never executed; their fingerprint is only a discovery hint.
    }
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(url)
    identity = scp ? scp[1].toLowerCase() + '/' + scp[2].replace(/^\/+/, '') : resolve(cwd, url)
  }
  return createHash('sha256').update(identity.replace(/\/+$/, '').replace(/\.git$/, '')).digest('hex')
}

export interface RepositoryLocation {
  root: string
  commonDir: string
  gitDir: string
  branchRef: string | null
  head: string | null
  remoteFingerprint: string | null
  bare: boolean
}

function sourcePathError(reason: string): never {
  throw new GovernanceError('repository_path', reason)
}

function checkRepositoryBoundary(cwd: string, root?: string): void {
  for (let path = cwd; path !== root; path = dirname(path)) {
    if (lstatSync(join(path, '.git'), { throwIfNoEntry: false }))
      sourcePathError('Git metadata at ' + JSON.stringify(path) + ' is invalid or unavailable. Repair the checkout or select its accessible Git worktree.')
    if (path === dirname(path)) break
  }
}

function checkSubmoduleBoundary(root: string, path: string): void {
  const child = relative(root, path)
  if (!child) return
  const entries = git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', child.split(sep)[0]])
  for (const entry of entries.split('\0')) {
    if (!entry.startsWith('160000 ')) continue
    const module = entry.slice(entry.indexOf('\t') + 1)
    if (child === module || child.startsWith(module + sep))
      sourcePathError('The selected path belongs to an uninitialised submodule at ' + JSON.stringify(join(root, module)) + '. Open its existing checkout or initialise that submodule before retrying.')
  }
}

export function discoverRepository(path: string, { existingOnly = false } = {}): RepositoryLocation | null {
  let cwd = path
  while (true) {
    try {
      cwd = realpathSync.native(cwd)
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' || dirname(cwd) === cwd) {
        if (existingOnly) sourcePathError('Cannot access ' + JSON.stringify(path) + '. Check the path and its permissions, then retry.')
        return null
      }
      if (lstatSync(cwd, { throwIfNoEntry: false })) {
        if (existingOnly) sourcePathError('The selected link at ' + JSON.stringify(cwd) + ' has no accessible destination. Restore the link or select the Git worktree directly.')
        return null
      }
      if (existingOnly) return null
      cwd = dirname(cwd)
    }
  }
  const selected = cwd
  if (!statSync(cwd).isDirectory()) cwd = dirname(cwd)
  const probe = gitResult(cwd, ['rev-parse', '--is-bare-repository', '--is-inside-work-tree', '--is-inside-git-dir'])
  if (probe.status !== 0) {
    if (existingOnly) {
      if (probe.stderr.includes('detected dubious ownership'))
        sourcePathError('Git could not verify this checkout’s ownership. Select an accessible checkout or resolve its Git ownership before retrying.')
      checkRepositoryBoundary(cwd)
    }
    return null
  }
  const [bareFlag, workTreeFlag, gitDirFlag] = probe.stdout.trim().split(/\r?\n/u)
  const bare = bareFlag === 'true'
  if (existingOnly && !bare && (gitDirFlag === 'true' || basename(selected).toLowerCase() === '.git'))
    sourcePathError('The selected path is Git metadata. Select the worktree directory or the root of a bare repository.')
  if (!bare && workTreeFlag !== 'true') return null
  const commonDir = realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const gitDir = realpathSync(git(cwd, ['rev-parse', '--absolute-git-dir']))
  const root = bare ? commonDir : realpathSync(git(cwd, ['rev-parse', '--show-toplevel']))
  if (existingOnly) {
    if (bare && selected !== root)
      sourcePathError('The selected path is inside a bare repository’s metadata. Select the bare repository root.')
    if (!bare) {
      const child = relative(root, cwd)
      if (child === '..' || child.startsWith('..' + sep) || isAbsolute(child))
        sourcePathError('The selected path is outside the Git worktree. Select its actual checkout.')
      checkRepositoryBoundary(cwd, root)
      checkSubmoduleBoundary(root, selected)
    }
  }
  const branch = gitResult(cwd, ['symbolic-ref', '-q', 'HEAD'])
  const remote = gitResult(cwd, ['config', '--get', 'remote.origin.url'])
  return { root, gitDir, commonDir, bare, head: readRef(cwd, 'HEAD'), branchRef: branch.status === 0 ? branch.stdout.trim() : null, remoteFingerprint: remote.status === 0 ? remoteIdentity(remote.stdout.trim(), root) : null }
}
