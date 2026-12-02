import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { arrangeMarkLabels, fitName, watchTextMetrics, type LabelMetrics, taskSuffixes, sameRoundHandoff, stairConnector, type Obstacle } from './engineering-timeline-marks'
import type { TimelineRowLayout } from './engineering-timeline-layout'
import type { TimelineModel, TimelineNode, TimelineTask } from './lineage-timeline-model'

import type { eventTicks, TimelineProjection, TimeRange } from './engineering-timeline-time'
type Point = { x: number; y: number }
type Strip = { left: number; right: number; top: number; bottom: number }
type Projection = { node: TimelineNode; task: TimelineTask; rowLabel: string; strips: Strip[]; anchor: Point }
type PointCluster = { key: string; items: Projection[] }
type Props = {
  model: TimelineModel; projection: TimelineProjection; visibleRange: TimeRange; width: number; rows: readonly TimelineRowLayout[]
  selectedKey: string | null; focusTask: string | null; playhead: number | null; ticks: ReturnType<typeof eventTicks>
  onSelect: (node: TimelineNode, anchor: Point) => void
}

function trackInsets(row: TimelineRowLayout) {
  const topInset = row.hasIntervals && row.hasPoints ? 22 : 4
  return {origin: row.top + topInset, usable: Math.max(1, row.height - topInset - 4)}
}

export function visibleStrips(node: TimelineNode, projection: TimelineProjection, rows: readonly TimelineRowLayout[]): Strip[] {
  const {range, x} = projection
  const {origin, usable} = trackInsets(rows[node.row])
  const strips: Strip[] = []
  for (const piece of node.pieces) {
    const start = Math.max(range[0], piece.start), end = Math.min(range[1], piece.end)
    if (end <= start || piece.height <= 0) continue
    const strip = { left: x(start), right: x(end),
      top: origin + piece.top * usable, bottom: origin + (piece.top + piece.height) * usable }
    const prev = strips.at(-1)
    if (prev && prev.right === strip.left && prev.top === strip.top && prev.bottom === strip.bottom) prev.right = strip.right
    else strips.push(strip)
  }
  return strips
}

function clamp(value: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, value))
}

function anchorFor(node: TimelineNode, strips: Strip[], projection: TimelineProjection, rows: readonly TimelineRowLayout[]): Point {
  if (!strips.length || strips.at(-1)!.right - strips[0].left < 7) {
    const row = rows[node.row]
    const x = strips.length ? (strips[0].left + strips.at(-1)!.right)/2 : projection.x(node.start)
    return {x, y: row.top + (row.hasIntervals && row.hasPoints ? 11 : row.height/2)}
  }
  let area = 0, x = 0, y = 0
  for (const s of strips) {
    const weight = (s.right - s.left) * (s.bottom - s.top)
    area += weight; x += weight * (s.left + s.right) / 2; y += weight * (s.top + s.bottom) / 2
  }
  x /= area; y /= area
  // A step can be concave. Keep the detail anchor on the actual occupied area.
  let best = { x, y }, distance = Infinity
  for (const s of strips) {
    const inside = { x: clamp(x, s.left, s.right), y: clamp(y, s.top, s.bottom) }
    const d = (inside.x - x) ** 2 + (inside.y - y) ** 2
    if (d < distance) { best = inside; distance = d }
  }
  return best
}

export function nodeAnchor(node: TimelineNode, projection: TimelineProjection, rows: readonly TimelineRowLayout[]): Point {
  return anchorFor(node, visibleStrips(node, projection, rows), projection, rows)
}

function stairPath(strips: Strip[]): string {
  const corners: Point[] = []
  function corner(x: number, y: number) {
    const last = corners.at(-1)
    if (!last || last.x !== x || last.y !== y) corners.push({ x, y })
  }
  for (const s of strips) { corner(s.left, s.top); corner(s.right, s.top) }
  for (let i = strips.length - 1; i >= 0; i--) { const s = strips[i]; corner(s.right, s.bottom); corner(s.left, s.bottom) }
  const turns = corners.filter((p, i) => {
    const prev = corners[(i + corners.length - 1) % corners.length], next = corners[(i + 1) % corners.length]
    return (prev.x !== p.x || p.x !== next.x) && (prev.y !== p.y || p.y !== next.y)
  })
  return turns.map((p, i) => {
    const before = turns[(i + turns.length - 1) % turns.length], after = turns[(i + 1) % turns.length]
    const inLength = Math.hypot(before.x - p.x, before.y - p.y), outLength = Math.hypot(after.x - p.x, after.y - p.y)
    const radius = Math.min(7, inLength * .4, outLength * .4)
    const ix = p.x + (before.x - p.x) * radius / inLength, iy = p.y + (before.y - p.y) * radius / inLength
    const ox = p.x + (after.x - p.x) * radius / outLength, oy = p.y + (after.y - p.y) * radius / outLength
    return `${i ? 'L' : 'M'}${ix} ${iy}Q${p.x} ${p.y} ${ox} ${oy}`
  }).join('') + 'Z'
}

const clock = new Intl.DateTimeFormat('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' })
export function roundLabel(n:TimelineNode) { return '第 '+n.round+' 轮' }
function inlineLabel(n:TimelineNode) {
  if(n.restart&&n.round>1) return n.rawStage==='queue'?'重新排队 · '+roundLabel(n):roundLabel(n)
  return n.rawStage==='baseline'?'更新基线':''
}

function recordBoundary(n:TimelineNode,focused:boolean) {
  if(!focused)return ''
  if(n.lastRecorded&&n.rawStage!=='accepted')return '当前记录到此'
  if(n.firstRecorded&&n.rawStage!=='origin')return '当前记录起点'
  return ''
}

function isJointReceipt(cluster: PointCluster) {
  const seq = cluster.items[0].node.batchSeq
  return seq !== undefined && cluster.items.some(({task}) => task.key !== cluster.items[0].task.key) &&
    cluster.items.every(({node}) => node.rawStage === 'accepted' && node.batchSeq === seq)
}

function representative(cluster:PointCluster,selected:string|null,focus:string|null) {
  const chosen=cluster.items.find(p=>p.node.key===selected)
  if(chosen)return chosen
  const focused=focus?cluster.items.filter(p=>p.task.key===focus):[]
  const candidates=focused.length?focused:cluster.items
  return candidates.find(p=>p.node.restart&&p.node.round>1)??candidates.find(p=>p.node.rawStage==='baseline')??candidates[0]
}

function eventName({ task, node, rowLabel }: Projection) {
  const when = clock.format(node.start)
  const end = node.end > node.start ? ' 至 ' + clock.format(node.end) : ''
  const event = rowLabel && rowLabel !== node.label ? rowLabel+' · '+node.label : node.label
  return [task.title,node.round>1?roundLabel(node):'',event,when+end].filter(Boolean).join(' · ')
}

function onKey(event: KeyboardEvent<SVGGElement>, action: () => void) {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); action() }
}

function bandLabel(p: Projection, metrics:LabelMetrics, suffixes: readonly string[], focus:string|null) {
  const name = p.task.name || p.task.title
  const fact = p.node.facts.find(f=>f.label && f.value)
  const detail = inlineLabel(p.node) || recordBoundary(p.node,p.task.key===focus) || (fact ? fact.label+' '+fact.value.replace(/\b[0-9a-f]{10,}\b/gi, hash=>hash.slice(0,9)) : '')
  type Label = {x:number;y:number;title:string;detail:string;compact:boolean;score:number}
  let best:Label|null=null
  const centers=new Set([p.anchor.y])
  for(const s of p.strips)centers.add((s.top+s.bottom)/2)
  for(const lines of detail?[2,1]:[1]){
    for(const compact of [false,true]){
      const font=compact?metrics.meta:metrics.name
      const half=(font.lineHeight+(lines===2?metrics.meta.lineHeight:0))/2
      for(const y of centers){
        let left:number|null=null,right=0
        const evaluate=()=>{
          if(left===null)return
          const available=right-left-6, secondary=lines===2?metrics.meta.width(detail):0
          if(available<12||secondary>available)return
          const abbreviated=fitName(name,available,font.size,font.width)
          const candidates=[{title:name,cost:0},
            ...(abbreviated&&abbreviated!==name?[{title:abbreviated,cost:abbreviated.length>=8?7:17}]:[]),
            ...suffixes.map(title=>({title,cost:title===p.task.compactName?2:Array.from(title).length>=4?10:21}))]
          for(const {title,cost} of candidates){
            const textWidth=font.width(title)
            if(textWidth>available)continue
            const halfWidth=Math.max(textWidth,secondary)/2
            const x=clamp(p.anchor.x,left+3+halfWidth,right-3-halfWidth)
            const score=Math.hypot(x-p.anchor.x,y-p.anchor.y)+cost+(compact?5:0)-(lines===2?3:0)
            if(!best||score<best.score)best={x,y,title,detail:lines===2?detail:'',compact,score}
          }
        }
        for(const s of p.strips){
          if(s.top>y-half||s.bottom<y+half){evaluate();left=null;continue}
          if(left!==null&&s.left!==right){evaluate();left=null}
          if(left===null)left=s.left
          right=s.right
        }
        evaluate()
      }
    }
  }
  return best as Label|null
}

function project(model: TimelineModel, projection: TimelineProjection, rows: readonly TimelineRowLayout[]) {
  const {range} = projection
  const tasks = new Map(model.tasks.map(task => [task.key,task]))
  const bands: Projection[] = [], points: Projection[] = [], byKey = new Map<string,Projection>()
  for (const node of model.nodes) {
    if (node.start > range[1] || node.end < range[0]) continue
    const task = tasks.get(node.taskKey)
    if (!task) continue
    const strips = visibleStrips(node,projection,rows)
    const anchor = anchorFor(node,strips,projection,rows)
    const p = {node,task,strips,anchor,rowLabel:model.rows[node.row]?.label ?? ''}
    byKey.set(node.key,p)
    if (strips.length && strips.at(-1)!.right-strips[0].left >= 7) bands.push(p)
    else points.push(p)
  }
  points.sort((a,b)=>a.node.row-b.node.row || a.anchor.x-b.anchor.x || a.anchor.y-b.anchor.y)
  const clusters: PointCluster[] = []
  let candidates: PointCluster[] = []
  for (const p of points) {
    candidates = candidates.filter(g => g.items[0].node.row===p.node.row && p.anchor.x-g.items[0].anchor.x<14)
    const match = candidates.find(g => Math.abs(p.anchor.y-g.items[0].anchor.y)<13)
    if (match) match.items.push(p)
    else { const g={key:p.node.key,items:[p]}; clusters.push(g); candidates.push(g) }
  }
  return {bands,clusters,byKey}
}

type Projected = ReturnType<typeof project>

function connections(model: TimelineModel, geometry: Projected, projection: TimelineProjection, rows:readonly TimelineRowLayout[], focusTask: string | null) {
  const {range, x} = projection
  const byKey=new Map(model.nodes.map(node=>[node.key,node])), tasks=new Map(model.tasks.map(t=>[t.key,t]))
  function port(node:TimelineNode,end:boolean) {
    const strip=end?node.pieces.at(-1):node.pieces[0], row=rows[node.row]
    if(strip&&x(Math.min(node.end,range[1]))-x(Math.max(node.start,range[0]))>=7){
      const {origin,usable}=trackInsets(row)
      const top=origin+strip.top*usable,bottom=top+strip.height*usable
      return {top,bottom,center:(top+bottom)/2}
    }
    const y=geometry.byKey.get(node.key)?.anchor.y ??
      row.top+(row.hasIntervals&&row.hasPoints?11:row.height/2)
    return {top:y,bottom:y,center:y}
  }
  const paths = new Map<string, { task: TimelineTask; dashed: boolean; parts: string[] }>()
  for (const node of model.nodes) {
    const previousKey=node.previousKey??node.chronologyFrom
    if (!previousKey || node.start<range[0])continue
    const previous=byKey.get(previousKey), task=tasks.get(node.taskKey)
    if(!previous || !task || previous.end>range[1] || !sameRoundHandoff(previous,node))continue
    const from=port(previous,true), to=port(node,false)
    const gap=previous.end<node.start, down=node.row>previous.row
    const x1=x(Math.max(previous.end,range[0])),x2=x(Math.min(node.start,range[1]))
    const y1=down?(gap?from.center:from.bottom):clamp(to.center,from.top,from.bottom)
    const y2=down?to.top:clamp(y1,to.top,to.bottom)
    const dashed=gap||!!node.chronologyFrom||node.row>previous.row+1
    const key=JSON.stringify([task.key,dashed])
    const group=paths.get(key)??{task,dashed,parts:[]}
    group.parts.push(stairConnector(x1,y1,x2,y2,node.start<=range[1]))
    paths.set(key,group)
  }
  return [...paths].map(([key,group]) => {
    const focused=group.task.key===focusTask
    return <path key={key} data-et-connector={group.dashed?'sequence':'handoff'} data-task-key={group.task.key}
      data-traced={focused || undefined} d={group.parts.join('')} fill="none"
      strokeLinejoin="round" strokeDasharray={group.dashed ? '3 3' : undefined}
      pointerEvents="none" aria-hidden="true"/>
  })
}

function pointLabels(geometry: Projected, bands: {p:Projection; label:ReturnType<typeof bandLabel>}[], left:number, right:number, metrics:LabelMetrics, aliases:ReadonlyMap<string,string[]>, focus:string|null, selected:string|null) {
  const obstacles: Obstacle[] = bands.flatMap(({p})=>p.strips.map(s=>({...s,row:p.node.row})))
  const visibleNames=bands.filter(({p,label})=>label && p.strips.some(s=>s.right>=left&&s.left<=right))
  const named=new Set(visibleNames.map(({p})=>JSON.stringify([p.node.row,p.task.key])))
  const namedTasks=new Set(visibleNames.map(({p})=>p.task.key))
  const marks = geometry.clusters.map(cluster=>{
    const p=representative(cluster,selected,focus)
    const differentTasks=new Set(cluster.items.map(item=>item.task.key)).size
    const count=cluster.items.length
    const isSelected=p.node.key===selected
    const represented=named.has(JSON.stringify([p.node.row,p.task.key]))
    const annotation=(isJointReceipt(cluster) ? differentTasks+' 项同批接收' : '') || inlineLabel(p.node) || recordBoundary(p.node,p.task.key===focus)
    const handoff=!!p.node.sourceReceipt || p.node.rawStage==='conflict'
    const action = focus===p.task.key || namedTasks.has(p.task.key)
    const name = isJointReceipt(cluster) ? annotation : differentTasks>1&&!isSelected ? differentTasks+' 项任务'
      : annotation || (action ? p.node.label : p.task.compactName || p.task.name)
    const alternatives = differentTasks>1 ? [] : annotation ? (p.node.restart&&p.node.round>1?[roundLabel(p.node)]:[]) : [p.task.compactName??p.task.name,...(aliases.get(p.task.key)??[])]
    return {key:cluster.key,row:p.node.row,task:p.task.key,x:p.anchor.x,y:p.anchor.y,name,alternatives,
      focused:focus===p.task.key, family:annotation||undefined, suffix:count>1&&differentTasks===1&&!annotation?' · '+count:'',
      priority:isSelected?6:annotation?5:focus===p.task.key?4:handoff?2.5:count>1?2:1,
      eligible:isSelected || !!annotation&&(!focus||focus===p.task.key) || !represented && (focus ? focus===p.task.key : !namedTasks.has(p.task.key)||handoff)}
  })
  for(const {p,label} of bands){
    if(!p.node.restart||p.node.round<2||label?.detail===inlineLabel(p.node))continue
    // A thin slice may not admit a second line. Identify its new round at the
    // beginning of the band, if there is room beside the true start time.
    const first=p.strips[0]
    marks.push({key:p.node.key,row:p.node.row,task:p.task.key,x:first.left,y:(first.top+first.bottom)/2,
      name:inlineLabel(p.node),alternatives:[roundLabel(p.node)],family:'restart'+p.node.round,focused:focus===p.task.key,
      suffix:'',priority:p.node.key===selected?6:5,eligible:!focus||focus===p.task.key})
  }
  return arrangeMarkLabels(marks,obstacles,left,right,metrics.name.width,metrics.name)
}

type MenuBounds = {left:number;right:number;top:number;bottom:number}
const Options = memo(function Options({cluster,anchor,bounds,onSelect,close}: {
  cluster: PointCluster; anchor:Point; bounds:MenuBounds; onSelect: Props['onSelect']; close: () => void
}) {
  const items=cluster.items, [page,setPage]=useState(0)
  const panelWidth=Math.min(300,bounds.right-bounds.left-8), panelHeight=Math.min(218,bounds.bottom-bounds.top-8)
  const x=clamp(anchor.x+10,bounds.left+4,bounds.right-4-panelWidth), y=clamp(anchor.y+10,bounds.top+4,bounds.bottom-4-panelHeight)
  const firstButton=useRef<HTMLButtonElement>(null)
  useEffect(()=>{ firstButton.current?.focus({preventScroll:true}) },[page])
  const pageSize=20
  return <foreignObject x={x} y={y} width={panelWidth} height={panelHeight} overflow="visible">
    <div className="et-point-menu" role="group" aria-label="选择重叠的节点" onKeyDown={event=>{
      if (event.key==='Escape') { event.stopPropagation(); close() }
    }} style={{maxHeight:panelHeight,overflowY:'auto',background:'var(--surface)',color:'var(--ink)',border:'1px solid var(--paper-300)',borderRadius:8,padding:6}}>
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:6,padding:'1px 4px'}}>
        <strong >{items.length} 个相邻节点</strong>
        <button type="button" onClick={close} aria-label="关闭相邻节点列表">关闭</button>
      </div>
      {items.slice(page*pageSize,(page+1)*pageSize).map((p,i)=><button key={p.node.key}
        ref={i===0 ? firstButton : undefined} className="et-point-option" type="button" aria-label={eventName(p)}
        onClick={()=>{close();onSelect(p.node,p.anchor)}}
        style={{display:'block',width:'100%',textAlign:'start',padding:'4px 6px'}}>
        <span>{p.task.name} · {p.node.label}{p.node.round>1?' · '+roundLabel(p.node):''}</span><br/><small>{clock.format(p.node.start)}</small>
      </button>)}
      {items.length>pageSize&&<div style={{display:'flex',justifyContent:'space-between',gap:6}}>
        <button type="button" disabled={page===0} onClick={()=>setPage(value=>value-1)}>上一页</button>
        <button type="button" disabled={(page+1)*pageSize>=items.length} onClick={()=>setPage(value=>value+1)}>下一页</button>
      </div>}
    </div>
  </foreignObject>
})

export function TimelineDrawing({model,projection,visibleRange,width,rows,selectedKey,focusTask,playhead,ticks,onSelect}: Props) {
  const id='et'+useId().replace(/[^a-zA-Z0-9_-]/g,'')
  const [metrics,setMetrics]=useState<LabelMetrics|null>(null)
  const nameSample=useRef<SVGTextElement>(null),metaSample=useRef<SVGTextElement>(null)
  const [openGroup,setOpenGroup]=useState<{key:string;anchor:Point;bounds:MenuBounds}|null>(null)
  const invoker=useRef<SVGGElement|null>(null)
  const svg=useRef<SVGSVGElement>(null)
  const height=rows.reduce((sum,r)=>sum+r.height,0), [start]=projection.range
  const geometry=useMemo(()=>project(model,projection,rows),[model,projection,rows])
  useLayoutEffect(()=>watchTextMetrics(nameSample.current!,metaSample.current!,setMetrics),[])
  useEffect(()=>{setOpenGroup(null)},[projection,model,focusTask])
  useEffect(()=>{
    if(!openGroup)return
    const view=svg.current?.closest('.et-viewport')
    const scrolled=()=>setOpenGroup(null)
    view?.addEventListener('scroll',scrolled,{passive:true})
    const outside=(e:PointerEvent)=>{
      if(!(e.target instanceof Element)||!svg.current?.contains(e.target) || !e.target.closest('.et-point-menu,[data-et-cluster]'))setOpenGroup(null)
    }
    document.addEventListener('pointerdown',outside)
    return ()=>{document.removeEventListener('pointerdown',outside);view?.removeEventListener('scroll',scrolled)}
  },[openGroup])
  const suffixes=useMemo(()=>taskSuffixes(model.tasks),[model.tasks])
  const bandShapes=useMemo(()=>geometry.bands.map(p=>({p,path:stairPath(p.strips),label:metrics && bandLabel(p,metrics,suffixes.get(p.task.key)??[],focusTask)})),[geometry,metrics,suffixes,focusTask])
  const left=projection.x(visibleRange[0]),right=projection.x(visibleRange[1])
  const pointNames=useMemo(()=>metrics?pointLabels(geometry,bandShapes,left,right,metrics,suffixes,focusTask,selectedKey):new Map(),[geometry,bandShapes,left,right,metrics,suffixes,focusTask,selectedKey])
  const links=useMemo(()=>connections(model,geometry,projection,rows,focusTask),[model,geometry,projection,rows,focusTask])
  const menu=playhead===null && openGroup!==null ? geometry.clusters.find(g=>g.key===openGroup.key) : undefined
  const activeX=playhead===null ? width : clamp(projection.x(playhead),0,width)
  const replaying=playhead!==null
  const select=useRef(onSelect)
  useEffect(()=>{select.current=onSelect},[onSelect])
  // Playback only moves the clip. Reuse the projected marks between frames.
  const marks=useMemo(()=> metrics && <>
      {links}
      {bandShapes.map(({p,path,label})=>{
        const selected=p.node.key===selectedKey, activate=()=>select.current(p.node,p.anchor)
        const reentry=p.node.restart&&p.node.round>1&&p.node.start>=start
        const entry=p.strips[0], entryY=(entry.top+entry.bottom)/2, resetNote=reentry?pointNames.get(p.node.key):undefined
        return <g key={p.node.key} className="et-band" role="button" tabIndex={replaying ? -1 : 0}
          data-node-key={p.node.key} data-round-start={p.node.restart&&p.node.round>1 || undefined} aria-pressed={selected} aria-label={eventName(p)} onClick={activate} onKeyDown={e=>onKey(e,activate)}>
          <title>{eventName(p)}</title>
          <path d={path} fill="var(--et-fill)" stroke={selected?"var(--trace-line)":"var(--et-stroke)"} strokeWidth={selected ? 2 : 1.15}/>
          <path className="et-focus-outline" d={path} fill="none" strokeWidth={3} aria-hidden="true"/>
          {reentry&&<path d={`M${entry.left+1.5} ${entryY-3}v6`} fill="none" stroke="var(--et-ink)" strokeWidth={2.5} strokeLinecap="round" pointerEvents="none"/>}
          {resetNote&&(!replaying||resetNote.left>=entry.left)&&<g aria-hidden="true">
            <rect x={resetNote.left} y={entryY-metrics.name.lineHeight/2} width={resetNote.width} height={metrics.name.lineHeight} rx={5} fill="var(--et-fill)" stroke="var(--et-stroke)" strokeWidth={.8}/>
            <text x={resetNote.left+resetNote.width/2} y={entryY} textAnchor="middle" dominantBaseline="central" className="et-point-name" fill="var(--et-ink)">{resetNote.text}</text>
          </g>}
          {label&&<g pointerEvents="none" textAnchor="middle" dominantBaseline="central" fill="var(--et-ink)" aria-hidden="true">
            <text className={label.compact?'et-band-name et-compact-name':'et-band-name'} x={label.x} y={label.y-(label.detail?metrics.meta.lineHeight/2:0)}>{label.title}</text>
            {label.detail&&<text className="et-band-fact" fill="var(--muted)" x={label.x} y={label.y+(label.compact?metrics.meta.lineHeight:metrics.name.lineHeight)/2}>{label.detail}</text>}
          </g>}
        </g>
      })}
      {geometry.clusters.map(cluster=>{
        const {items}=cluster
        const chosen=items.find(p=>p.node.key===selectedKey)
        const p=representative(cluster,selectedKey,focusTask), {x,y}=p.anchor
        const baseline=p.node.rawStage==='baseline',restart=p.node.restart&&p.node.round>1
        const multi=items.length>1, label=pointNames.get(cluster.key)
        const joint=isJointReceipt(cluster)
        const groupLabel=joint ? new Set(items.map(({task})=>task.key)).size+' 项同批接收' : items.length+' 个相邻节点'
        const activate=(element:SVGGElement)=>{
          if(!multi){select.current(p.node,p.anchor);return}
          const view=element.closest('.et-viewport'),grid=svg.current
          if(!view||!grid)return
          const panel=view.getBoundingClientRect(),drawing=grid.getBoundingClientRect()
          const stage=view.querySelector('.et-corner')?.getBoundingClientRect()
          const bounds={left:Math.max(0,(stage?.right??panel.left)-drawing.left),right:Math.min(width,panel.right-drawing.left),
            top:Math.max(0,(stage?.bottom??panel.top)-drawing.top),bottom:Math.min(height,panel.bottom-drawing.top)}
          invoker.current=element;setOpenGroup(v=>v?.key===cluster.key?null:{key:cluster.key,anchor:p.anchor,bounds})
        }
        return <g key={cluster.key} className="et-point" role="button" tabIndex={replaying ? -1 : 0}
          aria-label={multi ? groupLabel+'，包含'+eventName(p) : eventName(p)}
          aria-pressed={multi ? undefined : !!chosen} aria-expanded={multi?openGroup?.key===cluster.key:undefined}
          data-et-cluster={multi?cluster.key:undefined} data-node-key={multi?undefined:p.node.key}
          data-inline-event={restart?'restart':baseline?'baseline':undefined}
          onClick={e=>activate(e.currentTarget)} onKeyDown={e=>{const element=e.currentTarget;onKey(e,()=>activate(element))}}>
          <title>{multi ? groupLabel : eventName(p)}</title>
          <circle cx={x} cy={y} r={multi?13:9} fill="transparent"/>
          {multi&&[...new Set(items.map(item=>Math.round(item.anchor.x)))].map(px=>
            <path key={px} d={`M${px} ${y-2.3}v4.6`} stroke="var(--et-stroke)" strokeWidth={1} pointerEvents="none"/>)}
          {restart?<path d={`M${x-5} ${y+3}v-6h8m-2-2 3 2-3 2`} fill="none" stroke="var(--et-ink)" strokeLinecap="round" strokeWidth={1.5}/>:<>
          <path d={`M${x} ${y-4}l4 4-4 4-4-4z`} fill={multi||baseline?'var(--surface)':chosen?'var(--trace-line)':'var(--et-dot)'}
            stroke={chosen?'var(--trace-line)':'var(--et-stroke)'} strokeWidth={chosen?1.8:1.3}/>
          {baseline&&<circle cx={x} cy={y} r={1.5} fill="var(--et-ink)"/>}</>}
          {multi&&<path d={`M${x+3} ${y-4}l4 4-4 4`} fill="none" stroke="var(--et-ink)" strokeWidth={1.05}/>}
          {chosen&&<circle cx={x} cy={y} r={7} fill="none" stroke="var(--trace-line)" strokeWidth={2}/>}
          <circle className="et-focus-outline" cx={x} cy={y} r={10} fill="none" strokeWidth={2} aria-hidden="true"/>
          {label&&(!replaying||label.left>=x)&&<g aria-hidden="true">
            <rect x={label.left} y={y-metrics.name.lineHeight/2} width={label.width} height={metrics.name.lineHeight} rx={5} fill="var(--et-fill)" stroke="var(--et-stroke)" strokeWidth={.8}/>
            <text x={label.left+label.width/2} y={y} textAnchor="middle" dominantBaseline="central" className="et-point-name" fill="var(--et-ink)">{label.text}</text>
          </g>}
        </g>
      })}
    </>,[links,bandShapes,geometry,pointNames,focusTask,selectedKey,replaying,openGroup,width,height,start,metrics])
  return <svg ref={svg} className="et-drawing" width={width} height={height} viewBox={`0 0 ${width} ${height}`}
    role="group" aria-label="工程节点时间图，选择区间或事件以查看详情">
    <g aria-hidden="true" visibility="hidden" pointerEvents="none">
      <text ref={nameSample} className="et-point-name">M</text>
      <text ref={metaSample} className="et-point-count">M</text>
    </g>
    <defs>
      <clipPath id={id+'-replay'}><rect x={0} y={0} width={activeX} height={height}/></clipPath>
    </defs>
    <g aria-hidden="true" pointerEvents="none" stroke="var(--line)">
      {model.rows.map((r,i)=><line key={r.key} x1={0} x2={width} y1={rows[i].top+rows[i].height-.5} y2={rows[i].top+rows[i].height-.5}/>)}
      {ticks.map(({at})=><line key={at} x1={projection.x(at)} x2={projection.x(at)} y1={0} y2={height} strokeDasharray="2 5"/>)}
    </g>
    <g clipPath={`url(#${id}-replay)`}>
      {marks}
    </g>
    {replaying&&<line x1={activeX} x2={activeX} y1={0} y2={height} stroke="var(--ink)" strokeDasharray="3 4" pointerEvents="none"/>}
    {menu&&openGroup&&<Options key={menu.key} cluster={menu} anchor={openGroup.anchor} bounds={openGroup.bounds} onSelect={onSelect}
      close={()=>{setOpenGroup(null);invoker.current?.focus({preventScroll:true})}}/>}
  </svg>
}
