import { activityLabel, executorLabel, isAcceptedIn, isFinished, matrixStageName, railStops, workPhase, workflowIssue } from './overview.ts'
import { matrixNames } from './matrix-names.ts'
import type { Matrix, Overview, PhaseMarker, RequestRecord } from './overview.ts'

export const columns = [
  ['development', '开发'], ['verification', '验证'], ['reception', '接收'],
] as const
type Column = typeof columns[number][0] | 'other'
type Card = { matrix: Matrix; title: string; caption: string; live: boolean; needsAnswer: boolean; repoContext?: string;
  track: PhaseMarker; position?: number; sequence?: number }
type RunningTask = { id: string; title: string; work: { repo: string; caption: string; track: PhaseMarker }[] }
type Lane = { key: string; label: string; destination?: string; cards: Record<Column, Card[]> }

const key = (id: string, revision: number, repo?: string) => JSON.stringify([id, revision, repo])
const canRun = (m: Matrix) =>
  m.stage !== 'blocked' && m.activity?.state !== 'awaiting_user' && m.activity?.state !== 'paused'

export function buildGlobalWorkbench(data: Overview) {
  const lanes = new Map<string, Lane>()
  const lane = (id: string, label: string, destination?: string): Lane => {
    const row = { key: id, label, destination, cards: { development: [], verification: [], reception: [], other: [] } }
    lanes.set(id, row)
    return row
  }
  for (const repo of data.repos) lane(repo.id, repo.name, repo.id)
  const cross = lane('@cross', '跨仓需求')
  const standalone = lane('@standalone', '独立需求', 'standalone')
  const active = data.matrices.filter(m => !isFinished(m))
  const requests = new Map<string, RequestRecord>()
  for (const request of data.queue) {
    if (!request.revision || !['queued', 'blocked', 'claimed'].includes(request.state)) continue
    const id = key(request.matrixId, request.revision, request.repoId)
    if (!requests.has(id) || request.state === 'claimed') requests.set(id, request)
  }
  const pending = new Map(data.repos.map(r => [r.id, new Set(r.pendingReceipts)]))
  const names = matrixNames(active, data.repos, undefined, data.queue)
  const running = new Map<string, RunningTask>()
  const answers = new Set<string>()

  for (const matrix of active) {
    const { id, revision, target, repoIds, activity } = matrix
    const own = key(id, revision)
    const needsAnswer = activity?.state === 'awaiting_user'
    const entry = names.get(id)
    const title = entry && entry.members.length > 1
      ? matrix.title + ' · 第 ' + (entry.members.indexOf(matrix) + 1) + ' 项'
      : entry?.label ?? matrix.title
    const repoLabels = [...new Set(repoIds)].map(id => lanes.get(id)?.label ?? id)
    const repoContext = repoLabels.length > 1 ? repoLabels.join('、') : undefined
    const phase = workPhase(matrix)
    const status = [needsAnswer ? '等你确认' : activity?.state === 'working' ? null : activityLabel(matrix),
      workflowIssue(matrix)].filter(Boolean).join(' · ')
    const add = (row: Lane, column: Column, description: string, step?: keyof typeof railStops,
      observed = false, request?: RequestRecord, waiting = false) => {
      const live = observed && !data.offline && canRun(matrix)
      const caption = [description, executorLabel(matrix)].filter(Boolean).join(' · ')
      const position = request?.state === 'queued' && typeof request.eligiblePosition === 'number'
        ? request.eligiblePosition : undefined
      const track: PhaseMarker = {position: step ? railStops[step].at : null,
        tone: live ? 'active' : waiting || needsAnswer ? 'waiting' : 'unconfirmed'}
      row.cards[column].push({matrix, title, caption, live, needsAnswer, repoContext, track,
        position, sequence: request?.sequence})
      if (live) {
        let task = running.get(own)
        if (!task) {
          task = {id, title, work: []}
          running.set(own, task)
        }
        const repo = row === cross ? repoLabels.join('、') : row.label
        task.work.push({repo, caption, track})
      }
      if (needsAnswer) answers.add(own)
    }
    const development = (row: Lane) => {
      const editing = activity?.state === 'working' && !data.offline && canRun(matrix)
      const stage = target === 'research' ? '正在调研' : phase === 'developing' ? '正在修改' : '正在规划'
      const step = phase === 'developing' ? phase : matrix.planReady ? 'ready_to_edit' : 'planned'
      add(row, 'development', [editing ? stage : matrixStageName(matrix), status].filter(Boolean).join(' · '), step, editing)
    }
    let projected = false
    for (const repo of new Set(repoIds)) {
      const row = lanes.get(repo)
      if (!row) continue
      if (isAcceptedIn(matrix, repo)) continue
      const request = requests.get(key(id, revision, repo))
      const verifying = !data.offline && canRun(matrix) && matrix.verifyingRepoIds?.includes(repo) === true
      const progress = matrix.submissionProgress?.[repo]
      const receiptPending = pending.get(repo)?.has(id)
      if (receiptPending) add(row, 'reception', '来源已入仓，接收待完成', 'integrating', false, undefined, true)
      else if (request) {
        const integrating = request.state === 'claimed' && verifying
        const queue = request.state === 'claimed' ? '已认领，执行待核实'
          : [request.state === 'queued' && typeof request.eligiblePosition === 'number'
            ? '候补第 ' + request.eligiblePosition + ' 位'
            : request.state === 'blocked' ? '接收待处理' : '待接收，队位待核实', request.reason].filter(Boolean).join(' · ')
        const description = integrating ? '整合验证执行中' : [queue, needsAnswer && '等你确认'].filter(Boolean).join(' · ')
        const claimed = request.state === 'claimed'
        add(row, 'reception', description, claimed ? 'integrating' : 'waiting', integrating, request, !claimed)
      } else if (target === 'release' && matrix.releaseProgress) {
        add(row, 'other', matrixStageName(matrix))
      } else if (progress || verifying || (repoIds.length === 1 && phase === 'validating')) {
        const description = verifying ? '验证执行中' : workflowIssue(matrix) ??
          (progress === 'source_fixed' ? '来源已固定，待验证' : '验证阶段，执行待核实')
        const step = !verifying && progress === 'source_fixed' ? 'source_fixed' : 'validating'
        add(row, 'verification', [description, needsAnswer && '等你确认'].filter(Boolean).join(' · '),
          step, verifying, undefined, step === 'source_fixed')
      } else if (repoIds.length === 1 && ['planned', 'developing'].includes(phase)) {
        development(row)
      } else continue
      projected = true
    }
    const row = !repoIds.length ? standalone : repoIds.length > 1 ? cross : lanes.get(repoIds[0]) ?? cross
    const allAccepted = repoIds.length > 0 && repoIds.every(repo => isAcceptedIn(matrix, repo))
    const planning = ['planned', 'developing'].includes(phase)
    if (!allAccepted && planning && !projected) {
      development(row)
    } else if (!projected || (needsAnswer && row === cross)) {
      add(row, 'other', [matrixStageName(matrix), status].filter(Boolean).join(' · '))
    }
  }

  for (const row of lanes.values()) {
    row.cards.reception.sort((a, b) =>
      (a.position ?? Infinity) - (b.position ?? Infinity) ||
      (a.sequence ?? Infinity) - (b.sequence ?? Infinity))
  }
  return {
    running: [...running.values()],
    rows: [...lanes.values()].filter(row => Object.values(row.cards).some(cards => cards.length)),
    executing: data.offline ? null : running.size,
    awaiting: answers.size,
  }
}
