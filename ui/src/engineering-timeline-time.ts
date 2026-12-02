import type { TimelineNode } from './lineage-timeline-model'

export type TimeRange = readonly [number, number]

type TimedNode = Pick<TimelineNode, 'start' | 'end' | 'open' | 'rawStage' | 'eventKind'>

function precedingIndex(values: readonly number[], value: number) {
  let low = 0, high = values.length - 1
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (values[middle] <= value) low = middle
    else high = middle
  }
  return low
}

function interpolate(from: readonly number[], to: readonly number[], value: number) {
  const i = precedingIndex(from, value)
  return to[i] + (value - from[i]) / (from[i + 1] - from[i]) * (to[i + 1] - to[i])
}

export function createEventClock(nodes: readonly TimedNode[], [start, end]: TimeRange) {
  const priorities = new Map<number, number>()
  function record(at: number, priority: number) {
    priorities.set(at, Math.max(priorities.get(at) ?? 0, priority))
  }
  for (const node of nodes) {
    const milestone = node.rawStage === 'accepted' || node.rawStage === 'conflict' ||
      node.rawStage === 'queue' || node.eventKind === 'claim.granted'
    record(node.start, milestone ? 2 : 1)
    if (!node.open) record(node.end, 1)
  }

  const events = [...priorities].sort(([a], [b]) => a - b)
  const boundaries = [...new Set([start, ...events.map(([at]) => at), end])].sort((a, b) => a - b)
  const eventGaps = events.slice(1).map(([at], i) => at - events[i][0]).sort((a, b) => a - b)
  const middle = Math.floor(eventGaps.length / 2)
  const typical = eventGaps.length % 2
    ? eventGaps[middle]
    : (eventGaps[middle - 1] + eventGaps[middle]) / 2 || end - start

  // Give very short recorded steps room and limit the space spent on quiet gaps.
  // Similar gaps retain their original proportions. The inverse uses the same knots.
  const units = [0]
  for (let i = 1; i < boundaries.length; i++) {
    const gap = boundaries[i] - boundaries[i - 1]
    units.push(units[i - 1] + Math.max(typical / 3, Math.min(gap, typical * 3)))
  }
  return {
    events, length: units.at(-1)!,
    position: (at: number) => interpolate(boundaries, units, at),
    time: (position: number) => interpolate(units, boundaries, position),
  }
}

export type TimelineProjection = ReturnType<typeof projectEventClock>
export function projectEventClock(clock: ReturnType<typeof createEventClock>, start: number, span: number, width: number) {
  const margin = 12
  const pixels = Math.max(1, width - 2 * margin) / span
  return {
    range: [clock.time(start), clock.time(start + span)] as TimeRange,
    x: (at: number) => margin + (clock.position(at) - start) * pixels,
    time: (x: number) => clock.time(start + (x - margin) / pixels),
  }
}

const clockLabel = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const preciseLabel = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
})

export function eventTicks(events: ReturnType<typeof createEventClock>['events'], projection: TimelineProjection, width: number) {
  const [start, end] = projection.range
  const candidates = events.filter(([at]) => at >= Math.ceil(start - .001) && at <= Math.floor(end + .001))
  const compact = width < 250
  const spacing = compact ? 60 : 96
  const occupied = new Map<number, number>()
  const selected: number[] = []
  const seconds = new Set<number>()
  for (const priority of [3, 2, 1]) {
    for (let i = 0; i < candidates.length; i++) {
      const [at, rank] = candidates[i]
      if ((i === 0 || i === candidates.length - 1 ? 3 : rank) !== priority) continue
      const second = Math.floor(at / 1000)
      if (compact && seconds.has(second)) continue
      const x = Math.max(spacing / 2, Math.min(width - spacing / 2, projection.x(at)))
      const bucket = Math.floor(x / spacing)
      const near = [bucket - 1, bucket, bucket + 1].some(k => Math.abs(x - (occupied.get(k) ?? Infinity)) < spacing)
      if (near) continue
      occupied.set(bucket, x)
      selected.push(at)
      seconds.add(second)
    }
  }
  selected.sort((a, b) => a - b)
  return selected.map((at, i) => {
    const second = Math.floor(at / 1000)
    const precise = [selected[i - 1], selected[i + 1]].some(other => Math.floor(other / 1000) === second)
    return {at, labelX: Math.max(spacing / 2, Math.min(width - spacing / 2, projection.x(at))), label: (precise ? preciseLabel : clockLabel).format(at)}
  })
}
