import type { TimelineNode } from './lineage-timeline-model'

export type TimelineRowLayout = { top:number; height:number; active:boolean; hasIntervals:boolean; hasPoints:boolean }
export type PlotPoint = {x:number; y:number}
export type PlotBounds = {left:number; top:number; width:number; height:number}
export type OccupiedBox = {left:number; right:number; top:number; bottom:number; key:string}

export function timelineRows(count:number, nodes:readonly Pick<TimelineNode,'row'|'start'|'end'>[], start:number, end:number, available:number, widthOf:(start:number, end:number)=>number, handoff?: readonly [number,number]): TimelineRowLayout[] {
  const rows = Array.from({length:count}, () => ({top:0,height:0,active:false,hasIntervals:false,hasPoints:false}))
  for (const node of nodes) {
    if (node.end < start || node.start > end) continue
    const row=rows[node.row]
    row.active=true
    if(widthOf(node.start,node.end)>=7) row.hasIntervals=true
    else row.hasPoints=true
  }
  // The stage axis has one shared row height, including quiet stages and
  // the acceptance endpoint. Small viewports scroll instead of hiding steps.
  const natural=Math.max(52,Math.floor(available/Math.max(1,count)))
  let height=natural
  if(handoff){
    const span=Math.abs(handoff[1]-handoff[0])+1
    height=Math.min(natural,Math.max(44,Math.floor((available-12)/span)))
  }
  rows.forEach((row,index)=>{row.top=index*height;row.height=height})
  return rows
}

function clamp(value:number, min:number, max:number){return Math.max(min,Math.min(value,max))}

// Fraction of the leader segment that falls inside a chart mark.
function crossing(point:PlotPoint, dx:number, dy:number, box:OccupiedBox) {
  let from=0,to=1
  for(const [origin,delta,min,max] of [[point.x,dx,box.left,box.right],[point.y,dy,box.top,box.bottom]]){
    if(!delta){if(origin<min||origin>max)return null;continue}
    const a=(min-origin)/delta,b=(max-origin)/delta
    from=Math.max(from,Math.min(a,b));to=Math.min(to,Math.max(a,b))
    if(to<from)return null
  }
  return {from,to}
}

export function nearbyHandoff(source:PlotPoint,target:PlotPoint,marks:readonly OccupiedBox[],sourceKey:string,targetKey:string) {
  const dx=target.x-source.x,dy=target.y-source.y
  return Math.hypot(dx,dy)<=72 && !marks.some(mark=>mark.key!==sourceKey&&mark.key!==targetKey&&crossing(source,dx,dy,mark))
}

export function detailPlacement(point:PlotPoint,bounds:PlotBounds,width:number,height:number,marks:readonly OccupiedBox[],selected:string) {
  const gap=14,inset=6
  const minX=bounds.left+inset,maxX=bounds.left+bounds.width-width-inset
  const minY=bounds.top+inset,maxY=bounds.top+bounds.height-height-inset
  const xs = new Set([point.x+gap, point.x-width-gap,point.x-width/2,minX,maxX].map(x=>clamp(x,minX,maxX)))
  const ys = new Set([point.y-height-gap,point.y+gap,point.y-height/2,minY,maxY].map(y=>clamp(y,minY,maxY)))
  let best
  for(const left of xs)for(const top of ys){
    const right=left+width,bottom=top+height
    const ex=clamp(point.x,left,right),ey=clamp(point.y,top,bottom),dx=ex-point.x,dy=ey-point.y
    const length=Math.hypot(dx,dy)
    let covered=0,overLine=0,exit=0
    for(const mark of marks){
      covered+=Math.max(0,Math.min(right+2,mark.right)-Math.max(left-2,mark.left))*
        Math.max(0,Math.min(bottom+2,mark.bottom)-Math.max(top-2,mark.top))
      const hit=crossing(point,dx,dy,mark)
      if(!hit)continue
      if(mark.key===selected)exit=Math.max(exit,hit.to)
      else overLine+=(hit.to-hit.from)*length
    }
    const score=covered+overLine*8+length+(length===0?1000:0)
    if(!best||score<best.score)best={score,left,top,ex,ey,sx:point.x+dx*exit,sy:point.y+dy*exit}
  }
  return best!
}
