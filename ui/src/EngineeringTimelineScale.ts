import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { TimelineModel, TimelineNode } from './lineage-timeline-model'
import { createEventClock, eventTicks, projectEventClock, type TimeRange, type TimelineProjection } from './engineering-timeline-time'

export type { TimeRange }
const hour = 3_600_000
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

export function useElementSize<T extends HTMLElement>(ref: RefObject<T | null>) {
  const [size, setSize] = useState({width: 0, height: 0})
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const read = () => {
      const width = element.clientWidth, height = element.clientHeight
      setSize(prev => prev.width === width && prev.height === height ? prev : {width, height})
    }
    read()
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return size
}

type Lens = {center: number; duration: number; fitToViewport?:boolean}

function activityLens(nodes: readonly TimelineNode[]): Lens | null {
  const times = nodes.flatMap(n => n.open ? [n.start] : [n.start, n.end]).sort((a, b) => b - a)
  if (times.length === 0) return null
  const latest = times[0]
  let earliest = latest
  for (const at of times) {
    if (earliest - at > hour || latest - at > 8 * hour) break
    earliest = at
  }
  return {center: (latest + earliest) / 2, duration: Math.max(60_000, (latest - earliest) * 1.16)}
}

export function useTimelineScale(model: TimelineModel, ref: RefObject<HTMLDivElement | null>) {
  const size = useElementSize(ref)
  const gutter = Math.min(154, Math.max(112, Math.round(size.width * .14)))
  const lo = model.start, hi = Math.max(lo + 1, model.end)
  const clock = useMemo(() => createEventClock(model.nodes, [lo, hi]), [model.nodes, lo, hi])
  const total = clock.length
  function episodeDuration(episode: Lens) {
    const left = Math.max(lo, episode.center - episode.duration / 2)
    const right = Math.min(hi, episode.center + episode.duration / 2)
    return clock.position(right) - clock.position(left)
  }
  const [lens, setLens] = useState<Lens | null>(() => {
    const recent = hi - lo > 8 * hour ? activityLens(model.nodes) : null
    return recent && {...recent, duration: episodeDuration(recent)}
  })
  const viewportWidth = Math.max(1, size.width - gutter)
  const baseWidth = !lens || lens.fitToViewport ? Math.max(120, viewportWidth) : Math.max(760, viewportWidth)
  const [scroll, setScroll] = useState({x: 0, y: 0})
  const duration = Math.min(total, Math.max(1, lens?.duration ?? total))
  // Keep the native scroll surface bounded even when records span years and
  // the user is inspecting consecutive events only milliseconds apart.
  const span = Math.min(total, duration * 8)
  const start = clamp((lens ? clock.position(lens.center) : total / 2) - span / 2, 0, total - span)
  const width = Math.round(baseWidth * span / duration)
  const projection = useMemo(() => projectEventClock(clock, start, span, width), [clock, start, span, width])
  const ticks = useMemo(() => eventTicks(clock.events, projection, width), [clock.events, projection, width])
  const center = projection.time(scroll.x + viewportWidth / 2)

  const pendingCenter = useRef<number | undefined>(lens?.center)
  const opening = useRef(true)
  const aligning = useRef(false)
  // The domain may expand on pagination or polling. Keep the same time on
  // screen when this happens, unless an explicit locate/zoom took precedence.
  const previous = useRef<{projection: TimelineProjection; x: number; viewport: number} | null>(null)
  useLayoutEffect(() => {
    const v = ref.current
    if (!v || !size.width) return
    const old = previous.current
    let at = pendingCenter.current ?? (old && old.projection.time(old.x + old.viewport / 2))
    if (opening.current && at != null && viewportWidth < baseWidth) {
      // On a phone the readable-width drawing is wider than its viewport.
      // A center that shows two activity clusters on desktop can land wholly
      // in the quiet gap on mobile. Place the first view on a recorded event.
      const left = projection.time(projection.x(at) - viewportWidth / 2)
      const right = projection.time(projection.x(at) + viewportWidth / 2)
      if (!model.nodes.some(node => node.start <= right && node.end >= left))
        at = model.nodes.reduce((latest,node) => Math.max(latest,node.open ? node.start : node.end), lo)
    }
    const target = at == null ? v.scrollLeft : clamp(projection.x(at)-viewportWidth/2, 0, width-viewportWidth)
    const sheet = v.firstElementChild
    const apply = () => {
      // A tab can expose its viewport before the enlarged native scroll range
      // is laid out. An early write would be clamped to the previous surface.
      if (v.scrollWidth-v.clientWidth+1 < target && sheet) return false
      v.scrollLeft = target
      opening.current = false
      pendingCenter.current = undefined
      previous.current = {projection,x:v.scrollLeft,viewport:viewportWidth}
      setScroll({x:v.scrollLeft,y:v.scrollTop})
      aligning.current = false
      return true
    }
    aligning.current = true
    if (apply() || !sheet) return
    const observer = new ResizeObserver(() => {if(apply())observer.disconnect()})
    observer.observe(sheet)
    return () => {aligning.current=false; observer.disconnect()}
  }, [ref, lens, projection, viewportWidth, baseWidth, size.width, width, model.nodes, lo])

  function moveLens(next: Lens | null) {
    pendingCenter.current = next?.center ?? clock.time(total / 2)
    setLens(next)
  }
  function onScroll() {
    const v = ref.current
    if (!v) return
    const x = v.scrollLeft, y = v.scrollTop
    if (previous.current) previous.current.x = x
    setScroll({x, y})
    if (!aligning.current && lens && ((x < 2 && start > 0) || (x + viewportWidth >= width - 2 && start + span < total))) {
      moveLens({center: projection.time(x + viewportWidth / 2), duration})
    }
  }
  function zoom(factor: number, anchorAt?:number) {
    const next = clamp(duration * factor, Math.min(total, 10), total)
    moveLens(next >= total ? null : {center:anchorAt ?? center, duration: next})
  }
  function locate(node: TimelineNode, siblings: TimelineNode[]) {
    const latest = node.open ? node.start : node.end
    const task = activityLens(siblings)
    const limit = Math.max(60_000, Math.min(task?.duration ?? (hi - lo), Math.max((node.end - node.start) * 2, 2 * hour)))
    const at = (node.start + latest) / 2
    const showEpisode = task && viewportWidth >= baseWidth * .8 && Math.abs(at - task.center) <= limit / 2
    const target = showEpisode ? task.center : at
    const targetDuration = episodeDuration({center:target, duration:limit})
    if (at < projection.range[0] || at > projection.range[1] || duration > targetDuration * 1.5) {
      moveLens({center:target, duration:Math.min(total,targetDuration)})
    } else if (ref.current) {
      ref.current.scrollLeft = projection.x(at) - viewportWidth / 2
    }
  }
  function inspectInterval(begin: number, finish: number) {
    // At a narrow viewport the native sheet stays wide enough for readable
    // labels. Account for that ratio so both ends actually appear on screen.
    const episode=Math.max(10, (clock.position(finish) - clock.position(begin)) * 1.45)
    const nativeDuration=episode*Math.max(760,viewportWidth)/viewportWidth
    const fitToViewport=nativeDuration>total && viewportWidth<760
    moveLens({center:clock.time((clock.position(begin)+clock.position(finish))/2),duration:Math.min(total,fitToViewport?episode:nativeDuration),fitToViewport})
  }
  return {size, gutter, width, projection, ticks, scroll, viewportWidth, onScroll, locate,
    zoom, inspectInterval, overview:() => moveLens(null), canZoomIn: duration > 10, canZoomOut: duration < total,
    visibleRange:[Math.max(projection.range[0],projection.time(scroll.x)), Math.min(projection.range[1],projection.time(scroll.x+viewportWidth))] as TimeRange}
}
