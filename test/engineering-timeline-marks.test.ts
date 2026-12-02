import assert from 'node:assert/strict'
import test from 'node:test'
import { arrangeMarkLabels, fitName, taskSuffixes, sameRoundHandoff, stairConnector } from '../ui/src/engineering-timeline-marks.ts'

const measure=(s:string,size:number)=>Array.from(s).length*size
const mark=(key:string,x:number,priority=1)=>({key,row:0,task:'card',x,y:12,name:'单层卡片',suffix:'',priority,eligible:true})

test('long chart labels preserve both ends and offer only distinctive source words',()=>{
  const title='统一工作台详情与操作居中单层卡片'
  const shortened=fitName(title,88,11,measure)
  assert.ok(shortened.startsWith('统一') && shortened.endsWith('单层卡片'))
  assert.ok(measure(shortened,11)<=88)
  assert.equal(fitName(title,25,11,measure),'')
  const aliases=taskSuffixes([
    {key:'first', name:title},
    {key:'second', name:'调整工作台侧边卡片'},
    {key:'figma', name:'同步 Figma 设计稿'},
  ])
  assert.ok(aliases.get('first')?.includes('单层卡片'))
  assert.ok(!aliases.get('first')?.includes('卡片'))
  assert.deepEqual(aliases.get('second'),['侧边卡片'])
  assert.deepEqual(aliases.get('figma'),['设计稿'])
})

test('captions reserve their actual row space and the selected point wins',()=>{
  const points=[mark('first',10),mark('chosen',94,5),mark('offscreen',210,5),{...mark('other',113),task:'other'}]
  const labels=arrangeMarkLabels(points,[{row:0,left:128,right:160,top:1,bottom:24}],0,180,measure)
  assert.deepEqual([...labels.keys()],['chosen'])
  const caption=labels.get('chosen')!
  assert.ok(caption.left>=17 && caption.left+caption.width<=94-8)
  assert.equal(caption.text,'单层卡片')
})

test('a short point rail may use the horizontal time occupied by a band below it',()=>{
  const points=[mark('event',10),{...mark('next',91),task:'neighbor'}]
  const labels=arrangeMarkLabels(points,[{row:0,left:2,right:72,top:23,bottom:60}],0,130,measure)
  assert.equal(labels.get('event')?.text,'单层卡片')
  const blocked=arrangeMarkLabels(points,[{row:0,left:2,right:72,top:8,bottom:55}],0,130,measure)
  assert.equal(blocked.has('event'),false)
})

test('dense points retain a bounded reading budget and offscreen events take no slots',()=>{
  const points=Array.from({length:8},(_,i)=>({...mark('ev'+i,70+i*90),row:i,task:'one',priority:4}))
  points.push({...mark('off',10,5),row:4,task:'one'})
  const labels=arrangeMarkLabels(points,[],66,840,measure)
  assert.equal(labels.size,3)
  assert.equal(labels.has('off'),false)
})

test('a crowded point uses its verified compact task label before falling back to the bare time mark',()=>{
  const selected={...mark('candidate',14),name:'接收方领取集成请求',alternatives:['详情卡片','卡片'],priority:5}
  const tags=arrangeMarkLabels([selected],[],0,62,measure)
  assert.equal(tags.get('candidate')?.text,'卡片')
  assert.equal(arrangeMarkLabels([{...selected,alternatives:[]}],[],0,62,measure).size,0)
})

test('same-round handoffs move forward in time and stay on the same or a lower row',()=>{
  const a={taskKey:'card',start:100,end:200,row:3,round:1,restart:false}
  const b={...a,start:200,end:250}
  assert(sameRoundHandoff(a,b))
  assert(sameRoundHandoff(a,{...b,row:6}))
  assert(!sameRoundHandoff(a,{...b,row:2}))
  assert(!sameRoundHandoff(a,{...b,round:2}))
  assert(!sameRoundHandoff(a,{...b,restart:true}))
  assert(!sameRoundHandoff(a,{...b,taskKey:'history'}))
  assert(!sameRoundHandoff(a,{...b,start:190}))
})

test('an inline baseline change and a new round can both be named on one task row',()=>{
  const labels=arrangeMarkLabels([
    {...mark('base',16,5),name:'更新基线',family:'baseline'},
    {...mark('start',125,5),name:'第 2 轮',family:'restart2'},
  ],[],0,250,measure)
  assert.equal(labels.get('base')?.text,'更新基线')
  assert.equal(labels.get('start')?.text,'第 2 轮')
})

test('the step changes rows exactly at the later event, including when clipped by the time window',()=>{
  assert.equal(stairConnector(10,20,90,64,true),'M10 20H90V64')
  assert.equal(stairConnector(10,20,80,64,false),'M10 20H80')
  assert.equal(stairConnector(90,20,90,64,true),'M90 20V64')
  assert.equal(stairConnector(10,20,90,20,true),'M10 20H90')
  assert.equal(stairConnector(90,20,10,64,true),'')
})

test('a selected task can label its recorded events on all nine main phases',()=>{
  const points=Array.from({length:9},(_,i)=>({...mark('stage'+i,45+i*4,4),row:i,focused:true}))
  assert.equal(arrangeMarkLabels(points,[],0,200,measure).size,9)
})
