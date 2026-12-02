import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, dirname, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { discoverRepository, git, gitEnvironment, gitOptions, gitResult, GovernanceError, readRef, resolveCommit, validateTargetRef, zeroOid } from './git.ts'

type Base = string | null
export type AuthorityState = { id: string; targetRef: string; observedHead: Base; base: Base; resources: Base }
export type WorkspaceMember = { matrixId: string; workspace: string; commit: string; resolution?: string }
export type TaskWorkspace = { path: string; branch: string; base: Base; matrixId: string }
export type Integration = { path: string; commit: string; base: Base; members: WorkspaceMember[] }
export type AcceptanceCheckpoint = (phase: 'journaled' | 'index_prepared') => void
export type AcceptanceReceipt = { snapshotRequired?: true; receiptId: string; base: Base; commit: string; evidence: string; targetRef: string }
export class IntegrationConflict extends GovernanceError {
  readonly path: string
  constructor(path: string) {
    super('integration_conflict', 'Merge conflict. Resolve and commit it in the private integration workspace, then retry reception: ' + path)
    this.path = path
  }
}
type WorkspaceRecord = { path: string; base: Base; matrixId?: string; branch?: string; members?: WorkspaceMember[] }
type AuthorityIdentity = { id: string; targetRef: string }
const PREFIX = 'refs/pararepo'
const IDENTITY = PREFIX + '/identity'
const STABLE = PREFIX + '/repo'
const RESOURCES = PREFIX + '/resources'
const PENDING = PREFIX + '/pending'
const TOOL_IDENT = ['-c', 'user.name=Pararepo', '-c', 'user.email=pararepo@localhost', '-c', 'commit.gpgSign=false']
const PRIVATE_OP = ['-c', 'core.hooksPath=/dev/null']

function fail(code: string, message: string): never { throw new GovernanceError(code, message) }
function key(value: string): string {
  if (typeof value !== 'string' || !value.length || value.length > 8192 || /[\0\r\n]/.test(value)) fail('invalid_identity', 'Missing or invalid operation identity.')
  return createHash('sha256').update(value).digest('hex')
}
function object(cwd: string, value: unknown): string {
  return git(cwd, ['hash-object', '-t', 'blob', '-w', '--stdin'], JSON.stringify(value))
}
function load<T>(cwd: string, ref: string): T | null {
  const id = readRef(cwd, ref)
  if (!id) return null
  return JSON.parse(git(cwd, ['cat-file', 'blob', id])) as T
}
function writeOnce(cwd: string, ref: string, data: unknown): void {
  const id = object(cwd, data)
  const result = gitResult(cwd, ['update-ref', ref, id, zeroOid(cwd)])
  if (result.status !== 0 && readRef(cwd, ref) !== id) fail('concurrent_change', 'A concurrent operation recorded another identity.')
}
function atomic(cwd: string, commands: string[]): void {
  const result = gitResult(cwd, ['update-ref', '--stdin'], ['start', ...commands, 'prepare', 'commit', ''].join('\n'))
  if (result.status !== 0) fail('concurrent_change', result.stderr.trim() || 'Repository references moved during this operation.')
}
function verify(ref: string, value: Base, zero: string): string { return 'verify ' + ref + ' ' + (value || zero) }
function update(ref: string, value: string, old: Base, zero: string): string { return 'update ' + ref + ' ' + value + ' ' + (old || zero) }
// In a reference-transaction hook Git represents "verify" like a deletion.
// A compare-and-update to the same target keeps the check unambiguous.
function verifyTarget(ref: string, value: Base, zero: string): string {
  return value ? update(ref,value,value,zero) : verify(ref,value,zero)
}
function attached(cwd: string): AuthorityState {
  return authorityState(cwd) ?? fail('not_registered', 'The repository has no established authority.')
}
export function authorityState(cwd: string): AuthorityState | null {
  const meta = load<AuthorityIdentity>(cwd, IDENTITY)
  if (!meta) return null
  const base = readRef(cwd, STABLE), resources = readRef(cwd, RESOURCES)
  if (base !== resources) fail('inconsistent_base', 'The authority and development baseline disagree. Reconcile before writing.')
  return { ...meta, base, resources, observedHead: readRef(cwd, meta.targetRef) }
}
export function initializeAuthority(cwd: string, options: { targetRef: string; expectedBase: Base }): AuthorityState {
  const { targetRef, expectedBase } = options
  validateTargetRef(cwd, targetRef)
  if (expectedBase !== null) resolveCommit(cwd, expectedBase)
  if (!authorityState(cwd)) {
    const zero = zeroOid(cwd), meta = { id: randomUUID(), targetRef }
    const commands = [verifyTarget(targetRef, expectedBase, zero), 'create ' + IDENTITY + ' ' + object(cwd, meta)]
    if (expectedBase) commands.push('create ' + STABLE + ' ' + expectedBase, 'create ' + RESOURCES + ' ' + expectedBase, 'create ' + PREFIX + '/initial ' + expectedBase)
    try { atomic(cwd, commands) } catch (e) {
      if (!authorityState(cwd)) throw e
    }
  }
  const state = attached(cwd)
  if (state.targetRef !== targetRef) fail('needs_baseline', 'This repository is already bound to a different authority branch.')
  if (state.base !== expectedBase || state.observedHead !== expectedBase) fail('base_moved', 'The selected authority is no longer at the expected base.')
  return state
}
function requireCurrent(cwd: string, base: Base): AuthorityState {
  if (base !== null) resolveCommit(cwd, base)
  const state = attached(cwd)
  if (state.base !== base || state.observedHead !== base || readRef(cwd, PENDING)) fail('base_moved', 'Refresh the authoritative base and reconcile any pending receipt.')
  return state
}
function workspaceRef(path: string): string { return PREFIX + '/workspaces/' + key(resolve(path)) }
function receiptRef(id: string): string { return PREFIX + '/receipts/' + key(id) }
function preparedRef(commit: string): string { return PREFIX + '/candidates/' + commit }
function memberText(members: WorkspaceMember[]): string {
  return JSON.stringify(members.map(m => m.resolution ? [m.matrixId, m.commit, m.resolution] : [m.matrixId, m.commit]))
}
function mergeSource(member: WorkspaceMember): string {
  return member.resolution ?? member.commit
}
function workspaceDestination(cwd: string, workspaceRoot: string, leaf: string): string {
  const repo = discoverRepository(cwd) ?? fail('not_repository', 'Cannot find the repository.')
  const parent = resolve(workspaceRoot)
  let ancestorPath = parent
  while (!existsSync(ancestorPath)) ancestorPath = dirname(ancestorPath)
  const dir = resolve(realpathSync(ancestorPath), relative(ancestorPath, parent))
  const inside = (root: string) => { const p = relative(root,dir); return !p || (!p.startsWith('..' + sep) && p !== '..' && !isAbsolute(p)) }
  if (inside(repo.commonDir) || (!repo.bare && inside(repo.root))) fail('unsafe_workspace', 'Private workspaces must live outside the original working tree and Git directory.')
  mkdirSync(dir, {recursive:true, mode:0o700})
  return join(dir, leaf)
}
export function createTaskWorkspace(cwd: string, options: { matrixId: string; base: Base; workspaceRoot: string }): TaskWorkspace {
  const { matrixId, base, workspaceRoot } = options
  const state = attached(cwd)
  const token = key(state.id + ':' + key(matrixId))
  const branch = 'pararepo-task/' + token
  const path = workspaceDestination(cwd, workspaceRoot, 'task-' + token)
  const result = { path, branch, base, matrixId }
  const old = load<WorkspaceRecord>(cwd, workspaceRef(path))
  if (old && (old.matrixId !== matrixId || old.base !== base)) fail('workspace_busy', 'Existing task workspace requires reconciliation.')
  if (existsSync(path)) {
    const loc = discoverRepository(path)
    if (old && loc?.root === path && loc?.commonDir === discoverRepository(cwd)?.commonDir && loc?.branchRef === 'refs/heads/' + branch) return result
    fail('workspace_busy', 'A different directory occupies the private workspace path.')
  }
  requireCurrent(cwd, base)
  writeOnce(cwd, workspaceRef(path), result)
  const add = base ? ['add','-b',branch,'--',path,base] : ['add','--orphan','-b',branch,'--',path]
  git(cwd, [...PRIVATE_OP,'worktree', ...add])
  return result
}
// The shared transport must already have fetched this exact commit and verified
// its registered repo/Matrix. A remote path is never trusted as a local checkout.
export function materializeSubmittedMember(cwd: string, options: {
  matrixId: string; base: Base; commit: string; workspaceRoot: string
}): WorkspaceMember {
  const { matrixId, base, commit, workspaceRoot } = options
  const state = attached(cwd)
  key(matrixId)
  resolveCommit(cwd, commit)
  if (base !== null) resolveCommit(cwd, base)
  if (base && !ancestor(cwd, base, commit)) {
    fail('foreign_commit', 'Imported submission no longer includes its registered start.')
  }
  const digest = key(JSON.stringify([state.id, matrixId, base, commit]))
  const path = workspaceDestination(cwd, workspaceRoot, 'received-' + digest)
  const spec = { path, base, matrixId, submitted: commit }
  if (!existsSync(path)) {
    writeOnce(cwd, workspaceRef(path), spec)
    git(cwd,[...PRIVATE_OP,'worktree','add','--detach','--',path,commit])
  }
  const member = { matrixId, workspace: path, commit }
  verifyMembers(cwd, [member])
  return member
}
function trackedDirty(cwd: string): boolean {
  return Boolean(git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']))
}
function ancestor(cwd: string, a: string, b: string): boolean {
  return gitResult(cwd, ['merge-base','--is-ancestor',a,b]).status === 0
}
function verifyMembers(cwd: string, members: WorkspaceMember[]): void {
  if (!members.length || new Set(members.map(m => m.matrixId)).size !== members.length) fail('invalid_members', 'Provide distinct requirements and at least one submitted commit.')
  const commonDir = discoverRepository(cwd)?.commonDir
  for (const m of members) {
    key(m.matrixId); resolveCommit(cwd,m.commit)
    const spec = load<WorkspaceRecord>(cwd, workspaceRef(m.workspace))
    const loc = discoverRepository(m.workspace)
    if (!spec || spec.matrixId !== m.matrixId || !loc || loc.commonDir !== commonDir || loc.root !== resolve(m.workspace) || loc.head !== m.commit || trackedDirty(m.workspace)) fail('unsubmitted_changes', 'A member needs an exact, clean submitted worktree: ' + m.matrixId)
    if (spec.base && !ancestor(cwd, spec.base, m.commit)) fail('foreign_commit', 'A submitted commit no longer descends from its registered task base.')
    if (m.resolution && (readRef(cwd, PREFIX + '/resolutions/' + m.resolution) !== m.resolution ||
      !ancestor(cwd, m.commit, m.resolution))) fail('unregistered_candidate', 'The merge resolution is not pinned to the submitted source.')
  }
}
export function finalizeIntegration(cwd: string, options: { path: string; base: Base; members: WorkspaceMember[] }): Integration {
  const { path, base, members } = options
  const rec = load<WorkspaceRecord>(cwd, workspaceRef(path)), here = discoverRepository(path)
  if (!rec?.members || !here?.head || here.commonDir !== discoverRepository(cwd)?.commonDir || rec.path !== here.root || rec.base !== base || memberText(rec.members) !== memberText(members)) fail('unregistered_candidate', 'The candidate does not match its registered inputs.')
  if (trackedDirty(path) || readRef(path, 'MERGE_HEAD') || (base && !ancestor(cwd, base, here.head)) || members.some(m => !ancestor(cwd,mergeSource(m),here.head!))) fail('incomplete_candidate', 'Resolve and commit all members in the independent integration workspace.')
  const record = { path, base, members, commit: here.head }
  // A content-identical merge can be reached from more than one Matrix; identity is not keyed on a path.
  const variant = key(JSON.stringify([base, memberText(members)]))
  writeOnce(cwd, preparedRef(here.head) + '/' + variant, {
    base, commit:here.head, members:members.map(({matrixId,commit,resolution}) => ({matrixId,commit,...(resolution && {resolution})})),
  })
  return record
}
export function assertPendingConflict(cwd: string, options: { path: string; base: Base; member: WorkspaceMember }) {
  const { path, base, member } = options
  const rec = load<WorkspaceRecord>(cwd, workspaceRef(path)), here = discoverRepository(path)
  if (!rec?.members || !here || rec.path !== path || here.root !== path ||
      here.commonDir !== discoverRepository(cwd)?.commonDir || here.branchRef !== null ||
      rec.base !== base || here.head !== (base ?? mergeSource(member)) ||
      memberText(rec.members) !== memberText([member]) || readRef(path, 'MERGE_HEAD') !== mergeSource(member))
    fail('unregistered_candidate', 'The pending merge no longer matches this request’s registered inputs.')
}
export function readConflictResolution(cwd: string, options: { path: string; base: Base; member: WorkspaceMember }): string | null {
  const { path, base, member } = options
  try {
    const { commit } = finalizeIntegration(cwd, { path, base, members: [member] })
    const ref = PREFIX + '/resolutions/' + commit
    if (readRef(cwd, ref) !== commit) {
      git(cwd, ['update-ref', ref, commit, zeroOid(cwd)])
    }
    return commit
  } catch (error) {
    if (error instanceof GovernanceError && ['incomplete_candidate', 'unregistered_candidate'].includes(error.code)) return null
    throw error
  }
}
export function prepareIntegration(cwd: string, options: { base: Base; members: WorkspaceMember[]; workspaceRoot: string }): Integration {
  const { base, members, workspaceRoot } = options
  const state = requireCurrent(cwd, base)
  verifyMembers(cwd, members)
  const digest = key(JSON.stringify([state.id, base, memberText(members)]))
  const path = workspaceDestination(cwd, workspaceRoot, 'integration-' + digest)
  const spec = { path, base, members }
  if (existsSync(path)) {
    if (readRef(path, 'MERGE_HEAD')) throw new IntegrationConflict(path)
    return finalizeIntegration(cwd, spec)
  }
  const first = base ?? mergeSource(members[0])
  git(cwd,[...PRIVATE_OP,'worktree','add','--detach','--',path,first])
  writeOnce(cwd, workspaceRef(path), spec)
  for (const member of members) {
    const source = mergeSource(member)
    if (ancestor(path, source, readRef(path,'HEAD')!)) continue
    const merged = gitResult(path, [...PRIVATE_OP,...TOOL_IDENT,'merge','--no-edit','--ff','--no-stat',...(!base ? ['--allow-unrelated-histories'] : []),'--',source])
    if (merged.status !== 0) {
      if (git(path, ['ls-files', '--unmerged', '-z'])) throw new IntegrationConflict(path)
      fail('integration_failed', merged.stderr.trim() || 'Git could not prepare the private integration workspace.')
    }
  }
  return finalizeIntegration(cwd, spec)
}

function targetCheckout(cwd: string, target: string): string | null {
  const records = git(cwd, ['worktree','list','--porcelain','-z']).split('\0\0')
  for (const record of records) {
    const fields = record.split('\0')
    if (fields.includes('branch ' + target)) {
      const path = fields.find(f => f.startsWith('worktree '))?.slice(9)
      if (!path || !existsSync(path) || discoverRepository(path)?.branchRef !== target) fail('checkout_unavailable','The target checkout is unavailable or has moved.')
      return realpathSync(path)
    }
  }
  return null
}
function changedPaths(cwd: string, before: string, after: string): string[] {
  return git(cwd,['diff','--no-renames','--name-only','-z',before,after,'--']).split('\0').filter(Boolean)
}
function sharesPath(left: string, right: string): boolean {
  left = left.replace(/\/$/, ''); right = right.replace(/\/$/, '')
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/')
}
function checkoutState(path: string, original: string, candidate: string, allowPreparedIndex = false): 'clean' | 'applied' {
  const touched = changedPaths(path,original,candidate)
  if (!touched.length) return 'applied'
  const status = git(path,['-c','status.renames=false','status','--porcelain=v1','-z','--ignored=matching','--untracked-files=all','--ignore-submodules=none']).split('\0').filter(Boolean)
  const relevant = status.filter(s => touched.some(f => sharesPath(f,s.slice(3))))
  if (!relevant.length) return 'clean'
  // The index may already have moved before a power loss. Confirm exactly the expected staged paths.
  if (allowPreparedIndex && relevant.every(s => s[1] === ' ' && 'AMDT'.includes(s[0]))) {
    const indexDiff = git(path,['diff','--cached','--no-renames','--name-only','-z',candidate,'--']).split('\0').filter(Boolean)
    if (indexDiff.every(f => touched.every(p => !sharesPath(f,p)))) return 'applied'
  }
  fail('checkout_has_changes','Uncommitted changes overlap the proposed update. Existing work and the candidate have been preserved.')
}
function emptyTree(cwd: string): string { return git(cwd,['hash-object','-w','-t','tree','--stdin'],'') }

// Keep the Git compare-and-update locks while changing the checked-out file view.
// Git's two-tree read preserves unrelated staged and unstaged work. No clean,
// stash or reset ever runs against the user's source directory.
async function lockedUpdate(cwd: string, commands: string[], prepareFiles: () => void | Promise<void>): Promise<void> {
  const proc = spawn('git',[...gitOptions,'update-ref','--stdin'],{cwd,env:gitEnvironment(),stdio:['pipe','pipe','pipe']})
  let errors = ''
  proc.stderr.on('data', chunk => { errors = (errors + chunk.toString()).slice(-4000) })
  proc.stdin.on('error', () => {})
  const finished = new Promise<number|null>((res,rej) => { proc.once('error',rej);proc.once('close',res) })
  void finished.catch(() => {})
  const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]()
  try {
    proc.stdin.write(['start',...commands,'prepare',''].join('\n'))
    for (const expected of ['start: ok','prepare: ok']) {
      const next = await lines.next()
      if (next.done || next.value !== expected) {
        if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end('abort\n')
        const status = await finished
        fail('concurrent_change',errors.trim() || 'Reference transaction failed: ' + status)
      }
    }
    await prepareFiles()
    proc.stdin.end('commit\n')
    if (await finished !== 0) fail('recovery_required',errors.trim() || 'Reconcile the acceptance before retrying.')
  } catch (e) {
    if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end('abort\n')
    await finished.catch(() => {})
    throw e
  }
}
export function getReceipt(cwd: string, id: string): AcceptanceReceipt | null {
  return load<AcceptanceReceipt>(cwd,receiptRef(id))
}
export function pendingAcceptance(cwd: string): AcceptanceReceipt | null {
  return load<AcceptanceReceipt>(cwd, PENDING)
}
function sameReceipt(existing: AcceptanceReceipt | null, record: AcceptanceReceipt): AcceptanceReceipt | null {
  if (existing && (existing.commit !== record.commit || existing.base !== record.base || existing.evidence !== record.evidence || existing.targetRef !== record.targetRef)) fail('idempotency_conflict','An existing acceptance ID is bound to different inputs.')
  return existing
}
function recordEvidence(evidence: string): void {
  if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 8192 || /[\0\r\n]/.test(evidence)) fail('missing_evidence','A durable, verified evidence reference is required.')
}
export async function acceptIntegration(cwd: string, options: { base: Base; candidate: string; receiptId: string; evidence: string; onCheckpoint?: AcceptanceCheckpoint; switchSnapshot?:()=>Promise<void> }): Promise<AcceptanceReceipt> {
  const { base, candidate, receiptId, evidence } = options
  key(receiptId); recordEvidence(evidence); resolveCommit(cwd,candidate)
  const state = attached(cwd)
  const record: AcceptanceReceipt = { receiptId, base, commit: candidate, targetRef: state.targetRef, evidence, ...(options.switchSnapshot && {snapshotRequired:true}) }
  const existing = sameReceipt(getReceipt(cwd,receiptId),record)
  if (existing) return existing
  const waiting = load<AcceptanceReceipt>(cwd,PENDING)
  if (waiting) {
    if (waiting.receiptId !== receiptId) fail('recovery_required','A prior acceptance must finish first: ' + waiting.receiptId)
    sameReceipt(waiting,record)
    return recoverAcceptance(cwd,{receiptId, onCheckpoint:options.onCheckpoint,switchSnapshot:options.switchSnapshot})
  }
  requireCurrent(cwd,base)
  if (base && !ancestor(cwd,base,candidate)) fail('non_fast_forward','The candidate does not include the current authority.')
  const variants = git(cwd,['for-each-ref','--format=%(refname)',preparedRef(candidate) + '/']).split('\n').filter(Boolean)
  if (!variants.some(ref => { const r = load<Integration>(cwd,ref); return r?.base === base && r.commit === candidate })) fail('unverified_candidate','This candidate has no registered combination at this base.')
  const checkout = targetCheckout(cwd,state.targetRef)
  if (checkout) checkoutState(checkout,base ?? emptyTree(checkout),candidate)
  const zero = zeroOid(cwd), pendingId = object(cwd,record)
  try {
    atomic(cwd,[verifyTarget(state.targetRef,base,zero),verify(STABLE,base,zero),verify(RESOURCES,base,zero),'create ' + PENDING + ' ' + pendingId])
  } catch (e) {
    const done = sameReceipt(getReceipt(cwd,receiptId),record)
    if (done) return done
    if (readRef(cwd,PENDING) !== pendingId) throw e
  }
  options.onCheckpoint?.('journaled')
  return recoverAcceptance(cwd,{receiptId, onCheckpoint:options.onCheckpoint,switchSnapshot:options.switchSnapshot})
}
export async function recoverAcceptance(cwd: string, options: { receiptId: string; onCheckpoint?: AcceptanceCheckpoint; switchSnapshot?:()=>Promise<void> }): Promise<AcceptanceReceipt> {
  const { receiptId } = options
  const old = getReceipt(cwd,receiptId)
  if (old) return old
  const pending = load<AcceptanceReceipt>(cwd,PENDING)
  if (!pending || pending.receiptId !== receiptId) fail('no_pending_acceptance','There is no matching acceptance to recover.')
  const state = attached(cwd), { base,commit,targetRef } = pending
  if (pending.snapshotRequired && !options.switchSnapshot) fail('recovery_required','Resume through the registered snapshot publication transaction.')
  if (state.targetRef !== targetRef || state.base !== base) fail('recovery_required','Authority moved outside this acceptance; no source or history has been overwritten.')
  if (state.observedHead !== base && state.observedHead !== commit) {
    // A separately authorized writer won before our conditional publication. Retain the
    // abandoned attempt and release its slot so the external change can be verified.
    const id = object(cwd,pending), zero = zeroOid(cwd)
    atomic(cwd,[verifyTarget(targetRef,state.observedHead,zero),verify(STABLE,base,zero),'create ' + PREFIX + '/superseded/' + key(receiptId) + '/' + id + ' ' + id,'delete ' + PENDING + ' ' + id])
    fail('base_moved','An external update won the race. Verify the external result and rebuild the candidate.')
  }
  const checkout = targetCheckout(cwd,targetRef), zero = zeroOid(cwd), oid = object(cwd,pending)
  const cmds = [update(targetRef,commit,state.observedHead,zero),update(STABLE,commit,base,zero),update(RESOURCES,commit,base,zero),'create ' + receiptRef(receiptId) + ' ' + oid,'create ' + PREFIX + '/receipt-sources/' + key(receiptId) + ' ' + commit,'delete ' + PENDING + ' ' + oid]
  try {
    await lockedUpdate(checkout ?? cwd,cmds,async () => {
      if (checkout && state.observedHead !== commit) {
        if (discoverRepository(checkout)?.branchRef !== targetRef) fail('checkout_moved','The checked-out target branch changed.')
        const original = base ?? emptyTree(checkout)
        if (checkoutState(checkout,original,commit,true) === 'clean') git(checkout,['read-tree','-m','-u',original,commit])
        options.onCheckpoint?.('index_prepared')
      }
      await options.switchSnapshot?.()
    })
  } catch (e) {
    const completed = sameReceipt(getReceipt(cwd,receiptId),pending)
    if (completed) return completed
    throw e
  }
  return getReceipt(cwd,receiptId) ?? fail('recovery_required','Acceptance was not durably recorded.')
}
export function acceptExternal(cwd: string, options: { base: Base; observed: string; receiptId: string; evidence: string }): AcceptanceReceipt {
  const { base, observed, receiptId, evidence } = options
  key(receiptId); recordEvidence(evidence); resolveCommit(cwd,observed)
  if (base !== null) resolveCommit(cwd,base)
  const state = attached(cwd)
  const receipt = { receiptId, base, commit: observed, evidence, targetRef: state.targetRef }
  const old = sameReceipt(getReceipt(cwd,receiptId),receipt)
  if (old) return old
  if (state.observedHead !== observed || state.base !== base || readRef(cwd,PENDING)) fail('base_moved','Observed or verified source changed; re-evaluate the external update.')
  const zero = zeroOid(cwd)
  try {
    atomic(cwd,[verify(PENDING,null,zero),verifyTarget(state.targetRef,observed,zero),update(STABLE,observed,base,zero),update(RESOURCES,observed,base,zero),'create ' + receiptRef(receiptId) + ' ' + object(cwd,receipt),'create ' + PREFIX + '/receipt-sources/' + key(receiptId) + ' ' + observed])
  } catch (e) {
    const completed = sameReceipt(getReceipt(cwd,receiptId),receipt)
    if (completed) return completed
    throw e
  }
  return receipt
}
export function retireWorkspace(cwd: string, options: { workspace: string; acceptedCommit: string; retainedRefs?: string[] }): void {
  const path = resolve(options.workspace), { acceptedCommit, retainedRefs = [] } = options
  resolveCommit(cwd,acceptedCommit)
  const ref = PREFIX + '/retirements/' + key(path)
  const plan = load<{acceptedCommit:string;head:string}>(cwd,ref + '/plan')
  if (plan && plan.acceptedCommit !== acceptedCommit) fail('idempotency_conflict','Retirement already refers to another fixed source.')
  if (load(cwd,ref + '/completed')) return
  const rec = load<WorkspaceRecord>(cwd,workspaceRef(path))
  if (!rec || readRef(cwd,PENDING)) fail('retirement_unavailable','The workspace is not known or has active acceptance work.')
  if (retainedRefs.length) fail('retirement_in_use','The workspace still has registered dependants.')
  const receipts = git(cwd,['for-each-ref','--format=%(refname)',PREFIX + '/receipts/']).split('\n').filter(Boolean)
  if (!receipts.some(ref => load<AcceptanceReceipt>(cwd,ref)?.commit === acceptedCommit)) fail('missing_receipt','The accepted commit has no durable acceptance receipt.')
  if (existsSync(path)) {
    const loc = discoverRepository(path)
    if (!loc || loc.root !== path || loc.commonDir !== discoverRepository(cwd)?.commonDir) fail('retirement_unavailable','The registered path belongs to another workspace.')
    if (trackedDirty(path) || git(path,['ls-files','--others','--ignored','--exclude-standard','-z'])) fail('retirement_in_use','The workspace contains uncommitted or ignored files.')
    if (!loc.head || !ancestor(cwd,loc.head,acceptedCommit)) fail('not_rebuildable','The workspace contains work absent from the accepted source.')
    writeOnce(cwd,ref + '/plan',{acceptedCommit,head:loc.head})
    git(cwd,['worktree','remove','--',path])
  } else if (!plan) {
    fail('retirement_unavailable','The workspace disappeared before it was approved for retirement.')
  }
  writeOnce(cwd,ref + '/completed',{acceptedCommit})
}
