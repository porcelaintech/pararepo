import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Maximize, Minus, Play, Plus, Search, Square } from 'lucide-react'
import { Button } from './components/ui/button'
import type { TimelineTask } from './lineage-timeline-model'
import { fitName,watchTextMetrics,type LabelMetrics } from './engineering-timeline-marks'
import { useElementSize } from './EngineeringTimelineScale'

interface Props {
  tasks: TimelineTask[]
  visibleTasks: TimelineTask[]
  selected: TimelineTask | undefined
  qualifiers: Map<string,string>
  choose: (task: TimelineTask) => void
  zoom: (factor: number) => void
  canZoomIn: boolean
  canZoomOut: boolean
  overview: () => void
  playing: boolean
  replay: () => void
}

function TaskName({task,label}: {task: TimelineTask; label?:string}) {
  return <>
    <i className="et-dot" aria-hidden="true"/>
    {task.module && <span className="et-module">{task.module} · </span>}
    <span className="et-name">{label||task.name}</span>
  </>
}

export function TimelineControls({tasks, visibleTasks, selected, qualifiers, choose, zoom, canZoomIn, canZoomOut, overview, playing, replay}: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('')
  const panelId = useId()
  const finder = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const choices=useRef<HTMLDivElement>(null)
  const {width:choicesWidth}=useElementSize(choices)
  const nameProbe=useRef<HTMLSpanElement>(null),metaProbe=useRef<HTMLSpanElement>(null)
  const [metrics,setMetrics]=useState<LabelMetrics|null>(null)
  useLayoutEffect(()=>watchTextMetrics(nameProbe.current!,metaProbe.current!,setMetrics),[])
  const modules = [...new Set(tasks.flatMap(t => t.module ? [t.module] : []))].sort((a,b) => a.localeCompare(b,'zh-CN'))
  const term = query.trim().toLocaleLowerCase()
  const matches = tasks.filter(t => (!scope || t.module === scope) && [t.title, t.name, t.module].join(' ').toLocaleLowerCase().includes(term))
  // Keep the controls and the current task visible within one toolbar row.
  const capacity=Math.min(4,Math.max(1,Math.floor((choicesWidth+6)/150)))
  const taskChips=visibleTasks.filter(t=>t.kind!=='repository').slice(0,capacity)
  if (selected && !taskChips.some(t => t.key === selected.key)) {
    if (taskChips.length === capacity) taskChips.pop()
    taskChips.push(selected)
  }
  useEffect(() => {
    if (!open) return
    input.current?.focus()
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !finder.current?.contains(e.target) && !trigger.current?.contains(e.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  const close = () => { setOpen(false); trigger.current?.focus({preventScroll:true}) }
  const pick = (task: TimelineTask) => { close(); choose(task) }
  const chipBudget=Math.min(240,(choicesWidth-(taskChips.length-1)*6)/Math.max(1,taskChips.length))
  function chipLabel(t:TimelineTask){
    if(!metrics)return t.name
    const moduleWidth=t.module&&choicesWidth>=425?Math.min(80,metrics.meta.width(t.module+' · '))+4:0
    const qualifierWidth=qualifiers.has(t.key)?43:0
    return fitName(t.name,Math.max(38,chipBudget-moduleWidth-qualifierWidth-32),metrics.name.size,metrics.name.width)||t.name
  }
  return <div className="et-toolbar">
    <span aria-hidden="true" style={{position:'absolute',visibility:'hidden',pointerEvents:'none'}}>
      <span ref={nameProbe} style={{display:'inline-block',font:'var(--type-item)'}}>M</span>
      <span ref={metaProbe} style={{display:'inline-block',font:'var(--type-meta)'}}>M</span>
    </span>
    <div ref={choices} className="et-choices" data-compact={choicesWidth<425||undefined} role="group" aria-label="按任务定位">
      {taskChips.map(task => <button type="button" key={task.key} className="et-chip" style={{maxWidth:Math.max(38,chipBudget)}}
        aria-pressed={task.key === selected?.key} title={[task.title,qualifiers.get(task.key)].filter(Boolean).join(' · ')} aria-label={['定位'+task.title,qualifiers.get(task.key)].filter(Boolean).join(' · ')} onClick={() => choose(task)}>
        <TaskName task={task} label={chipLabel(task)}/>
        {qualifiers.has(task.key)&&<small className="et-qualifier">{qualifiers.get(task.key)}</small>}
      </button>)}
    </div>
    <div className="et-tools">
      <Button ref={trigger} size="icon-xs" variant="ghost" aria-label="搜索任务或模块" title="搜索任务或模块"
        aria-controls={panelId} aria-expanded={open} onClick={() => {setQuery(''); setScope(''); setOpen(!open)}}><Search/></Button>
      <span className="et-divider"/>
      <Button size="icon-xs" variant="ghost" disabled={!canZoomOut} title="缩小时间轴" aria-label="缩小时间轴" onClick={() => zoom(2)}><Minus/></Button>
      <Button size="icon-xs" variant="ghost" disabled={!canZoomIn} title="放大时间轴" aria-label="放大时间轴" onClick={() => zoom(.5)}><Plus/></Button>
      <Button size="icon-xs" variant="ghost" title="返回全景" aria-label="返回全景" onClick={overview}><Maximize/></Button>
      <span className="et-divider"/>
      <Button size="icon-xs" variant="ghost" title={playing ? '结束回放' : '回放流转'} aria-label={playing ? '结束回放' : '回放流转'} onClick={replay}>{playing ? <Square/> : <Play/>}</Button>
    </div>
    {open && <div ref={finder} className="et-finder" id={panelId} role="search" onKeyDown={e => {
      if (e.key === 'Escape') {e.stopPropagation(); close()}
    }}>
      <input ref={input} type="search" value={query} placeholder="搜索任务名称或模块" aria-label="搜索任务名称或模块"
        onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches[0]) pick(matches[0])
          if (e.key === 'ArrowDown') {e.preventDefault(); finder.current?.querySelector<HTMLButtonElement>('.et-result')?.focus()}
        }}/>
      {modules.length > 0 && <div className="et-scopes" role="group" aria-label="筛选所属模块">
        {['', ...modules].map(m => <button key={m} type="button" aria-pressed={m === scope} onClick={() => setScope(m)}>{m || '全部模块'}</button>)}
      </div>}
      <ul aria-label="匹配任务" className="et-results" onKeyDown={e => {
        if (!['ArrowDown','ArrowUp'].includes(e.key)) return
        e.preventDefault()
        const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.et-result')]
        const index = buttons.indexOf(e.target as HTMLButtonElement)
        if (e.key === 'ArrowUp' && index === 0) input.current?.focus()
        else buttons[(index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
      }}>
        {matches.map(task => <li key={task.key}><button className="et-result" type="button" onClick={() => pick(task)}>
          <TaskName task={task}/>
          <small>{[task.title !== task.name ? task.title : '',qualifiers.get(task.key) ?? (task.kind === 'task' ? '修订 '+task.revision : '仓库主线')].filter(Boolean).join(' · ')}</small>
        </button></li>)}
      </ul>
      {!matches.length && <p role="status">未找到匹配任务</p>}
    </div>}
  </div>
}
