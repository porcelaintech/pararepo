import { useMemo, useState } from 'react'
import { ChevronRight, CircleDot, FolderGit2 } from 'lucide-react'
import { BoardRow } from './components/DashboardRow'
import { DashboardDisclosure } from './components/DashboardDisclosure'
import { PhaseHeader, PhaseTrack } from './components/DashboardPhaseTrack'
import { Button } from './components/ui/button'
import { buildGlobalWorkbench, columns } from './global-workbench-data'
import type { Overview, PhaseMarker } from './overview'
import './global-workbench.css'

function TaskRail({title, detail, hint, markers, open}: {
  title: string; detail: string[]; hint?: string; markers: PhaseMarker[]; open: () => void
}) {
  return <BoardRow className="board-rail-row" aria-label={[title,...detail].join('，')} title={[title,...detail].join(' · ')} onClick={open}>
    <span className="board-work-name">
      <span className="board-text" title={title}>{title}</span>
      {hint && <small>{hint}</small>}
    </span>
    <PhaseTrack markers={markers}/>
  </BoardRow>
}

export function GlobalWorkbench({ data, selectRepo, openMatrix }: {
  data: Overview
  selectRepo: (id: string) => void
  openMatrix: (id: string) => void
}) {
  const [showAnswers, setShowAnswers] = useState(false)
  const [otherOpen, setOtherOpen] = useState(false)
  const { rows, running, executing, awaiting } = useMemo(() => buildGlobalWorkbench(data), [data])
  const filtering = showAnswers && awaiting > 0
  const visibleRows = rows.map(row => ({
    ...row,
    tasks: columns.flatMap(([id]) => row.cards[id]).filter(card => !card.live && (!filtering || card.needsAnswer)),
  })).filter(row => row.tasks.length)
  const otherCards = rows.flatMap(row => row.cards.other
    .filter(card => !filtering || card.needsAnswer)
    .map(card => ({...card, repo: card.repoContext ?? row.label})))
  const other = [...new Map(otherCards.map(card => [card.matrix.id, card])).values()]
  const live = filtering ? [] : running

  return <section className="global-workbench" aria-label="跨仓任务">
    <header className="board-panel-heading global-section-heading">
      <CircleDot size={16} aria-hidden="true"/>
      <h2>{filtering ? '待你确认' : executing === null ? '执行状态待核实' : '正在执行'}</h2>
      {awaiting > 0 && <Button variant="ghost" size="xs" className="ml-auto" data-attention={filtering ? undefined : true} aria-pressed={filtering}
        onClick={() => setShowAnswers(shown => !shown)}>{filtering ? '返回总览' : '等你确认 ' + awaiting}</Button>}
    </header>
    {!filtering && executing === 0 && <p className="board-quiet">当前没有任务在执行</p>}
    {(live.length > 0 || visibleRows.length > 0) && <div className="board-rail global-rail">
      <PhaseHeader/>
      {live.length > 0 && <ul className="global-running" aria-label="正在执行">{live.map(task => <li key={task.id}>
        <TaskRail title={task.title} detail={task.work.map(({repo,caption}) => repo + ' · ' + caption)}
          hint={[...new Set(task.work.map(({repo}) => repo))].join('、')} markers={task.work.map(({track}) => track)}
          open={() => openMatrix(task.id)}/>
      </li>)}</ul>}
      {visibleRows.map(row => <section className="global-lane" key={row.key} aria-label={row.label}>
        <header className="board-panel-heading global-section-heading">
          <FolderGit2 size={16} aria-hidden="true"/>
          <h2>{row.destination ? <button type="button" className="board-heading-toggle" onClick={() => selectRepo(row.destination!)}>
            <span className="board-text" title={row.label}>{row.label}</span><ChevronRight size={14} aria-hidden="true"/>
          </button> : row.label}</h2>
        </header>
        {row.tasks.map(card => <TaskRail key={card.matrix.id} title={card.title}
          detail={[card.caption,...(card.repoContext ? [card.repoContext] : [])]}
          hint={card.needsAnswer ? '等你确认' : card.position !== undefined ? '第 ' + card.position + ' 位' : undefined}
          markers={[card.track]} open={() => openMatrix(card.matrix.id)}/>)}
      </section>)}
    </div>}
    {other.length > 0 && <div className="global-other">
      <DashboardDisclosure label="其他待处理需求" open={filtering || otherOpen} onOpenChange={setOtherOpen}>
        {other.map(card => <BoardRow className="board-flat-row" key={card.matrix.id}
          aria-label={[card.title,card.repo,card.caption].join('，')} onClick={() => openMatrix(card.matrix.id)}>
          <span className="board-row-label"><span className="board-text" title={card.title}>{card.title}</span></span>
          <ChevronRight className="board-edge" size={14} aria-hidden="true"/>
        </BoardRow>)}
      </DashboardDisclosure>
    </div>}
  </section>
}
