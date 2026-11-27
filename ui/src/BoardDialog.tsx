import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, X } from 'lucide-react'
import { queuePosition } from './matrix-names'
import { activityElapsed, activityLabel, executorLabel, matrixStageName, timeLabel, workPhase, type Artifact, type Matrix, type Overview, type Repository } from './overview'
import { Dialog } from '@base-ui/react/dialog'
import { DashboardDisclosure } from './components/DashboardDisclosure'
import { TextField } from './components/affectui/text-field-clean'
import { Button } from './components/ui/button'
import { NativeSelect, NativeSelectOption } from './components/ui/native-select'
import { compareReceived, compareReleaseLookup, findReleaseContents } from './release-contents'
import './board-dialog.css'
import './release-contents.css'

export type BoardInspection =
  | { kind: 'matrix'; id: string }
  | { kind: 'group'; ids: string[]; title: string }
  | { kind: 'source'; repoId: string }
  | { kind: 'artifact'; id: string }
  | { kind: 'unconfirmed'; repoId: string }

interface Props {
  selection: BoardInspection | null
  data: Overview
  onSelect: (next: BoardInspection) => void
  onClose: () => void
}

const targets: Record<string, string> = {
  research: '研究结果', repo_accepted: '代码接收', release: '发布归档',
}
const qualifications: Record<string, string> = {
  accepted_source: '已接收来源', fixed_file: '固定文件', delivered_result: '已交付成果',
}

function Fact({ name, children, valueTitle }: { name: string; children: ReactNode; valueTitle?: string }) {
  const fullValue = valueTitle ?? (typeof children === 'string' || typeof children === 'number' ? String(children) : undefined)
  return <div className="bdg-fact"><dt title={name}>{name}</dt><dd title={fullValue}>{children}</dd></div>
}

function OpenEntry({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button type="button" className="bdg-link" onClick={onClick}><span>{children}</span><ChevronRight aria-hidden="true" size={15}/></button>
}

function InstallationDetails({artifact, data, inspect}: {
  artifact: Artifact; data: Overview; inspect: Props['onSelect']
}) {
  const receipt = artifact.installation!
  const [group, setGroup] = useState<'received' | 'excluded'>('received')
  const [search, setSearch] = useState('')
  const [shown, setShown] = useState(20)
  const [reference, setReference] = useState('')
  const compareLabel = useId()
  const peers = data.artifacts.filter(a => a.repoId === artifact.repoId && a.id !== artifact.id && a.installation)
    .sort((a,b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
  const defaultPeer = peers.find(a => a.createdAt < artifact.createdAt)
  const compare = peers.find(a => a.id === reference)
  const searching = search.trim().length > 0
  const diff = compare && !searching ? compareReceived(compare, artifact) : null
  const focused = compare && searching ? compareReleaseLookup(compare, artifact, search) : null
  const entries = searching ? findReleaseContents(receipt, search)
    : receipt[group].map(task => ({task, status: group}))
  const receiptStatus = (entry: (typeof entries)[number] | undefined) =>
    entry?.status === 'received' ? '已收录 · 修订 ' + entry.task.revision
      : entry?.status === 'excluded' ? '锁定时未收录' : '回执未记录'
  const live = new Map(data.matrices.filter(m => m.repoIds.includes(artifact.repoId)).map(m => [m.id,m]))
  const entry = (item: (typeof entries)[number]) => {
    const t = item.task
    const current = live.get(t.matrixId)
    const open = () => inspect({kind:'matrix',id:t.matrixId})
    const status = searching ? receiptStatus(item) : '修订 ' + t.revision
    return <li key={JSON.stringify([t.matrixId,t.revision])} title={[t.title, status, t.matrixId].join(' · ')}>
      {current?.revision === t.revision ? <OpenEntry onClick={open}>{t.title}</OpenEntry> : <strong>{t.title}</strong>}
      <div className="bdg-sub">
        <span>{status}</span> · <code>{t.matrixId}</code>
      </div>
      {current && current.revision !== t.revision &&
        <OpenEntry onClick={open}>查看当前修订 {current.revision}</OpenEntry>}
    </li>
  }
  return <>
    <section className="bdg-section"><h3 className="text-sm font-semibold">版本收录清单</h3>
      <TextField className="release-field" label="查找需求" size="sm" placeholder="标题或需求 ID"
        value={search} onChange={event => {setSearch(event.target.value); setShown(20)}}/>
      {!searching && receipt.excluded.length > 0 && <div className="release-controls" role="group" aria-label="浏览收录范围">
        <Button variant={group==='received' ? 'secondary' : 'ghost'} size="xs" aria-pressed={group==='received'}
          onClick={() => {setGroup('received'); setShown(20)}}>已收录</Button>
        <Button variant={group==='excluded' ? 'secondary' : 'ghost'} size="xs" aria-pressed={group==='excluded'}
          onClick={() => {setGroup('excluded'); setShown(20)}}>锁定时未收录</Button>
      </div>}
      <div className="release-results">{entries.length ? <ul className="bdg-list">
        {entries.slice(0, shown).map(entry)}
      </ul> : <p>{searching ? '该回执未记录匹配的需求' : '此清单暂无需求'}</p>}</div>
      {entries.length > shown && <button className="board-link" type="button" onClick={() => setShown(n => n+20)}>显示更多</button>}
    </section>
    {peers.length > 0 && <section className="bdg-section"><h3 className="text-sm font-semibold">版本比较</h3>
      <label htmlFor={compareLabel}>对照版本</label>
      <NativeSelect className="mt-1 w-full" id={compareLabel} size="sm" value={reference}
        onChange={event => setReference(event.target.value)}>
        <NativeSelectOption value="">选择同仓版本</NativeSelectOption>
        {peers.map(a => <NativeSelectOption key={a.id} value={a.id}>{a.label} · {a.source.slice(0,9)}{a === defaultPeer ? '（上一份回执）' : ''}</NativeSelectOption>)}
      </NativeSelect>
      {focused && <div className="release-results">
        {focused.length ? <ul className="bdg-list">{focused.map(result => {
          const before = receiptStatus(result.before)
          const after = receiptStatus(result.after)
          return <li key={result.id} title={[result.title, result.id, '对照版 ' + before, '本版 ' + after].join(' · ')}>
            <strong>{result.title}</strong>
            <span className="bdg-sub"><code>{result.id}</code> · 对照版 <span>{before}</span> · 本版 <span>{after}</span></span>
          </li>
        })}</ul> : <p>两份回执均未记录匹配的需求</p>}
      </div>}
      {diff && <div className="release-results">
        <p>本版清单新增 {diff.added.length} · 修订变化 {diff.revised.length} · 仅对照版列出 {diff.previousOnly.length}</p>
        <ul className="bdg-list">
          {[
            ...diff.added.map(t => ({ id: t.matrixId, label: '本版新增 · ' + t.title, revision: String(t.revision) })),
            ...diff.revised.map(({before,after}) => ({ id: after.matrixId, label: after.title, revision: before.revision + ' → ' + after.revision })),
            ...diff.previousOnly.map(t => ({ id: t.matrixId, label: '仅对照版列出 · ' + t.title, revision: String(t.revision) })),
          ].map(({id, label, revision}) => <li key={id} title={[label, id, '修订 ' + revision].join(' · ')}>
            <span>{label}</span><span className="bdg-sub"><code>{id}</code> · 修订 {revision}</span>
          </li>)}
        </ul>
      </div>}
    </section>}
  </>
}

function versionStatus(matrix: Matrix, repo: Repository) {
  const gap = repo.versionDiff
  if (!gap || !matrix.acceptedSources?.[repo.id]) return null
  const sameRevision = (item: {matrixId: string; revision: number}) =>
    item.matrixId === matrix.id && item.revision === matrix.revision
  if (gap.missing.some(sameRevision)) return '在用版未包含'
  if (gap.unknown?.some(sameRevision)) return '尚未确认在用版本是否完整包含这项改动'
  return '在用版已包含'
}

function MatrixContents({ matrix, data, inspect }: { matrix: Matrix; data: Overview; inspect: Props['onSelect'] }) {
  const active = data.queue.filter(q => q.matrixId === matrix.id)
  const reasons = [...new Set([matrix.reason !== matrix.lastFailure?.reason ? matrix.reason : null,
    ...active.map(q => q.reason)].filter((v): v is string => !!v))]
  const activity = matrix.activity
  const duration = activity && activityElapsed(activity)
  const executor = executorLabel(matrix)
  const repoName = (id: string) => data.repos.find(r => r.id === id)?.name ?? id
  return <>
    <section className="bdg-section"><dl className="bdg-facts">
      <Fact name="阶段">{matrixStageName(matrix, workPhase(matrix))}</Fact>
      {executor && <Fact name="执行者">{executor}</Fact>}
      {activity && <Fact name="最近观测" valueTitle={timeLabel(activity.observedAt)}><time dateTime={activity.observedAt}>{timeLabel(activity.observedAt)}</time></Fact>}
      {duration && <Fact name="本轮历时">{duration}</Fact>}
      {matrix.lastFailure && <Fact name="最近受阻记录" valueTitle={timeLabel(matrix.lastFailure.at) + ' · ' + matrix.lastFailure.reason}>
        <time dateTime={matrix.lastFailure.at}>{timeLabel(matrix.lastFailure.at)}</time> · {matrix.lastFailure.reason}
      </Fact>}
      {matrix.activity && activityLabel(matrix) && <Fact name="当前情况">{activityLabel(matrix)}</Fact>}
      <Fact name="交付目标">{targets[matrix.target] ?? matrix.target}</Fact>
      {active.map(q => <Fact key={q.id} name={active.length === 1 ? '队列' : repoName(q.repoId) + '队列'}>{queuePosition(q)}</Fact>)}
      {reasons.length > 0 && <Fact name="诊断记录">{reasons.join(' ／ ')}</Fact>}
      <Fact name="修订">{matrix.revision}</Fact>
      <Fact name="需求 ID" valueTitle={matrix.id}><code>{matrix.id}</code></Fact>
      <Fact name="更新时间" valueTitle={timeLabel(matrix.updatedAt)}><time dateTime={matrix.updatedAt}>{timeLabel(matrix.updatedAt)}</time></Fact>
    </dl></section>
    {!!matrix.inputUpdates?.length && <section className="bdg-section"><h3 className="text-sm font-semibold">上游有新版，待核对</h3>
      <ul className="bdg-list">{matrix.inputUpdates.map(input => <li key={input.producerId+input.outputKey} title={input.outputKey + ' · 修订 ' + input.revision}>
        <OpenEntry onClick={() => inspect({kind:'matrix',id:input.producerId})}>{input.outputKey} · 修订 {input.revision}</OpenEntry>
      </li>)}</ul></section>}
    {!!matrix.dependencies?.length && <section className="bdg-section"><h3 className="text-sm font-semibold">依赖成果</h3>
      <ul className="bdg-list">{matrix.dependencies.map(d => {
        const source = data.matrices.find(m => m.id === d.producerId)
        const producer = source?.title ?? d.producerId
        const status = (qualifications[d.qualification] ?? d.qualification) + ' · 修订 ' + d.revision
        return <li key={JSON.stringify([d.producerId,d.revision,d.outputKey,d.qualification])} title={[d.outputKey, producer, status].join(' · ')}>
          <strong>{d.outputKey}</strong>
          {source ? <OpenEntry onClick={() => inspect({kind:'matrix',id:source.id})}>{producer}</OpenEntry> : <span>{producer}</span>}
          <span className="bdg-sub">{status}</span>
        </li>
      })}</ul></section>}
    {matrix.repoIds.length > 0 && <section className="bdg-section"><h3 className="text-sm font-semibold">仓库来源</h3>
      <dl className="bdg-facts">{matrix.repoIds.map(id => {
        const source = matrix.acceptedSources?.[id]
        const repo = data.repos.find(r => r.id === id)
        const status = repo && versionStatus(matrix, repo)
        return <Fact key={id} name={repoName(id)} valueTitle={[source || '尚未接收', status].filter(Boolean).join(' · ')}>{source ? <code>{source}</code> : '尚未接收'}{status && <span className="bdg-assessment"> · {status}</span>}</Fact>
      })}</dl></section>}
    {matrix.delivery?.summary && matrix.delivery.summary !== matrix.title && matrix.delivery.summary !== matrix.goal &&
      <section className="bdg-section"><h3 className="text-sm font-semibold">交付记录</h3><p>{matrix.delivery.summary}</p></section>}
  </>
}

export function BoardDialog({ selection, data, onSelect, onClose }: Props) {
  const headingElement = useRef<HTMLHeadingElement>(null)
  const [trail, setTrail] = useState<BoardInspection[]>([])
  useEffect(() => { if (!selection) setTrail([]) }, [selection])
  useLayoutEffect(() => {
    if (selection) headingElement.current?.focus({preventScroll:true})
  }, [selection])

  function inspect(next: BoardInspection) {
    if (selection) setTrail(old => [...old, selection])
    onSelect(next)
  }
  function back() {
    if (!trail.length) return
    onSelect(trail[trail.length-1])
    setTrail(old => old.slice(0,-1))
  }

  let title = '记录暂不可用'
  let description: string | undefined
  let content: ReactNode = null
  const backButton = trail.length > 0 && <button className="bdg-back" type="button" onClick={back}>
    <ArrowLeft size={14} aria-hidden="true"/>返回上一项
  </button>
  const matrix = selection?.kind === 'matrix' ? data.matrices.find(m => m.id === selection.id) : undefined
  if (matrix) {
    title = '需求详情'
    description = matrix.goal?.trim() || matrix.title
    content = <MatrixContents matrix={matrix} data={data} inspect={inspect}/>
  } else if (selection?.kind === 'source') {
    const repo = data.repos.find(r => r.id === selection.repoId)
    if (repo) {
      title = repo.name
      const comparison = data.artifacts.find(a => a.id === repo.versionDiff?.artifactId)
      const received = data.matrices.filter(m => m.acceptedSources?.[repo.id])
      description = '仓库来源'
      content = <><section className="bdg-section"><dl className="bdg-facts">
        <Fact name="可信基线" valueTitle={repo.trustedHead ?? undefined}>{repo.trustedHead ? <code>{repo.trustedHead}</code> : repo.baselineStatus === 'awaiting_identification' ? '待辨认' : '尚未建立'}</Fact>
        {repo.trustedHead && <Fact name="提交时间" valueTitle={repo.trustedHeadCommittedAt ? timeLabel(repo.trustedHeadCommittedAt) : '时间待核实'}>{repo.trustedHeadCommittedAt
          ? <time dateTime={repo.trustedHeadCommittedAt}>{timeLabel(repo.trustedHeadCommittedAt)}</time>
          : '时间待核实'}</Fact>}
        {repo.observedHead !== repo.trustedHead && <Fact name="待核验来源" valueTitle={repo.observedHead ?? undefined}><code>{repo.observedHead || '当前未观察到来源'}</code></Fact>}
        {repo.versionDiff && <Fact name="比较版本" valueTitle={comparison?.label ?? repo.versionDiff.artifactId}>{comparison ? <OpenEntry onClick={() => inspect({kind:'artifact',id:comparison.id})}>{comparison.label}</OpenEntry> : repo.versionDiff.artifactId}</Fact>}
        <Fact name="仓库 ID" valueTitle={repo.id}><code>{repo.id}</code></Fact>
      </dl></section>
      <section className="bdg-section"><h3 className="text-sm font-semibold">仓库已接收的需求（{received.length}）</h3>
        {received.length ? <ul className="bdg-list">{received.map(m =>
          <li key={m.id} title={m.title}><OpenEntry onClick={() => inspect({kind:'matrix',id:m.id})}>{m.title}</OpenEntry></li>)}</ul> : <p>暂无已接收的需求</p>}
      </section></>
    }
  } else if (selection?.kind === 'artifact') {
    const a = data.artifacts.find(a => a.id === selection.id)
    if (a) {
      title = a.label
      const repo = data.repos.find(r => r.id === a.repoId)
      description = '归档版本'
      content = <>
        {a.installation ? <InstallationDetails key={a.id} artifact={a} data={data} inspect={inspect}/>
          : <section className="bdg-section">暂无可核验的本机清单</section>}
        <section className="bdg-section"><DashboardDisclosure label={a.installation ? '版本来源与安装回执' : '版本来源'}>
          <dl className="bdg-facts">
            <Fact name="仓库">{repo?.name ?? a.repoId}</Fact>
            <Fact name="归档时间">{timeLabel(a.createdAt)}</Fact>
            <Fact name="冻结来源" valueTitle={a.source}><code>{a.source}</code></Fact>
            {a.inUse && <Fact name="使用状态"><span className="bdg-verified">{data.offline?'上次观测为在用':'当前在用'}</span></Fact>}
            {a.installation && <>
              <Fact name="安装核验" valueTitle={timeLabel(a.installation.observedAt)}><time dateTime={a.installation.observedAt}>{timeLabel(a.installation.observedAt)}</time></Fact>
              <Fact name="安装包摘要" valueTitle={a.installation.dmgSha256}><code>{a.installation.dmgSha256}</code></Fact>
              <Fact name="安装清单摘要" valueTitle={a.installation.manifestSha256}><code>{a.installation.manifestSha256}</code></Fact>
            </>}
          </dl>
        </DashboardDisclosure></section>
      </>
    }
  } else if (selection?.kind === 'unconfirmed') {
    const repo = data.repos.find(r => r.id === selection.repoId)
    const diff = repo?.versionDiff
    if (diff) {
      const items = diff.unknown ?? []
      const version = data.artifacts.find(a => a.id === diff.artifactId)
      title = '待确认的需求（' + items.length + '）'
      description = '版本核对 · 仓库已接收这些改动，现有记录还无法确认在用版本是否完整包含它们。'
      content = <>
        <section className="bdg-section">
        <dl className="bdg-facts"><Fact name="在用版本" valueTitle={version?.label ?? diff.artifactId}>{version
          ? <OpenEntry onClick={() => inspect({kind:'artifact',id:version.id})}>{version.label}</OpenEntry>
          : diff.artifactId}</Fact></dl></section>
        <section className="bdg-section"><h3 className="text-sm font-semibold">需求清单</h3>
          {items.length ? <ul className="bdg-list">{items.map(item => {
            const current = data.matrices.find(m => m.id === item.matrixId && m.revision === item.revision)
            return <li key={item.matrixId + '@' + item.revision} title={[item.title, '修订 ' + item.revision, item.matrixId].join(' · ')}>
              {current ? <OpenEntry onClick={() => inspect({kind:'matrix',id:current.id})}>{item.title}</OpenEntry> : <span>{item.title}</span>}
              <div className="bdg-sub">修订 {item.revision} · <code>{item.matrixId}</code></div>
            </li>
          })}</ul> : <p>目前没有待确认的需求</p>}
        </section>
      </>
    }
  } else if (selection?.kind === 'group') {
    title = selection.title
    const members = selection.ids.map(id => data.matrices.find(m => m.id === id)).filter((m):m is Matrix => !!m)
    description = '需求分组'
    content = <section className="bdg-section"><ul className="bdg-list">{members.map(m => {
      const states = data.repos.flatMap(r => {
        const status = versionStatus(m,r)
        return status ? [m.repoIds.length > 1 ? r.name + ' · ' + status : status] : []
      })
      const status = [matrixStageName(m), ...states].join(' · ')
      return <li key={m.id} title={[m.id, status].join(' · ')}><OpenEntry onClick={() => inspect({kind:'matrix',id:m.id})}><code>{m.id}</code></OpenEntry>
        <span className="bdg-sub">{status}</span></li>
    })}</ul></section>
  }
  return <Dialog.Root open={!!selection} onOpenChange={open => { if (!open) onClose() }}>
    <Dialog.Portal>
      <Dialog.Backdrop className="bdg-backdrop"/>
      <Dialog.Popup className="bdg-dialog" initialFocus={headingElement}>
        <header className="bdg-head">
          {backButton}
          <div className="bdg-title-row">
            <Dialog.Title ref={headingElement} tabIndex={-1} title={title}
              aria-label={matrix ? '需求详情 · ' + matrix.title : undefined}>{title}</Dialog.Title>
            <Dialog.Close aria-label="关闭详情" render={<Button variant="ghost" size="icon-sm"/>}>
              <X aria-hidden="true"/>
            </Dialog.Close>
          </div>
        </header>
        <div className="bdg-body" key={JSON.stringify(selection)}>
          {description && <Dialog.Description className="bdg-description">{description}</Dialog.Description>}
          {content}
        </div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>
}
