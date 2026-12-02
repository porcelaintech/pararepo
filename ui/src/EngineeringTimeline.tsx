import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { X } from 'lucide-react'
import { Button } from './components/ui/button'
import { TimelineControls } from './EngineeringTimelineControls'
import { nodeAnchor, TimelineDrawing, visibleStrips, roundLabel } from './EngineeringTimelineDrawing'
import { useElementSize, useTimelineScale, type TimeRange } from './EngineeringTimelineScale'
import type { TimelineProjection } from './engineering-timeline-time'
import type { TimelineModel, TimelineNode, TimelineTask } from './lineage-timeline-model'
import { detailPlacement, nearbyHandoff, timelineRows, type OccupiedBox, type PlotBounds, type PlotPoint } from './engineering-timeline-layout'
import './engineering-timeline.css'

type Props = {
  model: TimelineModel
  onOpenTask?: (matrixId:string, revision:number) => void
  canOpenTask?: (matrixId:string, revision:number) => boolean
  openReceipt?: (batchSeq:number) => void
}
const axisHeight = 44
const date = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'})
const fullTime = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',fractionalSecondDigits:3})
function dateRange(range: TimeRange) {
  const first = date.format(range[0]), last = date.format(range[1])
  return first === last ? first : first + ' – ' + last
}

function revealRow(viewport: HTMLDivElement, row: {top:number; height:number}, height: number) {
  const center=row.top+row.height*.5
  if (center<viewport.scrollTop+12 || center>viewport.scrollTop+height-14)
    viewport.scrollTop=center-height/2
}

// Only append identifying facts when ordinary task names collide.
function qualifiers(model: TimelineModel) {
  const groups=new Map<string,TimelineTask[]>(), hints=new Map<string,string>()
  for(const t of model.tasks){
    const key=JSON.stringify([t.module,t.name]), group=groups.get(key)??[]
    group.push(t); groups.set(key,group)
  }
  const latest=new Map<string,TimelineNode>()
  for(const n of model.nodes)latest.set(n.taskKey,n)
  for(const group of groups.values()){
    if(group.length<2)continue
    const seen=new Map<string,number>()
    const candidates=group.map(t=>{
      const n=latest.get(t.key), commit=n?.facts.find(f=>f.label==='送验提交'||f.label==='接收提交')
      const signature=['修订 '+t.revision, commit?.value.slice(0,9) ?? (n ? fullTime.format(n.start) : '')].filter(Boolean).join(' · ')
      seen.set(signature,(seen.get(signature)??0)+1)
      return {t,signature}
    })
    for(const {t,signature} of candidates){
      // Identical revision, time and source can still represent distinct requests.
      hints.set(t.key,seen.get(signature)===1?signature:signature+' · '+t.matrixId)
    }
  }
  return hints
}

const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
const preciseClock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',fractionalSecondDigits:3})
const hashValue = /^[0-9a-f]{16,}$/i
function elapsedTime(ms: number) {
  if (ms < 1000) return ms + ' 毫秒'
  if (ms < 60_000) return Number((ms / 1000).toFixed(3)) + ' 秒'
  const seconds = Math.floor(ms / 1000)
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor(seconds / 3600) % 24
  const minutes = Math.floor(seconds / 60) % 60
  return [days ? days + ' 天' : '', hours ? hours + ' 小时' : '', minutes ? minutes + ' 分钟' : '',
    seconds % 60 ? seconds % 60 + ' 秒' : ''].filter(Boolean).join(' ')
}
function compactTime(node:TimelineNode,precise:boolean) {
  const time=(at:number)=>(precise?preciseClock:clock).format(at)
  if(node.start===node.end&&!node.open)return time(node.start)
  const endLabel=date.format(node.start)===date.format(node.end)?time(node.end):date.format(node.end)+' '+time(node.end)
  return time(node.start)+(node.open?' · 已观测至 ':'–')+endLabel
}
function NodeDetail({node,task,stage,point,bounds,marks,precise,close,openTask,receipt,source,qualifier,inspect,handoff,sourceAt,trace}: {
  node:TimelineNode; task:TimelineTask; stage:string; point:PlotPoint; bounds:PlotBounds; marks:OccupiedBox[]; precise:boolean
  close:()=>void; openTask?:()=>void; receipt?:()=>void; source?:()=>void; qualifier?:string; inspect?:()=>void
  handoff?:()=>void; sourceAt?:number; trace:(active:boolean)=>void
}) {
  const ref = useRef<HTMLElement>(null)
  const [more,setMore]=useState(false)
  const size = useElementSize(ref)
  const width = Math.min(264, Math.max(100,bounds.width-16))
  const height = size.height || 132
  const pos = detailPlacement(point,bounds,width,height,marks,node.key)
  const primary=node.facts.find(f=>hashValue.test(f.value))
  const edge=node.firstRecorded&&node.rawStage!=='origin'?'已载记录始于此处'
    :node.lastRecorded&&!node.open&&node.rawStage!=='accepted'?'已载记录止于此处':null
  const identity=[task.module, task.name!==task.title?task.name:null].filter(Boolean).join(' · ')
  return <>
    <svg className="et-detail-line" aria-hidden="true">
      <line x1={pos.sx} y1={pos.sy} x2={pos.ex} y2={pos.ey} stroke="var(--et-stroke)" strokeWidth={1}/>
      <circle cx={pos.sx} cy={pos.sy} r={2} fill="var(--et-dot)"/>
    </svg>
    <section ref={ref} className="et-detail" aria-label="选中节点详情" aria-live="polite"
      style={{left:pos.left,top:pos.top,width,maxHeight:Math.max(84,bounds.height-12)}}>
      <div className="et-detail-top">
        <i className="et-dot" aria-hidden="true"/>
        {identity&&<span className="et-detail-identity" title={identity}>{identity}</span>}
        <time className="et-detail-time" dateTime={new Date(node.start).toISOString()}
          title={fullTime.format(node.start)}>{compactTime(node,precise)}</time>
        <Button variant="ghost" size="icon-xs" title="收起节点详情" aria-label="收起节点详情" onClick={close}><X/></Button>
      </div>
      <strong className="et-detail-title" title={task.title}>{task.title}</strong>
      {qualifier&&<small className="et-detail-time">{qualifier}</small>}
      <div className="et-stage-name">
        <strong>{stage}</strong>{stage!==node.label&&<span> · {node.label}</span>}
        {node.round>1&&<small className="et-round">{roundLabel(node)}</small>}
        {node.end>node.start&&<small className="et-detail-time">{node.open?'已观测 ':'耗时 '}{elapsedTime(node.end-node.start)}</small>}
      </div>
      {node.sourceReceipt&&<div className="et-receipt-source" data-handoff={sourceAt!==undefined||undefined}>
        <span>{node.sourceReceipt.relation==='origin'?'源码起点来自':'接收基线来自'}</span>
        {sourceAt!==undefined&&<time dateTime={new Date(sourceAt).toISOString()} title={fullTime.format(sourceAt)}>{clock.format(sourceAt)}</time>}
        {source?<button type="button" onClick={source} title={node.sourceReceipt.label}
          onMouseEnter={()=>trace(true)} onMouseLeave={()=>trace(false)} onFocus={()=>trace(true)} onBlur={()=>trace(false)}
          >{node.sourceReceipt.label}</button>:<span>{node.sourceReceipt.label}</span>}
      </div>}
      <div className="et-detail-actions">
        {primary&&<span className="et-primary-fact">{primary.label} <code title={primary.value}>{primary.value.slice(0,9)}</code></span>}
        <button type="button" aria-expanded={more} onClick={()=>setMore(!more)}>{more?'收起凭据':'查看凭据'}</button>
        {handoff&&<button type="button" onClick={handoff}>聚焦此交接</button>}
        {receipt&&<button type="button" onClick={receipt}>查看接收记录</button>}
      </div>
      {more&&<div className="et-evidence">
        {edge&&<div className="et-evidence-boundary">{edge}</div>}
        {!!node.transition?.skippedStages.length&&<div className="et-evidence-boundary">
          {'此间未单独记录 '+node.transition.skippedStages.join('、')}
        </div>}
        <time dateTime={new Date(node.start).toISOString()}>{fullTime.format(node.start)}</time>
        {(node.end>node.start||node.open)&&<span className="et-detail-time">{node.open?'已观测至 ':'至 '}{fullTime.format(node.end)}</span>}
        {node.facts.length>0&&<dl>{node.facts.map(fact=><div key={fact.label+' '+fact.value}>
          <dt>{fact.label}</dt><dd>{hashValue.test(fact.value)?<code>{fact.value}</code>:fact.value}</dd>
        </div>)}</dl>}
        {(inspect||openTask)&&<div className="et-detail-actions">
          {inspect&&<button type="button" onClick={inspect}>放大此时段</button>}
          {openTask&&<button type="button" onClick={openTask}>查看需求详情</button>}
        </div>}
      </div>}
    </section>
  </>
}
export function EngineeringTimeline(props: Props) {
  if (!props.model.nodes.length) return <p className="board-quiet" role="status">暂无可定位的工程节点</p>
  return <TimelineView {...props}/>
}

function TimelineView({model,canOpenTask,onOpenTask,openReceipt}: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const scale = useTimelineScale(model,scroller)
  const {size,gutter,width,projection,ticks,scroll,viewportWidth} = scale
  const pendingLocate=useRef<string|null>(null)
  const pendingHandoff=useRef(false)
  const [traced,setTraced]=useState<string|null>(null)
  const [handoffKey,setHandoffKey]=useState<string|null>(null)
  const [selectedKey,setSelectedKey] = useState<string|null>(null)
  const [detail,setDetail] = useState(false)
  const [replay,setReplay] = useState<{range: TimeRange; projection: TimelineProjection}|null>(null)
  const [playhead,setPlayhead] = useState<number|null>(null)
  const selected = useMemo(()=>model.nodes.find(n=>n.key===selectedKey),[model.nodes,selectedKey])
  const tasksByKey = useMemo(()=>new Map(model.tasks.map(t=>[t.key,t])),[model.tasks])
  const disambiguators=useMemo(()=>qualifiers(model),[model])
  const task = selected && tasksByKey.get(selected.taskKey)
  const {x, range: [start,end]} = projection
  const [visibleStart,visibleEnd]=scale.visibleRange
  const sourceNode=useMemo(()=>{
    if(!selected?.sourceReceipt)return
    const ids=new Set(selected.sourceReceipt.nodeKeys)
    return model.nodes.find(n=>ids.has(n.key)&&n.end<=selected.start)
  },[selected,model.nodes])
  const fitHandoff=!!selected&&selected.key===handoffKey&&!!sourceNode&&size.width<760
  const rows=useMemo(()=>timelineRows(model.rows.length,model.nodes,visibleStart,visibleEnd,size.height-axisHeight,(begin,finish)=>x(Math.min(finish,end))-x(Math.max(begin,start)),
    fitHandoff&&selected&&sourceNode?[selected.row,sourceNode.row]:undefined),
    [model.rows.length,model.nodes,visibleStart,visibleEnd,size.height,x,start,end,fitHandoff,selected?.row,sourceNode?.row])
  const plotHeight=rows.at(-1)!.top+rows.at(-1)!.height
  const visibleTasks=useMemo(()=>{
    const recent=new Map<string,number>()
    for(const node of model.nodes){
      if(node.end>=visibleStart&&node.start<=visibleEnd)recent.set(node.taskKey,Math.max(recent.get(node.taskKey)??-Infinity,node.start))
    }
    return model.tasks.filter(t=>recent.has(t.key)).sort((a,b)=>recent.get(b.key)!-recent.get(a.key)!)
  },[model,visibleStart,visibleEnd])
  const bounds={left:scroll.x,top:scroll.y,width:viewportWidth,height:Math.max(1,size.height-axisHeight)}
  const anchor=selected?nodeAnchor(selected,projection,rows):null
  const visibleDetail=!!(detail&&anchor&&anchor.x>=bounds.left&&anchor.x<=bounds.left+bounds.width&&anchor.y>=bounds.top&&anchor.y<=bounds.top+bounds.height&&!replay)
  const marks=useMemo<OccupiedBox[]>(()=>{
    if(!visibleDetail)return []
    return model.nodes.filter(n=>n.end>=visibleStart&&n.start<=visibleEnd).flatMap(n=>{
      const strips=visibleStrips(n,projection,rows)
      if(strips.length)return strips.map(box=>({...box,key:n.key}))
      const p=nodeAnchor(n,projection,rows)
      return [{key:n.key,left:p.x-7,right:p.x+7,top:p.y-7,bottom:p.y+7}]
    })
  },[visibleDetail,model.nodes,visibleStart,visibleEnd,projection,rows])
  const preciseTime=useMemo(()=>{
    if(!selected)return false
    const sameSecond=(a:number,b:number)=>a!==b&&Math.floor(a/1000)===Math.floor(b/1000)
    return sameSecond(selected.start,selected.end)||model.nodes.some(n=>n.key!==selected.key&&
      (sameSecond(n.start,selected.start)||sameSecond(n.end,selected.end)))
  },[model.nodes,selected])
  const observedSource=visibleDetail&&sourceNode&&selected&&(traced===selected.key||handoffKey===selected.key)
    &&sourceNode.start>=visibleStart&&sourceNode.start<=visibleEnd ? nodeAnchor(sourceNode,projection,rows) : null
  function stopReplay(){setReplay(null);setPlayhead(null)}
  useEffect(()=>{
    if(!replay)return
    const began=performance.now()
    const {x,time}=replay.projection
    const left=x(replay.range[0]), right=x(replay.range[1])
    const timer=window.setInterval(()=>{
      const f=Math.min(1,(performance.now()-began)/8000)
      if(f===1){setReplay(null);setPlayhead(null)}
      else setPlayhead(time(left+f*(right-left)))
    },45)
    return ()=>clearInterval(timer)
  },[replay])
  function select(node:TimelineNode){
    stopReplay();pendingHandoff.current=false;setSelectedKey(node.key);setTraced(null);setHandoffKey(null);setDetail(true)
  }
  function locate(chosen: TimelineTask) {
    const nodes=model.nodes.filter(node=>node.taskKey===chosen.key)
    const inFrame=(node: TimelineNode)=>{
      const anchor=nodeAnchor(node,projection,rows)
      return anchor.x>=bounds.left&&anchor.x<=bounds.left+bounds.width
    }
    const visible=nodes.filter(node=>node.end>=visibleStart&&node.start<=visibleEnd&&inFrame(node))
    const inWindow=selected && visible.includes(selected) ? selected : visible.at(-1)
    const node=inWindow ?? nodes.filter(node=>node.batchSeq!==undefined).at(-1) ?? nodes.at(-1)
    if (!node) return
    pendingLocate.current=node.key
    select(node)
    if (!inWindow) scale.locate(node,nodes)
    else if (scroller.current) revealRow(scroller.current,rows[node.row],bounds.height)
  }
  useLayoutEffect(()=>{
    const v=scroller.current
    if(!v||!selected||pendingLocate.current!==selected.key||!rows[selected.row].active)return
    revealRow(v,rows[selected.row],bounds.height)
    pendingLocate.current=null
  },[selected,rows,bounds.height])
  useLayoutEffect(()=>{
    const v=scroller.current
    if(!v||!pendingHandoff.current||!selected||!sourceNode||selected.start>visibleEnd||sourceNode.end<visibleStart)return
    const source=nodeAnchor(sourceNode,projection,rows),target=nodeAnchor(selected,projection,rows)
    const earliest=Math.min(source.y,target.y),latest=Math.max(source.y,target.y)
    const low=latest-bounds.height+8,high=earliest-8
    if(low<=high)v.scrollTop=Math.max(low,Math.min(high,v.scrollTop))
    else v.scrollTop=target.y-bounds.height/2
    pendingHandoff.current=false
  },[selected,sourceNode,visibleStart,visibleEnd,projection,rows,bounds.height])
  return <section className="engineering-timeline" aria-label="仓库工程流转图"
    onKeyDown={e=>{if(e.key==='Escape' && detail){setDetail(false);scroller.current?.focus({preventScroll:true})}}}>
    <TimelineControls
      tasks={model.tasks} visibleTasks={visibleTasks} selected={task} choose={locate} qualifiers={disambiguators} zoom={z=>{stopReplay();scale.zoom(z, visibleDetail&&selected?(selected.start+selected.end)/2:undefined)}}
      canZoomIn={scale.canZoomIn} canZoomOut={scale.canZoomOut}
      overview={()=>{stopReplay();setDetail(false);setSelectedKey(null);scale.overview();if(scroller.current)scroller.current.scrollTop=0}}
      playing={!!replay} replay={()=>{if(replay)stopReplay();else{const times=scale.visibleRange;setReplay({range:times,projection});setPlayhead(times[0])}}}/>
    <div className="et-viewport" ref={scroller} role="region" aria-label="工程节点时间轴" tabIndex={0} onScroll={scale.onScroll}
      style={{'--et-axis-width':gutter+'px'} as CSSProperties}>
      <div className="et-sheet" style={{width:width+gutter}}>
        <div className="et-top" style={{height:axisHeight}}>
          <div className="et-corner"><strong title="工程节点 · 非等距事件时间轴">工程节点</strong><small title={dateRange(scale.visibleRange)}>{dateRange(scale.visibleRange)}</small></div>
          <svg className="et-axis" aria-label="事件时间轴（非等距刻度）" width={width} height={axisHeight}>
            {ticks.map(({at,label,labelX})=><g key={at} data-at={at}><title>{fullTime.format(at)}</title>
              <text x={labelX} y={27} textAnchor="middle">{label}</text>
              <line x1={x(at)} x2={x(at)} y1={37} y2={44}/></g>)}
          </svg>
        </div>
        <div className="et-body">
          <div className="et-stages">{model.rows.map((r,i)=><div key={r.key} style={{height:rows[i].height}}
            data-section={['queue','merge','publication'].includes(r.key)||undefined} data-quiet={!rows[i].active||undefined} data-current={detail&&selected?.row===i||undefined}>{r.label}</div>)}</div>
          <div className="et-plot" style={{width,height:plotHeight}}>
            <div className="et-row-guides" aria-hidden="true">{model.rows.map((r,i)=><div key={r.key}
              style={{height:rows[i].height}} data-section={['queue','merge','publication'].includes(r.key)||undefined} data-quiet={!rows[i].active||undefined}/>)}</div>
            <TimelineDrawing model={model} projection={projection} visibleRange={scale.visibleRange} width={width} rows={rows} selectedKey={selected?.key??null}
              focusTask={task?.key??null} playhead={playhead} ticks={ticks} onSelect={select}/>
            {observedSource&&sourceNode&&anchor&&selected&&task&&<svg className="et-handoff-pair"
              aria-label={selected.sourceReceipt?.label} role="img">
              {nearbyHandoff(observedSource,anchor,marks,sourceNode.key,selected.key)&&<line x1={observedSource.x} y1={observedSource.y}
                x2={anchor.x} y2={anchor.y} stroke="var(--et-stroke)" strokeWidth={1} strokeDasharray="2 3"/>}
              {[observedSource,anchor].map((p,i)=><g key={i}>
                <circle cx={p.x} cy={p.y} r={7} fill="none" stroke="var(--surface)" strokeWidth={3}/>
                <circle cx={p.x} cy={p.y} r={7} fill="none" stroke="var(--et-ink)" strokeWidth={1.5}/>
              </g>)}
            </svg>}
            {visibleDetail&&selected&&task&&anchor&&<NodeDetail key={selected.key} node={selected} task={task} stage={model.rows[selected.row].label}
              point={anchor} inspect={visibleEnd-visibleStart>Math.max(1000,(selected.end-selected.start)*1.6)?()=>{stopReplay();scale.inspectInterval(selected.start,selected.end)}:undefined}
              handoff={sourceNode&&selected.rawStage==='baseline'&&selected.sourceReceipt?.relation==='baseline'
                &&selected.start===selected.end&&sourceNode.end<selected.start?()=>{
                  stopReplay();pendingHandoff.current=true;setHandoffKey(selected.key);scale.inspectInterval(sourceNode.end,selected.start)
                }:undefined} sourceAt={handoffKey===selected.key?sourceNode?.end:undefined} qualifier={disambiguators.get(task.key)} source={selected.sourceReceipt&&openReceipt?()=>openReceipt(selected.sourceReceipt!.batchSeq):undefined} bounds={bounds} marks={marks} precise={preciseTime} trace={active=>setTraced(active?selected.key:null)} close={()=>{setDetail(false);scroller.current?.focus({preventScroll:true})}}
              openTask={onOpenTask&&task.kind==='task'&&(!canOpenTask||canOpenTask(task.matrixId,task.revision))?()=>onOpenTask(task.matrixId,task.revision):undefined}
              receipt={selected.batchSeq!==undefined&&openReceipt?()=>openReceipt(selected.batchSeq!):undefined}/>}
          </div>
        </div>
      </div>
    </div>
  </section>
}
