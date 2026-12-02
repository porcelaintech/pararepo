import { useEffect, useMemo, useRef, useState, type Ref } from 'react'
import { ArrowRight, CircleDot, GitMerge } from 'lucide-react'
import { BoardRow } from './components/DashboardRow'
import { DashboardDisclosure } from './components/DashboardDisclosure'
import { Card, CardHeader, CardContent } from './components/ui/card'
import { Button } from './components/ui/button'
import { Spinner } from './vendor/shadcn/spinner'
import { timeLabel } from './overview'
import type { Matrix, Repository } from './overview'
import { EngineeringTimeline } from './EngineeringTimeline'
import { buildLineageTimeline, type EngineeringNode } from './lineage-timeline-model'
import './repository-lineage.css'

import { groupReceptionSources, receptionTitle, selectLineageBatch, unreceivedSources,
  type Active, type Batch, type Member } from './repository-lineage-graph'

type View = {repoId: string; trustedHead: string | null; nextBefore: number | null; active: Active[]; batches: Batch[]; observedAt: string; offline?: boolean; timeline?: EngineeringNode[]}

type Pages = { current: View | null; older: View[] }

function refreshPages(previous: Pages, current: View): Pages {
  const last = previous.current
  if (!last || !previous.older.length || current.nextBefore === null) return {current, older: []}
  if (last.nextBefore === current.nextBefore) return {...previous, current}
  const incoming = new Set(current.batches.map(batch => batch.seq))
  if (!last.batches.some(batch => incoming.has(batch.seq))) return {current, older: []}
  // Keep receipts that crossed the live page boundary while browsing older history.
  const cutoff = current.nextBefore
  const batches = last.batches.filter(batch => batch.seq < cutoff)
  if (!batches.length) return {...previous, current}
  const revisions = new Set(batches.flatMap(batch => batch.members.map(m => JSON.stringify([m.matrixId, m.revision]))))
  const archived = {...last, batches, active: [], timeline: last.timeline?.filter(node =>
    revisions.has(JSON.stringify([node.matrixId, node.revision])))}
  return {current, older: [archived, ...previous.older]}
}

async function readLineage(repoId: string, signal: AbortSignal, before?: number): Promise<View> {
  const path = '/api/repositories/' + encodeURIComponent(repoId) + '/lineage'
  const response = await fetch(path + (before ? '?before=' + before : ''), {
    cache: 'no-store', credentials: 'same-origin',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), headers: {Accept: 'application/json'},
  })
  if (response.status === 404) throw new Error('当前仓库暂未提供流转记录')
  if (!response.ok) throw new Error('流转记录读取失败')
  const view = await response.json() as View
  if (view.repoId !== repoId || !Array.isArray(view.active) || !Array.isArray(view.batches))
    throw new Error('流转记录格式不可用')
  return view
}

function Commit({oid}: {oid: string}) {
  return <code title={oid}>{oid.slice(0, 9)}</code>
}

function SourceMember({member, open}: {member: Member; open?: () => void}) {
  const content = <span className="board-row-label" title={member.title + ' · 修订 ' + member.revision + ' · 送验 ' + member.candidateOid}>
    <span className="board-text">{member.title}</span>
    <small>修订 {member.revision} · 送验 <Commit oid={member.candidateOid}/></small>
  </span>
  return <li className="reception-member">
    {open ? <BoardRow className="board-flat-row" onClick={open}>{content}</BoardRow>
      : <div className="board-flat-row">{content}</div>}
  </li>
}

function ReceptionDetail({batch, trustedHead, revisions, openMatrix, region}: {
  batch: Batch; trustedHead: string | null; revisions: Map<string, number>; openMatrix: (id: string) => void
  region: Ref<HTMLElement>
}) {
  const groups = groupReceptionSources(batch)
  const before = batch.kind === 'external' ? '核验前' : '接收前'
  const after = batch.kind === 'external' ? '核验后' : batch.kind === 'initial' ? '登记提交' : '接收后'
  return <section className="reception-detail" aria-label="源码接收详情" ref={region} tabIndex={-1}>
    <Card size="sm">
      <CardHeader>
        <h3 className="text-sm font-semibold">{receptionTitle(batch)}</h3>
        <time className="board-quiet" dateTime={batch.at}>{timeLabel(batch.at)}</time>
      </CardHeader>
      <CardContent>
        <div className="reception-path" aria-label="仓库可信提交变化">
          <span>{batch.kind === 'initial' ? '仓库起点' : before}
            {batch.previous ? <Commit oid={batch.previous}/> : <span>无前序提交</span>}
          </span>
          <span className="reception-arrow"><ArrowRight size={15} aria-hidden="true"/></span>
          <span className="reception-destination" data-trusted={batch.head === trustedHead || undefined}
            data-inputs={groups.length > 0 || undefined}>
            {after}<Commit oid={batch.head}/>
          </span>
        </div>
        {groups.length > 0 && <div aria-label="本批收录来源">
          {groups.map(group => <div className="reception-group" key={group.key}>
            <span className="reception-origin">
              {group.fromPrevious ? '从接收前提交分出' : group.origin.kind === 'commit'
                ? <>任务起点 <Commit oid={group.origin.oid}/></>
                : group.origin.kind === 'empty' ? '空仓起步' : '起点待核实'}
            </span>
            <ul className="reception-members">{group.members.map(member => <SourceMember member={member} key={member.requestId}
              open={revisions.get(member.matrixId) === member.revision ? () => openMatrix(member.matrixId) : undefined}/>)}</ul>
          </div>)}
        </div>}
        {batch.kind === 'external' && <p className="board-quiet">外部更新已核验。</p>}
        {batch.kind === 'batch' && groups.length === 0 && <p className="board-quiet">这条记录没有可核对的成员来源。</p>}
      </CardContent>
      {(groups.length > 0 || batch.externalEvidenceId) && <CardContent>
        <DashboardDisclosure label={batch.kind === 'external' ? '查看核验证据' : '验证与冲突解决'}>
          {batch.externalEvidenceId && <p className="board-quiet">核验证据 <Commit oid={batch.externalEvidenceId}/></p>}
          {batch.members.length > 0 && <ul className="reception-evidence">{batch.members.map(member => <li key={member.requestId}
            title={[member.title, '验证 ' + member.integrationEvidenceId, member.resolutionOid && '冲突解决 ' + member.resolutionOid].filter(Boolean).join(' · ')}>
            {member.title} · 验证 <Commit oid={member.integrationEvidenceId}/>
            {member.resolutionOid && <> · 冲突解决 <Commit oid={member.resolutionOid}/></>}
          </li>)}</ul>}
        </DashboardDisclosure>
      </CardContent>}
    </Card>
  </section>
}

export function RepositoryLineage({repo, matrices, refreshKey, offline, openMatrix}: {
  repo: Repository; matrices: Matrix[]; refreshKey: string; offline: boolean; openMatrix: (id: string) => void
}) {
  const [{current, older}, setPages] = useState<Pages>({current: null, older: []})
  const [error, setError] = useState('')
  const [pageError, setPageError] = useState('')
  const [retry, setRetry] = useState(0)
  const [before, setBefore] = useState<number>()
  const [selectedBatch, setSelectedBatch] = useState<number>()
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [taskColors] = useState(() => new Map<string, number>())
  const detail = useRef<HTMLElement>(null)
  useEffect(() => {
    if (selectedBatch !== undefined) detail.current?.focus()
  }, [selectedBatch, archiveOpen])
  useEffect(() => {
    const controller = new AbortController()
    readLineage(repo.id, controller.signal).then(view => {
      if (!controller.signal.aborted) { setPages(previous => refreshPages(previous, view)); setError('') }
    }, failure => {
      if (!controller.signal.aborted) setError(failure.message)
    })
    return () => controller.abort()
  }, [repo.id, refreshKey, offline, retry])
  useEffect(() => {
    if (!before) return
    const controller = new AbortController()
    readLineage(repo.id, controller.signal, before).then(view => {
      if (controller.signal.aborted) return
      setPages(previous => {
        const tail = previous.older.at(-1) ?? previous.current
        return tail?.nextBefore === before ? {...previous, older: [...previous.older, view]} : previous
      })
      setBefore(undefined)
    }, failure => {
      if (!controller.signal.aborted) { setPageError(failure.message); setBefore(undefined) }
    })
    return () => controller.abort()
  }, [repo.id, before])
  const pages = useMemo(() => current ? [current, ...older] : [], [current, older])
  const batches = useMemo(() => [...new Map(pages.flatMap(page => page.batches).map(b => [b.seq, b])).values()]
    .sort((a, b) => b.seq - a.seq), [pages])
  const model = useMemo(() => Array.isArray(current?.timeline) ? buildLineageTimeline(pages, repo.name, taskColors) : null,
    [pages, current, repo.name, taskColors])
  const engineering = !!model?.nodes.length
  const next = (older.at(-1) ?? current)?.nextBefore
  const revisions = new Map(matrices.map(m => [m.id, m.revision]))
  const focus = selectLineageBatch(batches, selectedBatch)
  const pending = unreceivedSources(current?.active ?? [])
  const pagination = <>
    {pageError && <p className="board-quiet" role="status">{pageError}</p>}
    {next != null && <Button variant="ghost" size="xs" disabled={!!before}
      onClick={() => {setPageError(''); setBefore(next)}}>{before ? '正在读取…' : '加载更早记录'}</Button>}
  </>
  const history = focus ? <div className="reception-layout">
    <nav className="reception-history" aria-label="仓库主线记录">
      <header className="board-panel-heading"><GitMerge size={16} aria-hidden="true"/><h2>仓库主线</h2></header>
      <ol>{batches.map(batch => <li key={batch.seq}>
        <BoardRow className="board-flat-row" aria-current={focus.seq === batch.seq ? 'step' : undefined}
          onClick={() => setSelectedBatch(batch.seq)}>
          <span className="board-row-label" title={[receptionTitle(batch), batch.head, timeLabel(batch.at)].join(' · ')}>
            <span className="board-text">{engineering && batch.kind === 'batch' && !!batch.members.length ? batch.members.map(m => m.title).join('、') : receptionTitle(batch)}</span>
            <small><Commit oid={batch.head}/> · <time dateTime={batch.at}>{timeLabel(batch.at)}</time></small>
          </span>
        </BoardRow>
      </li>)}</ol>
      {!engineering && pagination}
    </nav>
    <ReceptionDetail key={focus.seq} batch={focus} trustedHead={current?.trustedHead ?? null} revisions={revisions} openMatrix={openMatrix} region={detail}/>
  </div> : <div>
    <p className="board-quiet">暂无仓库接收记录</p>
    {!engineering && pagination}
  </div>
  function openReceipt(seq: number) {
    setSelectedBatch(seq)
    setArchiveOpen(true)
  }
  return <section className="repository-lineage" data-engineering={engineering || undefined} aria-label="任务流转">
    {error && <p role="status" className="board-quiet">{error} <Button variant="ghost" size="xs"
      onClick={() => setRetry(n => n + 1)}>重试流转记录</Button></p>}
    {!current && !error && <p role="status" className="board-quiet loading-status">
      <Spinner aria-hidden="true"/>正在读取流转记录…
    </p>}
    {current && <>
      {(offline || current.offline || error) && <p className="board-quiet">截至 {timeLabel(current.observedAt)} 的已知记录</p>}
      {engineering && model ? <>
        <div className="lineage-chart-pane">
          <EngineeringTimeline model={model} openReceipt={openReceipt}
            onOpenTask={openMatrix} canOpenTask={(id, revision) => revisions.get(id) === revision}/>
        </div>
        <div className="lineage-archive">
          {focus && <DashboardDisclosure label={'仓库接收记录（' + batches.length + '）'}
            open={archiveOpen} onOpenChange={setArchiveOpen}>{history}</DashboardDisclosure>}
          {pagination}
        </div>
      </> : history}
      {pending.length > 0 && <div className="reception-pending">
        <DashboardDisclosure label={'待确认接收的提交（' + pending.length + '）'}>
          <ul>{pending.map(task => {
            const awaitingReceipt = task.receiptPending || repo.pendingReceipts?.includes(task.matrixId)
            const description = [task.title, '送验 ' + task.candidateOid,
              task.request?.resolutionOid && '冲突解决 ' + task.request.resolutionOid,
              awaitingReceipt && '正等待回执'].filter(Boolean).join(' · ')
            return <li key={JSON.stringify([task.matrixId,task.revision])} title={description}>
              <CircleDot size={13} aria-hidden="true"/> {task.title} · 送验 <Commit oid={task.candidateOid}/>
              {task.request?.resolutionOid && <> · 冲突解决 <Commit oid={task.request.resolutionOid}/></>}
              {awaitingReceipt && <> · 正等待回执</>}
            </li>
          })}</ul>
        </DashboardDisclosure>
      </div>}
    </>}
  </section>
}
