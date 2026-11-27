import { Workspace } from './Workspace'
import { ProjectActions } from './ProjectActions'
import { RepositoryTree } from './RepositoryTree'
import { GlobalWorkbench } from './GlobalWorkbench'
import { BoardRow } from './components/DashboardRow'
import { PhaseHeader, PhaseTrack } from './components/DashboardPhaseTrack'
import { Pagination } from './components/affectui/pagination-clean'
import { Button } from './components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './components/ui/tabs'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Archive, ArrowRight, ChevronDown, ChevronRight, CircleCheck, CircleDashed,
  CirclePause, FolderGit2, GitCommitHorizontal, GitFork, GitMerge,
  Layers, ListTree, RefreshCw, Tag, Unplug,
} from 'lucide-react'
import { useCatalog } from './use-catalog'
import { useOverview } from './use-overview'
import { matrixNames, mixedVersionGroups, queuePosition, type MatrixNames } from './matrix-names'
import { activityElapsed, activityLabel, developmentProgress, baselineSummary, executorLabel, isInRepository, matrixStageName, stageName, timeLabel, workflowIssue, workspaceSections } from './overview'
import type { Artifact, Matrix, Overview, Repository, RequestRecord } from './overview'
import { BoardDialog, type BoardInspection } from './BoardDialog'
import { releaseCounts } from './release-contents'
import { Spinner } from './vendor/shadcn/spinner'
import './board.css'
import './components/affectui/pagination-clean-preview.css'
import { RepositoryLineage } from './RepositoryLineage'

type Open = (selection: BoardInspection) => void
type MatrixChoice = { label: string; members: Matrix[] }

function Panel({ title, icon, children, action, heading = title }: {
  title: string; icon: ReactNode; children: ReactNode; action?: ReactNode; heading?: ReactNode
}) {
  return <section aria-label={title} className="board-panel">
    <header className="board-panel-heading">{icon}<h2>{heading}</h2>{action}</header>
    <div className="board-panel-body">{children}</div>
  </section>
}

function entryFor(m: Matrix, names: MatrixNames): MatrixChoice {
  return names.get(m.id) ?? { label: m.title, members: [m] }
}
function openChoice(choice: MatrixChoice, open: Open) {
  open(choice.members.length > 1
    ? { kind: 'group', ids: choice.members.map(m => m.id), title: choice.label }
    : { kind: 'matrix', id: choice.members[0].id })
}

function WorkRows({ records, repoId, offline, requests, names, open }: {
  records: Matrix[]; repoId?: string; offline?: boolean; requests: RequestRecord[]; names: MatrixNames; open: Open
}) {
  if (!records.length) return <p className="board-quiet">暂无进行中需求</p>
  return <div className="board-rail" role="region" aria-label="开发区需求列表">
    <PhaseHeader/>
    {records.map(m => {
      const choice = entryFor(m, names)
      const entry = choice.members.length === 1 ? choice : {
        label: m.title + ' · 第 ' + (choice.members.indexOf(m) + 1) + ' 项', members: [m],
      }
      const own = requests.filter(q => q.matrixId === m.id)
      const elapsed = m.activity?.state === 'working' ? activityElapsed(m.activity) : null
      const activity = activityLabel(m)
      const issue = workflowIssue(m)
      const executor = executorLabel(m)
      const progress = developmentProgress(m, repoId, own[0], offline)
      const queueFacts = own.filter(q => q.state !== 'claimed' || progress.tone !== 'active').map(queuePosition)
      let status = activity
      if (m.activity?.state === 'awaiting_user') status = '等你确认'
      else if (progress.tone === 'active') status = progress.label
      else if (m.activity?.state === 'working' && (queueFacts.length || issue)) status = null
      else if (m.activity?.state === 'working' && progress.tone === 'waiting') status = progress.label
      const caption = [...new Set([executor === 'Claude Code' ? 'Claude code' : executor, status,
        ...queueFacts, issue].filter(Boolean))].join(' · ')
      const facts = [...new Set([executor, progress.label, activity, ...queueFacts, issue, elapsed])]
        .filter((fact): fact is string => Boolean(fact) && !entry.label.split(' · ').includes(fact!))
      return <BoardRow key={m.id + ':' + m.revision} className="board-rail-row" title={[entry.label, caption].filter(Boolean).join(' · ')} onClick={() => openChoice(entry, open)}
        aria-label={[entry.label,...facts].join('，')}>
        <span className="board-work-name"><span className="board-text" title={entry.label}>{entry.label}</span>{caption && <small>{caption}</small>}</span>
        <PhaseTrack markers={[progress]}/>
      </BoardRow>
    })}
  </div>
}

function Latest({ repo, records, missing, allMissing, matrices, artifacts, names, open }: {
  repo?: Repository; records: Matrix[]; missing: NonNullable<Repository['versionDiff']>['missing'];
  allMissing: NonNullable<Repository['versionDiff']>['missing']; matrices: Matrix[]; artifacts: Artifact[];
  names: MatrixNames; open: Open
}) {
  const baseline = baselineSummary(repo, Boolean(records.length || missing.length))
  const missingKeys = new Set(allMissing.map(x => JSON.stringify([x.matrixId,x.revision])))
  const uncertain = repo?.versionDiff?.unknown?.length ?? 0
  const groups = (rows: Matrix[]) => rows.map(m => {
    const entry = entryFor(m,names)
    const left = entry.members.filter(x => missingKeys.has(JSON.stringify([x.id,x.revision]))).length
    return <BoardRow className="board-flat-row" key={m.id} onClick={()=>openChoice(entry,open)}>
      <CircleCheck className="board-good" size={15} aria-hidden="true"/>
      <span className="board-row-label"><span className="board-text" title={entry.label}>{entry.label}</span>{activityLabel(m) && <small>{activityLabel(m)}</small>}{left>0 && <small>{left} 项在用版未包含</small>}</span>
      <ChevronRight size={14} className="board-edge" aria-hidden="true"/>
    </BoardRow>
  })
  return <Panel title="最新产物" icon={<Layers size={18} aria-hidden="true"/>}
    action={repo?.versionDiff && !uncertain && !allMissing.length &&
      <span className="board-outcome">全部改动已收录</span>}>
    {repo && <BoardRow className="board-baseline" onClick={()=>open({kind:'source',repoId:repo.id})}
      aria-label={'查看仓库来源'+(repo.trustedHead?'，可信基线 '+repo.trustedHead:'')}>
      <GitCommitHorizontal size={16} aria-hidden="true"/>
      <span className="board-source-label" title={[repo.trustedHead, repo.trustedHeadCommittedAt && timeLabel(repo.trustedHeadCommittedAt)].filter(Boolean).join(' · ')}>{repo.trustedHead ? <code>{repo.trustedHead.slice(0,9)}</code> : '查看来源'}
        {repo.trustedHead && repo.trustedHeadCommittedAt && <time dateTime={repo.trustedHeadCommittedAt}>{timeLabel(repo.trustedHeadCommittedAt)}</time>}
      </span>
      <ChevronRight size={13} aria-hidden="true"/>
    </BoardRow>}
    {baseline && <p className="board-quiet">{baseline}</p>}
    {missing.length > 0 && <div className="board-list-group" aria-label="在用版未包含">
      {missing.map(g=>{
        const m=matrices.find(x=>x.id===g.matrixId&&x.revision===g.revision)
        if (!m) return <div className="board-flat-row" key={g.matrixId+':'+g.revision}><CircleDashed size={15} aria-hidden="true"/><span className="board-row-label"><span className="board-text" title={g.title}>{g.title}</span><small>修订 {g.revision} · 在用版未包含</small></span></div>
        const entry=entryFor(m,names)
        return <BoardRow className="board-flat-row" key={m.id} onClick={()=>openChoice(entry,open)}>
          <GitMerge className="board-good" size={15} aria-hidden="true"/><span className="board-row-label"><span className="board-text" title={entry.label}>{entry.label}</span><small>在用版未包含</small></span>
          <ChevronRight size={14} className="board-edge" aria-hidden="true"/>
        </BoardRow>
      })}
    </div>}
    {matrices.filter(m => repo?.pendingReceipts?.includes(m.id)).map(m =>
      <BoardRow key={m.id} className="board-flat-row" onClick={()=>open({kind:'matrix',id:m.id})}>
        <GitMerge size={15}/><span className="board-row-label"><span className="board-text" title={m.title}>{m.title}</span><small>来源已进入 Repo · 接收待完成</small></span>
      </BoardRow>)}
    {records.length > 0 && <div className="board-list-group" aria-label="已接收">{groups(records)}</div>}
    {repo && uncertain > 0 && <button type="button" className="board-link" aria-haspopup="dialog"
      onClick={() => open({kind:'unconfirmed',repoId:repo.id})}>
      在用版本有 {uncertain} 项需求待确认<ChevronRight size={14} aria-hidden="true"/>
    </button>}
    {repo && !repo.versionDiff && artifacts.some(a=>a.inUse) && <p className="board-quiet">尚无在用版本的改动对比记录</p>}
  </Panel>
}

function Versions({ artifacts,records,names,open,requests,offline }: { artifacts:Artifact[];records:Matrix[];names:MatrixNames;open:Open;requests:RequestRecord[];offline?:boolean }) {
  const [workflow,setWorkflow]=useState(false)
  const sorted=[...artifacts].sort((a,b)=>b.createdAt.localeCompare(a.createdAt))
  const toggleInHeading = !records.length && sorted.length > 0
  return <Panel title="发布和归档" icon={<Archive size={18} aria-hidden="true"/>}
    heading={toggleInHeading ? <button className="board-heading-toggle" aria-expanded={workflow}
      onClick={() => setWorkflow(!workflow)} title="发布工序">发布和归档</button> : '发布和归档'}>
    {records.length>0 && <div className="board-list-group board-publishing-list"><h3>发布中</h3>{records.map(m=>{
      const entry=entryFor(m,names)
      const stage=matrixStageName(m)
      const status=[...new Set([stage,activityLabel(m),...requests.filter(q=>q.matrixId===m.id).map(queuePosition)].filter(Boolean))].join(' · ')
      return <BoardRow className="board-flat-row board-publishing-row" key={m.id}
        aria-label={[entry.label,status].join('，')} onClick={()=>openChoice(entry,open)}>
        <GitFork size={14} aria-hidden="true"/>
        <span className="board-row-label">
          <span className="board-text" title={entry.label}>{entry.label}</span>
          <small title={status}>{stage}</small>
        </span>
        <ChevronRight className="board-edge" size={14} aria-hidden="true"/>
      </BoardRow>
    })}</div>}
    {sorted.length ? <div className="board-version-list" aria-label="归档记录">{sorted.map(a => {
      const coverage = releaseCounts(a)
      const date = a.inUse ? timeLabel(a.createdAt) : null
      const status = a.inUse ? (offline ? '上次在用' : '在用') : null
      const summary = [a.label, status, date, coverage].filter(Boolean).join(' · ')
      return <BoardRow key={a.id} className="board-version" aria-label={'查看归档 '+summary} title={summary} onClick={()=>open({kind:'artifact',id:a.id})}>
        <Tag size={14} aria-hidden="true"/>
        <span className="board-row-label">
          <span className="board-version-summary">
            <span className="board-version-label">{a.label}</span>
            {date && <small> · <time dateTime={a.createdAt}>{date}</time></small>}
            {coverage && <small> · {coverage}</small>}
          </span>
          {status && <span className="board-using"><i/>{status}</span>}
        </span>
        <ChevronRight size={14} className="board-edge" aria-hidden="true"/>
      </BoardRow>})}</div> : <p className="board-quiet">暂无版本记录</p>}
    {sorted.length>0 && !sorted.some(a=>a.inUse) && <p className="board-quiet">在用版本待核实</p>}
    {!records.length && <div className="board-release-flow">
      {(!toggleInHeading || workflow) && <button className="board-link" aria-expanded={workflow} onClick={()=>setWorkflow(!workflow)}>发布工序<ChevronDown size={13} className={workflow?'is-up':''}/></button>}
      {workflow && <p>固定来源 <ArrowRight size={12}/> 发布验证 <ArrowRight size={12}/> 归档</p>}
    </div>}
  </Panel>
}

const historyDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
const historyClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

function BoardHistory({ records, names, open }: { records: Matrix[]; names: MatrixNames; open: Open }) {
  const [selectedPage, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(25)
  const rows = useRef<HTMLUListElement>(null)
  const page = Math.min(selectedPage, Math.max(1, Math.ceil(records.length / pageSize)))
  const start = (page - 1) * pageSize

  useLayoutEffect(() => {
    if (rows.current) rows.current.scrollTop = 0
  }, [page, pageSize])

  if (!records.length) return null
  return <div className="board-history pgn-demo">
    <section className="pgn-democ" aria-label="历史需求">
      <header className="pgn-democ__head">
        <span className="pgn-democ__title" role="heading" aria-level={2}>历史需求</span>
        <span className="pgn-democ__count">{records.length.toLocaleString('en-US')}</span>
      </header>
      <ul ref={rows} className="pgn-democ__rows" key={page + '-' + pageSize}>
        {records.slice(start, start + pageSize).map(record => {
          const entry = entryFor(record, names)
          const status = stageName(record.stage)
          const updated = timeLabel(record.updatedAt)
          const time = new Date(record.updatedAt)
          const validTime = Number.isFinite(time.getTime())
          const inspect = () => openChoice(entry, open)
          return <li key={record.id} className="pgn-democ__row" onClick={inspect}>
            <span className="pgn-democ__id" title={updated}>{validTime ? historyDate.format(time) : '—'}</span>
            <span className="pgn-democ__name" role="button" tabIndex={0} aria-haspopup="dialog"
              title={entry.label} aria-label={[entry.label, status, updated].join('，')}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  if (!event.repeat) inspect()
                }
              }}>{entry.label}</span>
            <span className="pgn-democ__agent">{status}</span>
            <span className="pgn-democ__time" title={updated}>{validTime ? historyClock.format(time) : '—'}</span>
          </li>
        })}
      </ul>
      <footer className="pgn-democ__foot">
        <Pagination page={page} onPageChange={setPage} total={records.length} pageSize={pageSize}
          pageSizes={[25, 50, 100]} onPageSizeChange={setPageSize} aria-label="历史需求分页"/>
      </footer>
    </section>
  </div>
}

function Workbench({data,repo,independent,open}:{data:Overview;repo?:Repository;independent:boolean;open:Open}){
  const matrices=data.matrices.filter(m=>independent?m.repoIds.length===0:!!repo&&isInRepository(m,repo.id))
  const requests=data.queue.filter(q=>q.repoId===repo?.id&&['queued','claimed','blocked'].includes(q.state))
  const artifacts=data.artifacts.filter(a=>a.repoId===repo?.id)
  const sections=workspaceSections(repo,matrices)
  const gapMatrices=sections.missing.flatMap(g=>matrices.filter(m=>m.id===g.matrixId&&m.revision===g.revision))
  const names=matrixNames([...sections.development,...sections.releases,...sections.pendingReceipts,...sections.latest,...gapMatrices,...sections.history],data.repos,repo?.id,requests)
  const mixed=mixedVersionGroups(names,sections.missing)
  const show=(m:Matrix)=>names.get(m.id)?.members[0].id===m.id&&!mixed.has(m.id)
  const latest=[...sections.latest.filter(show),...matrices.filter(m=>mixed.has(m.id))]
  const gaps=sections.missing.filter(g=>!gapMatrices.some(m=>m.id===g.matrixId&&m.revision===g.revision&&!show(m)))
  const refreshKey=JSON.stringify([repo?.trustedHead, repo?.pendingReceipts,
    matrices.map(m=>[m.id,m.revision,m.updatedAt,m.submissionProgress?.[repo?.id??'']]),
    requests.map(q=>[q.id,q.state])])
  const panels = <div className="board-panels">
    <Panel title="开发区" icon={<ListTree size={17} aria-hidden="true"/>}>
      <WorkRows offline={data.offline} repoId={repo?.id} records={sections.development.filter(m=>!mixed.has(m.id))} requests={requests} names={names} open={open}/>
    </Panel>
    <Latest repo={repo} records={latest} missing={gaps} allMissing={sections.missing} matrices={matrices} artifacts={artifacts} names={names} open={open}/>
    <Versions offline={data.offline} artifacts={artifacts} records={sections.releases.filter(show)} names={names} requests={requests} open={open}/>
    <BoardHistory records={sections.history.filter(show)} names={names} open={open}/>
  </div>
  return repo ? <Tabs defaultValue="workbench" className="board-tabs flex-col">
    <TabsList variant="line" aria-label="仓库视图">
      <TabsTrigger value="workbench">工作台</TabsTrigger>
      <TabsTrigger value="lineage">流转图</TabsTrigger>
    </TabsList>
    <TabsContent value="workbench">{panels}</TabsContent>
    <TabsContent value="lineage">
      <RepositoryLineage key={repo.id} repo={repo} matrices={matrices} refreshKey={refreshKey}
        offline={!!data.offline} openMatrix={id=>open({kind:'matrix',id})}/>
    </TabsContent>
  </Tabs> : panels
}

export function Dashboard() {
  const catalog = useCatalog()
  const {data: overview,failed,checkedAt,retrying,refresh}=useOverview()
  const data = (failed || overview?.offline) && overview ? {...overview, offline: true, matrices: overview.matrices.map(m =>
    m.activity?.state === 'working' ? {...m, activity: {...m.activity, state: 'unknown' as const, cause: 'offline' as const}} : m)} : overview
  const [requested,setRequested]=useState<string|null>(null)
  const [selection,setSelection]=useState<BoardInspection|null>(null)
  const unbound=data?.matrices.some(m=>!m.repoIds.length)??false
  const independent=unbound&&requested==='standalone'
  const repo=independent?undefined:data?.repos.find(r=>r.id===requested)
  const all=!repo&&!independent
  const title=independent?'独立需求':repo?.name||'全部仓库'
  const selectRepo=(id:string)=>{setRequested(id);setSelection(null)}
  return <Workspace sidebar={<>
    <div className="catalog-heading"><h2>仓库</h2>{data&&<ProjectActions catalog={catalog} repos={data.repos} refresh={refresh} select={selectRepo}/>}</div>
    {data&&<Button variant="ghost" className="global-nav" aria-current={all ? 'page' : undefined}
      onClick={()=>{setRequested(null);setSelection(null)}}><Layers size={16} aria-hidden="true"/>全部仓库</Button>}
    {data&&<RepositoryTree projects={data.projects??[]} repos={data.repos} independent={unbound} current={independent?'standalone':repo?.id} select={selectRepo}
      rename={catalog.access ? async (repoId,name) => {
        await catalog.post('rename-repo',{repoId,name})
        refresh()
      } : undefined}/>}
  </>}>
    <div className="board-page">
    <header className="board-titlebar"><h1 className="board-text" title={title}>{title}</h1></header>
    <div className="board-notices">
      {(failed||data?.offline)&&<div className="board-connection" role="status"><Unplug size={16}/>
        <span>{failed?'连接中断':'共享仓库离线'}{checkedAt?' · 上次在线 '+timeLabel(checkedAt):''}</span>
        <button type="button" onClick={refresh} disabled={retrying} aria-busy={retrying}>
          {retrying ? <Spinner aria-hidden="true" className="size-[13px]"/> : <RefreshCw size={13} aria-hidden="true"/>}重试
        </button>
      </div>}
      {data?.registrationIssues?.filter(issue => all || !issue.repoIds.length || (repo && issue.repoIds.includes(repo.id))).map(issue =>
        <div className="board-connection" key={issue.id} role="status"><CirclePause size={16} aria-hidden="true"/>
          <span>{issue.title} · {issue.kind === 'baseline' ? '等确认仓库基线' : issue.kind === 'repository'
            ? '未找到仓库' : '需求登记未完成'}，请回原会话处理</span>
        </div>)}
    </div>
    {!data&&!failed&&<p role="status" className="board-quiet loading-status"><Spinner aria-hidden="true"/>正在读取仓库…</p>}
    {data && (repo||independent?<Workbench key={repo?.id??'standalone'} data={data} repo={repo} independent={independent} open={setSelection}/>
      :data.repos.length||unbound?<GlobalWorkbench data={data} selectRepo={selectRepo}
        openMatrix={id=>setSelection({kind:'matrix',id})}/>
      :!failed&&!data.offline&&<section className="board-empty"><div className="board-empty-mark"><FolderGit2 size={32} strokeWidth={1.45}/></div>
        <h2>暂无仓库</h2><p>在已连接的 Agent 中开始新需求，仓库将在这里出现。</p></section>)}
    {data&&<BoardDialog selection={selection} data={data} onSelect={setSelection} onClose={()=>setSelection(null)}/>}
  </div></Workspace>
}
