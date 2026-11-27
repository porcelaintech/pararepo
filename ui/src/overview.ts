import type { TreeProject } from './project-tree-data'
export interface Repository {
  id: string
  name: string
  observedHead: string | null
  baselineStatus?: string
  pendingReceipts?: string[]
  trustedHead: string | null
  trustedHeadCommittedAt?: string
  versionDiff: { artifactId: string; missing: { matrixId: string; title: string; revision: number }[]; unknown?: { matrixId: string; title: string; revision: number }[] } | null
}

export type MatrixActivity = { observedAt: string; startedAt?: string } & (
  | { state: 'working' | 'idle' | 'paused' }
  | { state: 'unknown'; cause?: 'stale' | 'new_turn' | 'offline' }
  | { state: 'awaiting_user'; question: string }
)

export interface Matrix {
  id: string
  title: string
  goal: string
  revision: number
  target: string
  repoIds: string[]
  stage: string
  releaseProgress?: 'source_fixed' | 'awaiting_installation'
  reason: string | null
  activity?: MatrixActivity | null
  verifyingRepoIds?: string[]
  planReady?: boolean
  submissionProgress?: Record<string, 'source_fixed' | 'validating'>
  executor?: string | null
  lastFailure?: { at: string; reason: string; phase: string | null } | null
  createdAt: string
  updatedAt: string
  inputUpdates?: { outputKey: string; producerId: string; revision: number }[]
  dependencies: { producerId: string; revision: number; outputKey: string; qualification: string; sha256?: string }[]
  acceptedSources: Record<string, string>
  delivery: { evidenceId: string; summary: string } | null
}

export interface RequestRecord {
  id: string
  matrixId: string
  revision?: number
  repoId: string
  sequence: number
  state: string
  reason: string | null
  resources: string[]
  eligiblePosition?: number | null
}

export interface InstalledTask {
  matrixId: string
  revision: number
  title: string
}

export interface DesktopReceipt {
  evidenceId: string
  observedAt: string
  dmgSha256: string
  manifestSha256: string
  received: InstalledTask[]
  excluded: InstalledTask[]
}

export interface Artifact {
  id: string
  repoId: string
  label: string
  source: string
  createdAt: string
  inUse: boolean
  installation?: DesktopReceipt
}

export interface RegistrationIssue {
  id: string
  title: string
  repoIds: string[]
  kind: 'baseline' | 'repository' | 'registration'
  observedAt: string
}

export interface Overview {
  projects?: TreeProject[]
  offline?: boolean
  registrationIssues?: RegistrationIssue[]
  repos: Repository[]
  matrices: Matrix[]
  queue: RequestRecord[]
  artifacts: Artifact[]
}

function verifiedInstallation(value:unknown): value is DesktopReceipt {
  if (!value || typeof value!=='object') return false
  const r=value as Partial<DesktopReceipt>
  const sha=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
  const ids=new Set<string>()
  const tasks=(list:unknown)=>Array.isArray(list) && list.every(t=>{
    if (!t || typeof t.matrixId!=='string' || !t.matrixId || !Number.isSafeInteger(t.revision) ||
        t.revision<1 || typeof t.title!=='string' || ids.has(t.matrixId)) return false
    ids.add(t.matrixId)
    return true
  })
  return sha(r.evidenceId) && sha(r.dmgSha256) && sha(r.manifestSha256) &&
    typeof r.observedAt==='string' && Number.isFinite(Date.parse(r.observedAt)) && tasks(r.received) && tasks(r.excluded)
}

export function decodeOverview(raw: unknown): Overview {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid overview')
  const value = raw as Partial<Overview>
  if ((value.offline !== undefined && typeof value.offline !== 'boolean') || !Array.isArray(value.repos) || !Array.isArray(value.matrices) || !Array.isArray(value.queue) ||
      (value.artifacts !== undefined && !Array.isArray(value.artifacts))) throw new Error('Invalid overview')
  if (!value.repos.every(r => r && typeof r.id === 'string' && typeof r.name === 'string') ||
      !value.matrices.every(m => m && typeof m.id === 'string' && typeof m.title === 'string' && typeof m.stage === 'string' && Array.isArray(m.repoIds)) ||
      !value.queue.every(q => q && typeof q.id === 'string' && typeof q.repoId === 'string' && typeof q.matrixId === 'string') ||
      !(value.artifacts || []).every(a => a && typeof a.id === 'string' && typeof a.label === 'string' && typeof a.repoId === 'string')) {
    throw new Error('Incomplete overview')
  }
  const registrationIssues = value.registrationIssues ?? []
  if (!Array.isArray(registrationIssues) || !registrationIssues.every(issue => issue && typeof issue.id === 'string' &&
      typeof issue.title === 'string' && Array.isArray(issue.repoIds) && typeof issue.observedAt === 'string' &&
      ['baseline', 'repository', 'registration'].includes(issue.kind))) throw new Error('Invalid registration observations')
  if (value.projects !== undefined && (!Array.isArray(value.projects) || !value.projects.every(p => p && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.repoIds) && p.repoIds.every(id => typeof id === 'string')))) throw new Error('Invalid project list')
  return { projects: value.projects ?? [], offline: value.offline === true, repos: value.repos, matrices: value.matrices, queue: value.queue,
    artifacts: (value.artifacts || []).map(a=>{
      if (a.installation===undefined || verifiedInstallation(a.installation)) return a
      const { installation, ...archive }=a
      return archive
    }), registrationIssues }
}

export const stageLabels: Record<string, string> = {
  planned: '调研与规划', developing: '修改中', validating: '验证中', waiting: '等待接收',
  integrating: '整合中', partial: '部分接收', accepted: '已接收', delivered: '已交付',
  blocked: '待处理', cancelled: '已取消', superseded: '已由后续需求交付',
}
export const stageName = (stage: string) => stageLabels[stage] || '阶段待核实'

function releaseStageName(m: Matrix) {
  if (m.target !== 'release' || isFinished(m)) return null
  switch (m.releaseProgress) {
    case 'source_fixed': return '来源已固定'
    case 'awaiting_installation': return '待安装核验'
    default: return null
  }
}

export function matrixStageName(matrix: Matrix, stage = matrix.stage) {
  return releaseStageName(matrix) ?? stageName(stage)
}
export function activityLabel(matrix: Matrix): string | null {
  if (isFinished(matrix)) return null
  const state = matrix.activity?.state
  if (matrix.activity?.state === 'awaiting_user') return '等你确认：' + matrix.activity.question
  if (state === 'working') return '正在工作'
  if (state === 'paused') return '已暂停'
  if (state === 'idle') return '本轮执行已结束'
  if (!matrix.activity) return '尚无运行记录'
  if (matrix.activity.state === 'unknown') {
    switch (matrix.activity.cause) {
      case 'stale': return '最近活动已过期，运行待核实'
      case 'new_turn': return '新一轮尚未确认接续此需求'
      case 'offline': return '连接中断，运行待核实'
    }
  }
  return '运行状态待核实'
}

export function workflowIssue(matrix: Matrix): string | null {
  if (matrix.stage !== 'blocked') return null
  return workPhase(matrix) === 'validating' ? '验证待处理' : '流程待处理'
}

export function workPhase(matrix: Matrix) {
  return matrix.stage === 'blocked' ? matrix.lastFailure?.phase ?? matrix.stage : matrix.stage
}

export type PhaseMarker = {position: number | null; tone: 'active' | 'waiting' | 'unconfirmed'}

// Positions are distances between the four original stations (0 through 3).
export const railStops = {
  planned: { at: 0, label: '调研与规划' },
  ready_to_edit: { at: 0.5, label: '方案已定，准备修改' },
  developing: { at: 1, label: '修改中' },
  source_fixed: { at: 1.5, label: '改动版本已固定，待验证' },
  validating: { at: 2, label: '验证中' },
  waiting: { at: 2 + 1 / 3, label: '验证通过，排队待接收' },
  integrating: { at: 2 + 2 / 3, label: '整合中' },
  accepted: { at: 3, label: '已接收' },
}

export function developmentProgress(m: Matrix, repoId?: string, request?: RequestRecord, offline = false): PhaseMarker & {label: string} {
  const phase = workPhase(m)
  // Queue entries and submissions are scoped to this repository. A sibling's
  // receipt or claim must never advance the dot on this repository's track.
  const queued = request?.state === 'queued' || request?.state === 'blocked'
  const submission = repoId ? m.submissionProgress?.[repoId] : undefined
  let step = phase
  if (repoId && isAcceptedIn(m, repoId)) step = 'accepted'
  else if (request?.state === 'claimed') step = 'integrating'
  else if (queued) step = 'waiting'
  else if (submission) step = submission
  else if (phase === 'planned' && m.planReady) step = 'ready_to_edit'
  else if (m.repoIds.length > 1 && ['partial','waiting','integrating','validating'].includes(phase)) step = 'unknown'

  const stop = Object.hasOwn(railStops, step) ? railStops[step as keyof typeof railStops] : null
  const waiting = step === 'waiting' || (step === 'source_fixed' && phase === 'validating') || m.activity?.state === 'awaiting_user'
  const verification = step === 'validating' || step === 'integrating'
  const observedRunner = verification && m.verifyingRepoIds !== undefined
    ? !!repoId && m.verifyingRepoIds.includes(repoId) : m.activity?.state === 'working'
  const paused = m.activity?.state === 'paused' || m.activity?.state === 'awaiting_user'
  const active = !!stop && !offline && !waiting && !paused && step !== 'accepted' && m.stage !== 'blocked' && observedRunner
  return { position: stop?.at ?? null, label: stop?.label ?? '本仓阶段待核实',
    tone: active ? 'active' : waiting ? 'waiting' : 'unconfirmed' }
}

const executors: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', deepseek: 'DeepSeek Harness', 'chatgpt-work': 'ChatGPT Work', mcp: 'MCP Agent' }
export function executorLabel(matrix: Matrix) {
  const id = matrix.executor
  if (!id) return undefined
  if (/^adapter\.[a-z0-9][a-z0-9-]{0,47}$/u.test(id)) return id.slice('adapter.'.length)
  return Object.hasOwn(executors, id) ? executors[id] : undefined
}

export function activityElapsed(activity: MatrixActivity) {
  if (!activity.startedAt) return null
  const through = activity.state === 'working' ? Date.now() : Date.parse(activity.observedAt)
  const minutes = Math.floor((through - Date.parse(activity.startedAt)) / 60_000)
  if (!Number.isFinite(minutes) || minutes < 0) return null
  const elapsed = minutes === 0 ? '不足 1 分钟' : minutes + ' 分钟'
  return activity.state === 'unknown' ? '截至最近观测，' + elapsed : elapsed
}

export const isFinished = (m: Matrix) => ['delivered', 'cancelled', 'superseded'].includes(m.stage)
export const isInRepository = (m: Matrix, repoId: string) => m.repoIds.includes(repoId)

export function isAcceptedIn(m: Matrix, repoId: string) {
  return !!m.acceptedSources && Object.hasOwn(m.acceptedSources, repoId)
}

export function timeLabel(value: string) {
  const time = new Date(value)
  return Number.isFinite(time.getTime()) ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(time) : '时间待核实'
}

/** Assign each demand revision one place in this repository's overview. */
export function workspaceSections(repo: Repository | undefined, matrices: Matrix[]) {
  const key = (id: string, revision: number) => JSON.stringify([id, revision])
  const missing = repo?.versionDiff?.missing || []
  const absentFromVersion = new Set(missing.map(item => key(item.matrixId, item.revision)))
  const currentVersionGap = (m: Matrix) => absentFromVersion.has(key(m.id, m.revision))
  const releases = matrices.filter(m => releaseStageName(m) !== null && !currentVersionGap(m))
  const releaseIds = new Set(releases.map(m => m.id))
  const accepted = matrices.filter(m => repo && isAcceptedIn(m, repo.id) && !releaseIds.has(m.id) && !currentVersionGap(m))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  // Open obligations always remain visible. Older finished receipts can be found in history.
  const recent = new Set(accepted.filter(isFinished).slice(0, 5).map(m => m.id))
  const latest = accepted.filter(m => !isFinished(m) || recent.has(m.id))
  const alreadyShown = new Set([...releases, ...latest].map(m => m.id))
  for (const m of matrices) if (currentVersionGap(m)) alreadyShown.add(m.id)
  const pendingReceipts = matrices.filter(m => repo?.pendingReceipts?.includes(m.id) && !alreadyShown.has(m.id) && !isFinished(m))
  for (const m of pendingReceipts) alreadyShown.add(m.id)
  const remaining = matrices.filter(m => !alreadyShown.has(m.id))
  return {
    pendingReceipts,
    development: remaining.filter(m => !isFinished(m)),
    releases,
    latest,
    missing,
    history: remaining.filter(isFinished).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  }
}

export function baselineSummary(repo: Repository | undefined, hasReceipts: boolean): string | null {
  if (repo?.baselineStatus === 'awaiting_identification') return '基线待辨认'
  const external = !!repo && repo.observedHead !== repo.trustedHead
  if (!repo?.trustedHead) return external ? '来源待核验，尚无可信基线' : '尚无可信基线'
  if (external) return '外部改动待核验，沿用已验基线'
  return hasReceipts ? null : '基线已确认'
}
