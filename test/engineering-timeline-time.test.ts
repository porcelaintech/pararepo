import assert from 'node:assert/strict'
import test from 'node:test'
import {createEventClock, eventTicks, projectEventClock} from '../ui/src/engineering-timeline-time.ts'

const at = Date.parse('2026-11-29T07:13:20.393Z')
const stamp = (offset: number) => at + offset

test('one reversible event scale spreads short phases and compresses quiet gaps', () => {
  const nodes = [
    {start: stamp(0), end: stamp(0), rawStage:'origin', open:false},
    {start: stamp(510_719), end: stamp(535_076), rawStage:'verification', open:false},
    {start: stamp(535_166), end: stamp(549_314), rawStage:'queue', open:false},
    {start: stamp(537_066), end: stamp(549_314), rawStage:'queue', open:false},
    {start: stamp(550_465), end: stamp(587_189), rawStage:'integration', open:false},
    {start: stamp(587_771), end: stamp(587_771), rawStage:'accepted', open:false},
  ] as const
  const clock = createEventClock(nodes, [stamp(0), stamp(587_771)])
  const projection = projectEventClock(clock, 0, clock.length, 540)
  const {x} = projection
  assert.equal(clock.events.filter(([t]) => t === stamp(549_314)).length, 1)
  assert(x(nodes[2].end) - x(nodes[3].start) > 7)
  assert(x(nodes[3].start) - x(nodes[2].start) > 7)
  const quietWidth = x(nodes[1].start) - x(nodes[0].start)
  const verificationWidth = x(nodes[4].end) - x(nodes[4].start)
  assert(quietWidth / verificationWidth < 2)
  for (const time of [at, stamp(52_914), ...nodes.flatMap(node => [node.start, node.end])]) {
    assert(Math.abs(projection.time(x(time)) - time) < .001)
  }
  assert(clock.events.every(([time], i) => i === 0 || x(time) > x(clock.events[i-1][0])))
  const ticks = eventTicks(clock.events, projection, 540)
  assert(ticks.length >= 3)
  assert(ticks.every(({at: time, labelX}, i) => clock.events.some(([t]) => t === time) &&
    (!i || labelX - ticks[i-1].labelX >= 96)))
})

test('repeated times share one anchor and distinct subsecond ticks show milliseconds', () => {
  const nodes = [
    {start: at, end: at, rawStage:'origin', open:false},
    {start: at, end: stamp(120), rawStage:'verification', open:false},
    {start: stamp(120), end: stamp(900), rawStage:'queue', open:true},
  ] as const
  const clock = createEventClock(nodes, [at, stamp(900)])
  const projection = projectEventClock(clock, 0, clock.length, 1000)
  const ticks = eventTicks(clock.events, projection, 1000)
  assert.deepEqual(ticks.map(tick => tick.at), [at, stamp(120)])
  assert(ticks[0].label.endsWith('.393') && ticks[1].label.endsWith('.513'))
  const zoom = projectEventClock(clock, clock.position(at), clock.position(stamp(120)), 540)
  assert.equal(zoom.range[0], at)
  assert.equal(zoom.range[1], stamp(120))
})
