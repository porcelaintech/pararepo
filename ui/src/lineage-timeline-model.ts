import type { Active, Batch, Origin, Task } from './repository-lineage-graph'

export const engineeringRows = [
  {key:'origin', label:'登记需求与起点'},
  {key:'candidate', label:'固定送验提交'},
  {key:'verification', label:'验证送验提交'},
  {key:'queue', label:'等待接收'},
  {key:'merge', label:'集成改动'},
  {key:'integration', label:'验证集成结果'},
  {key:'publication', label:'准备写入主线'},
  {key:'receipt', label:'登记接收回执'},
  {key:'accepted', label:'已接收'},
] as const

type DisplayStage = typeof engineeringRows[number]['key']
type Stage = DisplayStage | 'baseline' | 'conflict'
export interface EngineeringNode {
  id: string
  matrixId: string
  revision: number
  requestId?: string
  stage: Stage
  action: string
  eventKind?: string
  at: string
  until?: string
  ongoing?: boolean
  sequence?: number
  previousId?: string
  candidateOid?: string
  baseOid?: string
  previousOid?: string
  resolutionOid?: string
  acceptedOid?: string
  evidenceId?: string
}

export interface LineageTimelinePage {
  batches: readonly Batch[]
  active: readonly Active[]
  observedAt: string
  timeline?: readonly EngineeringNode[]
}

export interface TimelineTask {
  key: string
  matrixId: string
  revision: number
  title: string
  name: string
  module: string | null
  colorIndex: number
  preferredColor?: number
  compactName?: string
  kind: 'task' | 'repository'
}

export interface TimelinePiece {
  start: number
  end: number
  /** Fractions of the row, independent of the viewport and zoom. */
  top: number
  height: number
}

export interface TimelineNode {
  key: string
  taskKey: string
  row: number
  rawStage: Stage
  eventKind?: string
  sequence?: number
  chronologyFrom?: string
  round: number
  restart: boolean
  restartFrom?: {nodeKey:string; round:number}
  firstRecorded?: boolean
  lastRecorded?: boolean
  transition?: {fromKey:string; skippedStages:string[]}
  label: string
  start: number
  end: number
  open: boolean
  pieces: TimelinePiece[]
  pointY: number
  previousKey?: string
  batchSeq?: number
  sourceReceipt?: {batchSeq:number; label:string; nodeKeys:string[]; relation:'origin' | 'baseline'}
  facts: {label:string; value:string}[]
}

export interface TimelineModel {
  tasks: TimelineTask[]
  rows: readonly {key:string; label:string}[]
  nodes: TimelineNode[]
  start: number
  end: number
}

const rowByStage = new Map<string, number>(engineeringRows.map((r,i) => [r.key,i]))
const taskKey = (id: string, revision: number) => JSON.stringify([id,revision])

// Hashes supply the preferred slot; collisions are resolved among the visible tasks.
function colorFor(id: string) {
  let hash = 2166136261
  for (let i=0; i<id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i),16777619)
  return hash >>> 0
}

// The chart's eight material colors repeat only after all available slots are used.
const paletteSize = 8

function assignTaskColors(tasks: TimelineTask[], colors: Map<string, number>) {
  const identity = (task: TimelineTask) => task.kind==='repository' ? task.key : JSON.stringify(['matrix',task.matrixId])
  const ids = new Set(tasks.map(identity))
  const counts = Array<number>(paletteSize).fill(0)
  const preferred = new Map<string, number>()
  for (const task of tasks) {
    const slot=task.preferredColor
    if (slot!==undefined && Number.isInteger(slot) && slot>=0 && slot<paletteSize) preferred.set(identity(task),slot)
  }
  const reserved=new Set(preferred.values())
  const allocatable=counts.map((_,i)=>i).filter(i=>!reserved.has(i)||reserved.size===paletteSize)
  for (const [id,slot] of preferred) colors.set(id,slot)
  // Reserve returning tasks' colors first, including older revisions of the same task.
  for (const id of ids) {
    const slot=colors.get(id)
    if (slot===undefined) continue
    if (!preferred.has(id) && reserved.has(slot) && reserved.size<paletteSize) colors.delete(id)
    else counts[slot]++
  }
  let previous=-1
  for (const id of ids) {
    let slot=colors.get(id)
    if (slot===undefined) {
      const start=colorFor(id)%paletteSize, min=Math.min(...allocatable.map(i=>counts[i]))
      slot=start
      for (let offset=0;offset<paletteSize;offset++) {
        const candidate=(start+offset)%paletteSize
        if (counts[candidate]!==min || !allocatable.includes(candidate)) continue
        slot=candidate
        if (slot!==previous) break
      }
      counts[slot]++
      colors.set(id,slot)
    }
    previous=slot
  }
  for (const task of tasks) task.colorIndex=colors.get(identity(task))!
}

function taskIdentity(task: Task) {
  const title = task.title.trim() || '未命名需求'
  // Honor an explicit user-readable module prefix, e.g. “工作台 · 历史分页”.
  const prefix = title.match(/^【([^】]{1,32})】\s*(.+)$/u)
    ?? title.match(/^([^·|｜：:]{1,32}?)(?:\s+·\s+|\s*[｜|]\s*|：\s*|:\s+)(.+)$/u)
  return {
    key:taskKey(task.matrixId,task.revision), matrixId:task.matrixId, revision:task.revision,
    title, name:task.displayName?.trim() || prefix?.[2].trim() || title,
    module:task.module?.trim() || prefix?.[1].trim() || null,
    colorIndex:0, preferredColor:task.colorIndex, compactName:task.compactName, kind:'task' as const,
  }
}

function addFact(node: TimelineNode, label: string, value?: string) {
  if (value && !node.facts.some(f => f.label===label && f.value===value)) node.facts.push({label,value})
}

function originFact(node: TimelineNode, origin: Origin) {
  addFact(node, '任务起点', origin.kind==='commit' ? origin.oid : origin.kind==='empty' ? '空仓起步' : '起点待核实')
}

function emptyNode(key: string, task: TimelineTask, rawStage: Stage, label: string, at: number): TimelineNode {
  const row=rowByStage.get(rawStage==='baseline'?'queue':rawStage==='conflict'?'merge':rawStage)!
  return {key,taskKey:task.key,row,rawStage,round:1,restart:false,label,start:at,end:at,open:false,pieces:[],pointY:.5,facts:[]}
}

function recordedOrder(a: TimelineNode,b: TimelineNode,raw: ReadonlyMap<string,EngineeringNode>) {
  return a.start-b.start || Number(a.rawStage==='accepted')-Number(b.rawStage==='accepted')
    || (raw.get(a.key)?.sequence??0)-(raw.get(b.key)?.sequence??0)
    || Number(a.rawStage==='queue')-Number(b.rawStage==='queue') || a.end-b.end || a.row-b.row || a.key.localeCompare(b.key)
}

// An engineering event retains its evidence and timestamp even when it is an
// inline checkpoint in an existing phase (for example, a reception-base update).
function placeAttempts(paths: Map<string,TimelineNode[]>, raw: Map<string,EngineeringNode>) {
  const queue=rowByStage.get('queue')!, merge=rowByStage.get('merge')!
  const roundsByTask=new Map<string,TimelineNode[][]>()
  for (const path of paths.values()) {
    path.sort((a,b)=>recordedOrder(a,b,raw))
    const rounds=roundsByTask.get(path[0].taskKey) ?? []
    roundsByTask.set(path[0].taskKey,rounds)
    let run:TimelineNode[]=[]
    let previous:TimelineNode | undefined
    let conflictSeen=false
    for(const node of path){
      const prior=previous?.row
      const stage=node.rawStage, kind=node.eventKind
      const stopping=kind==='request.withdrawn'||kind==='request.replaced'
      if (stopping && prior!==undefined) node.row=prior
      else if (stage==='queue' || stage==='baseline') {
        // After a conflict, waiting to resume integration is part of the same
        // engineering step. Before integration, rebasing is queue preparation.
        node.row=conflictSeen && prior===merge ? merge : queue
      }
      const stopped=previous?.eventKind==='request.withdrawn'||previous?.eventKind==='request.replaced'
      if(previous && previous.end<=node.start && (node.row<previous.row || stopped)){
        run=[]
        conflictSeen=false
        node.restartFrom={nodeKey:previous.key, round:0}
      }
      if(stage==='conflict')conflictSeen=true
      if(!run.length) rounds.push(run)
      if(run.length && previous && previous.end<=node.start && previous.row<=node.row)
        node.previousKey=previous.key
      run.push(node)
      previous=node
    }
  }
  for(const rounds of roundsByTask.values()){
    rounds.sort((a,b)=>a[0].start-b[0].start || (raw.get(a[0].key)?.sequence??0)-(raw.get(b[0].key)?.sequence??0)
      || (raw.get(a[0].key)?.requestId??'').localeCompare(raw.get(b[0].key)?.requestId??''))
    const numbered=new Map<string,number>()
    rounds.forEach((run,index)=>{
      for(const node of run){node.round=index+1;numbered.set(node.key,node.round)}
      const first=run[0]
      first.restart=index>0
      const last=index>0 ? rounds[index-1].at(-1) : undefined
      if(first.restartFrom)first.restartFrom.round=numbered.get(first.restartFrom.nodeKey) ?? index
      else if(last && last.end<=first.start)first.restartFrom={nodeKey:last.key,round:last.round}
    })
  }
}

// Registration is shared by the revision, while requests are separate. A
// unique first observation can be ordered after registration without claiming
// a measured handoff or a duration for an unrecorded candidate-fixing step.
function placeRevisionStarts(nodes: readonly TimelineNode[], raw: ReadonlyMap<string,EngineeringNode>) {
  const registrations=new Map<string,TimelineNode>(), first=new Map<string,TimelineNode>(), ambiguous=new Set<string>()
  for(const node of nodes){
    const item=raw.get(node.key)
    if(!item)continue
    if(!item.requestId && item.stage==='origin' && !first.has(node.taskKey)){
      registrations.set(node.taskKey,node)
    }else if(item.requestId){
      const start=first.get(node.taskKey)
      if(!start)first.set(node.taskKey,node)
      else if(start.start===node.start && raw.get(start.key)?.requestId!==item.requestId)ambiguous.add(node.taskKey)
    }
  }
  for(const [key,node] of first){
    const registration=registrations.get(key)
    if(registration && !node.previousKey && !node.restart && !ambiguous.has(key) && registration.end<=node.start){
      node.chronologyFrom=registration.key
    }
  }
}

interface Boundary { starts: TimelineNode[]; ends: TimelineNode[]; points: TimelineNode[] }

function allocateRow(nodes: TimelineNode[]) {
  const events = new Map<number,Boundary>()
  function at(time: number) {
    let value = events.get(time)
    if (!value) { value={starts:[],ends:[],points:[]}; events.set(time,value) }
    return value
  }
  for (const node of nodes) {
    if (node.end===node.start) at(node.start).points.push(node)
    else { at(node.start).starts.push(node); at(node.end).ends.push(node) }
  }
  const times = [...events.keys()].sort((a,b)=>a-b)
  const active = new Set<TimelineNode>()
  const order = (a: TimelineNode,b: TimelineNode) => b.start-a.start || a.key.localeCompare(b.key)
  for (let i=0; i<times.length; i++) {
    const start=times[i], end=times[i+1], change=events.get(start)!
    // Half-open intervals: a departing task frees its lane at its exact exit.
    for (const node of change.ends) active.delete(node)
    for (const node of change.starts) active.add(node)
    change.points.sort(order).forEach((node,i,list)=>{node.pointY=(i+.5)/list.length})
    if (!active.size || end===undefined) continue
    const tasks = new Map<string,TimelineNode[]>()
    for (const node of [...active].sort(order)) {
      const attempts=tasks.get(node.taskKey)
      if (attempts) attempts.push(node)
      else tasks.set(node.taskKey,[node])
    }
    let slot=0
    for (const attempts of tasks.values()) {
      const height=1/(tasks.size*attempts.length)
      attempts.forEach((node,index)=>{
        const top=slot/tasks.size+index*height, last=node.pieces.at(-1)
        if (last && last.end===start && last.height===height && last.top===top) last.end=end
        else node.pieces.push({start,end,top,height})
      })
      slot++
    }
  }
}

function repositoryTask(kind: Batch['kind'], name: string, repoName?: string): TimelineTask {
  const key=JSON.stringify(['repository',kind])
  return {key,kind:'repository',matrixId:'',revision:0,title:name,name,module:repoName || null,colorIndex:0}
}

function linkReceiptSources(
  orderedNodes: TimelineNode[],
  batches: ReadonlyMap<number,Batch>,
  tasks: ReadonlyMap<string,TimelineTask>,
  sources: ReadonlyMap<TimelineNode, {oid:string; relation:'origin' | 'baseline'}>,
) {
  const receiptsByHead=new Map<string,{batch:Batch; at:number; nodes:TimelineNode[]}[]>()
  const receivedNodes=new Map<number,TimelineNode[]>()
  for (const node of orderedNodes) {
    if (node.batchSeq===undefined) continue
    const group=receivedNodes.get(node.batchSeq)
    if (group) group.push(node)
    else receivedNodes.set(node.batchSeq,[node])
  }
  // A displayed short SHA, matching timestamp or matching title is not lineage evidence.
  for (const [seq,received] of receivedNodes) {
    const batch=batches.get(seq)!
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(batch.head)) continue
    const head=batch.head.toLowerCase(), receipt={batch,at:Date.parse(batch.at),nodes:received}
    const history=receiptsByHead.get(head)
    if (history) history.push(receipt)
    else receiptsByHead.set(head,[receipt])
  }
  for (const [node,source] of sources) {
    const possible=receiptsByHead.get(source.oid.toLowerCase())?.filter(r=>
      r.batch.seq!==node.batchSeq && r.at<node.start && r.nodes.every(n=>n.taskKey!==node.taskKey))
    // The same commit may appear more than once after an external reset. Preserve its
    // OID in the facts without claiming a specific reception when the history is ambiguous.
    if (possible?.length!==1) continue
    const {batch,nodes:received}=possible[0]
    const names=received.map(n=>tasks.get(n.taskKey)!.name)
    node.sourceReceipt={batchSeq:batch.seq,relation:source.relation,nodeKeys:received.map(n=>n.key),
      label:names.join('、')}
  }
}

export function buildLineageTimeline(pages: readonly LineageTimelinePage[], repoName?: string, taskColors = new Map<string,number>()): TimelineModel {
  const tasks = new Map<string,TimelineTask>(), nodes = new Map<string,TimelineNode>()
  const batches = new Map<number,Batch>(), accepted = new Map<string,TimelineNode[]>()
  const raw = new Map<string,EngineeringNode>()
  const sources = new Map<TimelineNode, {oid:string; relation:'origin' | 'baseline'}>()
  const requestPaths = new Map<string,TimelineNode[]>()
  const knownOrigins = new Map<string,Origin>()
  const addTask = (task: Task) => {
    const key=taskKey(task.matrixId,task.revision)
    if (!tasks.has(key)) {tasks.set(key,taskIdentity(task));knownOrigins.set(key,task.origin)}
    return tasks.get(key)!
  }
  // Pages are newest first. Keep the latest copy after a refresh, including an open interval's observation time.
  for (const page of pages) {
    for (const task of page.active) addTask(task)
    for (const batch of page.batches) {
      if (!batches.has(batch.seq)) batches.set(batch.seq,batch)
      for (const member of batch.members) addTask(member)
    }
  }
  for (const page of pages) {
    const observed=Date.parse(page.observedAt)
    for (const item of page.timeline ?? []) {
      const start=Date.parse(item.at)
      const task=tasks.get(taskKey(item.matrixId,item.revision))
      if (!task || (!rowByStage.has(item.stage) && item.stage!=='baseline' && item.stage!=='conflict') || nodes.has(item.id) || !Number.isFinite(start)) continue
      const node=emptyNode(item.id,task,item.stage,item.action,start)
      node.eventKind=item.eventKind
      node.sequence=item.sequence
      const end=item.until ? Date.parse(item.until) : item.ongoing ? observed : start
      node.end=Number.isFinite(end) && end>=start ? end : start
      node.open=item.ongoing===true && !item.until
      for (const [label,value] of [
        ['送验提交',item.candidateOid], [item.stage==='origin'?'任务起点':'接收基线',item.baseOid],
        [item.stage==='accepted'?'接收前提交':'先前提交',item.previousOid],
        ['冲突解决',item.resolutionOid], ['接收提交',item.acceptedOid], ['验证凭据',item.evidenceId],
      ] as const) addFact(node,label,value)
      addFact(node,'修订',String(item.revision))
      // The registered task's static starting commit is context for this point.
      // Its hash alone does not tell us when binding took place.
      if(item.eventKind==='matrix.created'||item.eventKind==='matrix.revised'){
        const origin=knownOrigins.get(task.key)
        if(origin?.kind==='commit')addFact(node,'任务起点',origin.oid)
      }
      if (item.baseOid) sources.set(node,{oid:item.baseOid,relation:item.stage==='origin'?'origin':'baseline'})
      nodes.set(node.key,node);raw.set(node.key,item)
      if (item.requestId) {
        const pathId=JSON.stringify([task.key,item.requestId])
        const path=requestPaths.get(pathId)
        if (path) path.push(node)
        else requestPaths.set(pathId,[node])
      }
      if (item.stage==='accepted') {
        const acceptedForTask=accepted.get(task.key)
        if (acceptedForTask) acceptedForTask.push(node)
        else accepted.set(task.key,[node])
      }
    }
  }
  for (const batch of batches.values()) {
    const at=Date.parse(batch.at)
    if (!Number.isFinite(at)) continue
    if (!batch.members.length) {
      const label=batch.kind==='initial'?'登记仓库起点':batch.kind==='external'?'核验外部更新':'仓库接收记录'
      const task=repositoryTask(batch.kind,label,repoName)
      tasks.set(task.key,task)
      const node=emptyNode('batch:'+batch.seq,task,batch.kind==='initial'?'origin':'accepted',label,at)
      node.batchSeq=batch.seq
      addFact(node,'先前提交',batch.previous??undefined)
      addFact(node,'仓库提交',batch.head);addFact(node,'核验证据',batch.externalEvidenceId)
      nodes.set(node.key,node)
    }
    for (const member of batch.members) {
      const task=tasks.get(taskKey(member.matrixId,member.revision))!
      const existing=accepted.get(task.key)?.find(n=>{
        const source=raw.get(n.key)!
        return source.requestId===member.requestId || (!source.requestId && source.acceptedOid===batch.head)
      })
      const node=existing ?? emptyNode('receipt:'+JSON.stringify([batch.seq,member.requestId]),task,'accepted','仓库接收',at)
      node.batchSeq=batch.seq
      if(!existing)requestPaths.get(JSON.stringify([task.key,member.requestId]))?.push(node)
      originFact(node,member.origin)
      if (member.origin.kind==='commit') sources.set(node,{oid:member.origin.oid,relation:'origin'})
      addFact(node,'修订',String(member.revision));addFact(node,'送验提交',member.candidateOid)
      addFact(node,'接收前提交',batch.previous??undefined);addFact(node,'接收提交',batch.head)
      addFact(node,'冲突解决',member.resolutionOid);addFact(node,'验证凭据',member.integrationEvidenceId)
      nodes.set(node.key,node)
    }
  }
  placeAttempts(requestPaths,raw)
  for (const item of raw.values()) {
    const node=nodes.get(item.id)!
    const prior=item.previousId ? nodes.get(item.previousId) : undefined
    const other=prior && raw.get(prior.key)
    if (prior && !node.restart && prior.key!==node.key && prior.taskKey===node.taskKey &&
        (!other?.requestId || !item.requestId || other.requestId===item.requestId) &&
        prior.round===node.round && prior.row<=node.row && prior.end<=node.start) node.previousKey=prior.key
  }
  const list=[...nodes.values()].sort((a,b)=>recordedOrder(a,b,raw))
  placeRevisionStarts(list,raw)
  const lastByTask=new Map<string,TimelineNode>()
  for(const node of list){
    const previous=lastByTask.get(node.taskKey)
    if(!previous)node.firstRecorded=true
    if(!previous || node.end>=previous.end)lastByTask.set(node.taskKey,node)
    const fromKey=node.previousKey ?? node.chronologyFrom
    const from=fromKey && nodes.get(fromKey)
    if(from && node.row>from.row+1){
      node.transition={fromKey:from.key,skippedStages:engineeringRows.slice(from.row+1,node.row).map(stage=>stage.label)}
    }
  }
  for(const node of lastByTask.values())node.lastRecorded=true
  linkReceiptSources(list,batches,tasks,sources)
  const used=new Set(list.map(n=>n.taskKey))
  let end=list[0]?.end??0
  for (const node of list) end=Math.max(end,node.end)
  for (let row=0;row<engineeringRows.length;row++) allocateRow(list.filter(n=>n.row===row))
  const visibleTasks=[...tasks.values()].filter(t=>used.has(t.key))
  assignTaskColors(visibleTasks,taskColors)
  return {tasks:visibleTasks,rows:engineeringRows,nodes:list,start:list[0]?.start??0,end}
}
