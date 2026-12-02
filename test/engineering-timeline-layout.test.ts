import assert from 'node:assert/strict'
import test from 'node:test'
import {detailPlacement,nearbyHandoff,timelineRows} from '../ui/src/engineering-timeline-layout.ts'

test('every stage has the same geometry including quiet rows and the endpoint',()=>{
  const rows=timelineRows(5,[{row:2,start:10,end:25},{row:2,start:20,end:20},{row:0,start:-100,end:-5}],0,60,280,(start,end)=>(end-start)*2)
  assert.equal(rows.length,5)
  assert.equal(rows[0].active,false)
  assert(rows[2].hasPoints&&rows[2].hasIntervals)
  assert(rows.every(row=>row.height===rows[2].height))
  for(let i=1;i<rows.length;i++)assert.equal(rows[i].top,rows[i-1].top+rows[i-1].height)
  assert.equal(rows.at(-1)!.height,56)
})

test('inspector leader starts on the selected band and avoids a neighboring task',()=>{
  const marks=[
    {key:'selected',left:160,right:240,top:90,bottom:110},
    {key:'other',left:250,right:450,top:10,bottom:200},
  ]
  const result=detailPlacement({x:200,y:100},{left:0,top:0,width:450,height:240},100,60,marks,'selected')
  assert(result.left+100<=250)
  assert(Math.abs(result.sx-160)<1e-8||Math.abs(result.sx-240)<1e-8||Math.abs(result.sy-90)<1e-8||Math.abs(result.sy-110)<1e-8)
})

test('paired handoff marks only draw a connector when close and unobstructed',()=>{
  const a={x:0,y:0},b={x:20,y:20},band={key:'source',left:1,top:1,right:10,bottom:10}
  assert(nearbyHandoff(a,b,[band],'source','target'))
  assert.equal(nearbyHandoff(a,b,[{...band,key:'another task'}],'source','target'),false)
  assert.equal(nearbyHandoff(a,{x:0,y:200},[],'source','target'),false)
})

test('handoff focus fits both stages on a narrow screen when the readable rows fit',()=>{
  const nodes=Array.from({length:9},(_,row)=>({row,start:10,end:row===8?10:35}))
  const rows=timelineRows(9,nodes,0,60,300,(start,end)=>(end-start)*3,[3,8])
  const occupied=rows[8].top+rows[8].height-rows[3].top
  assert(occupied<=300-12)
  assert(rows.every(row=>row.height===48))
  const short=timelineRows(9,nodes,0,60,180,(start,end)=>(end-start)*3,[3,8])
  assert(short.every(row=>row.height===44))
  assert(short.at(-1)!.top+short.at(-1)!.height>180)
})
