export type Origin = {kind: 'commit'; oid: string} | {kind: 'empty' | 'unknown'}
export type Task = {matrixId: string; revision: number; title: string; module?: string; displayName?: string; compactName?: string; colorIndex?: number; origin: Origin}
export type Active = Task & {
  submittedOid?: string
  receiptPending?: boolean
  request: {candidateOid: string; resolutionOid?: string} | null
}
export type Member = Task & {requestId: string; candidateOid: string; resolutionOid?: string; integrationEvidenceId: string}
export type Batch = {seq: number; at: string; kind: 'initial' | 'external' | 'batch'; head: string; previous: string | null; externalEvidenceId?: string; members: Member[]}

export function selectLineageBatch(batches: Batch[], selection?: number) {
  return batches.find(batch => batch.seq === selection) ?? batches[0]
}

export function groupReceptionSources(batch: Batch) {
  const origins = new Map<string, {key: string; origin: Origin; fromPrevious: boolean; members: Member[]}>()
  for (const member of batch.members) {
    const {origin} = member
    const key = origin.kind === 'commit' ? 'commit:' + origin.oid
      : origin.kind === 'empty' ? 'empty' : 'unknown:' + member.requestId
    const fromPrevious = origin.kind === 'commit' && origin.oid === batch.previous
    const group = origins.get(key) ?? {key, origin, fromPrevious, members: []}
    group.members.push(member)
    origins.set(key, group)
  }
  return [...origins.values()]
}

export function unreceivedSources(active: Active[]) {
  return active.flatMap(task => {
    const candidateOid = task.submittedOid ?? task.request?.candidateOid
    return candidateOid ? [{...task, candidateOid}] : []
  })
}

export function receptionTitle(batch: Batch) {
  if (batch.kind === 'initial') return '初始可信来源'
  if (batch.kind === 'external') return '核验外部更新'
  return batch.members.length > 0 ? '接收 ' + batch.members.length + ' 项需求' : '仓库接收记录'
}
