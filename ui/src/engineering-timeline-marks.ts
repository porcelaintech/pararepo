type Measure = (text:string, size:number)=>number

function textMetrics(sample: Element) {
  const style = getComputedStyle(sample)
  const context = document.createElement('canvas').getContext('2d')
  const size = parseFloat(style.fontSize)
  if (context) context.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily
  const cache = new Map<string, number>()
  return {
    size, lineHeight: parseFloat(style.lineHeight) || size,
    width(text: string) {
      const cached = cache.get(text)
      if (cached !== undefined) return cached
      const width = context?.measureText(text).width ?? Array.from(text).length * size
      cache.set(text, width)
      return width
    },
  }
}

export type LabelMetrics = { name: ReturnType<typeof textMetrics>; meta: ReturnType<typeof textMetrics> }

export function watchTextMetrics(name:Element, meta:Element, change:(metrics:LabelMetrics)=>void) {
  const read=()=>change({name:textMetrics(name),meta:textMetrics(meta)})
  read()
  const observer=new ResizeObserver(read)
  observer.observe(name);observer.observe(meta)
  // Subset loading can change real task widths without resizing the probes.
  document.fonts.addEventListener('loadingdone',read)
  return ()=>{observer.disconnect();document.fonts.removeEventListener('loadingdone',read)}
}

export type Obstacle = {row:number; left:number; right:number; top:number; bottom:number}
type Mark = {key:string; row:number; task:string; x:number; y:number; name:string; family?:string; focused?:boolean; alternatives?:string[]; suffix:string; priority:number; eligible:boolean}
type Caption = {left:number; width:number; text:string}

export function fitName(name:string, space:number, size:number, measure:Measure) {
  if (measure(name,size)<=space) return name
  const chars=Array.from(name)
  // Keep the distinguishing object at the end as well as the beginning of a long title.
  const shorten=(count:number)=>{
    const prefix=Math.ceil(count*.4)
    let first=chars.slice(0,prefix).join(''), last=chars.slice(-(count-prefix)).join('')
    if (/[A-Za-z0-9]$/.test(first) && /[A-Za-z0-9]/.test(chars[prefix]??'')) first=first.replace(/(\s|^)[A-Za-z0-9]+$/,'')||first
    if (/^[A-Za-z0-9]/.test(last) && /[A-Za-z0-9]/.test(chars[chars.length-count+prefix-1]??'')) last=last.replace(/^[A-Za-z0-9]+\s+/,'')||last
    return first.trimEnd()+'…'+last.trimStart()
  }
  let low=0, high=chars.length-1
  while(low<high){
    const mid=Math.ceil((low+high)/2)
    if(measure(shorten(mid),size)<=space) low=mid
    else high=mid-1
  }
  return low>=3?shorten(low):''
}

export function arrangeMarkLabels(marks:Mark[],bands:Obstacle[],left:number,right:number,measure:Measure,font={size:11,lineHeight:17}) {
  const result=new Map<string,Caption>(), occupied=new Map<number,Obstacle[]>()
  function reserve(box:Obstacle){
    const row=occupied.get(box.row)
    if(row)row.push(box);else occupied.set(box.row,[box])
  }
  for(const b of bands)if(b.right>=left&&b.left<=right)reserve(b)
  const visible=marks.filter(m=>m.x>=left&&m.x<=right)
  for(const m of visible)reserve({row:m.row,left:m.x-7,right:m.x+7,top:m.y-7,bottom:m.y+7})
  // The selected event gets first choice of the vacant space. No label moves a time anchor.
  const named=new Set<string>(), rowCount=new Map<number,number>(), taskCount=new Map<string,number>()
  for(const m of visible.filter(m=>m.eligible).sort((a,b)=>b.priority-a.priority||a.x-b.x)){
    const key=JSON.stringify([m.task,m.row,m.family])
    if(named.has(key)||(rowCount.get(m.row)??0)>=2||!m.focused&&(taskCount.get(m.task)??0)>=(m.priority>=3?3:1))continue
    const blocks=(occupied.get(m.row)??[]).filter(b=>b.top<m.y+font.lineHeight/2+1&&b.bottom>m.y-font.lineHeight/2-1)
    const suffix=measure(m.suffix,font.size), pad=5
    let best:Caption|undefined
    for(const direction of [1,-1]){
      const edge=m.x+direction*9
      let end=direction>0?right-3:left+3
      for(const b of blocks){
        if(direction>0&&b.right>edge)end=Math.min(end,b.left-3)
        if(direction<0&&b.left<edge)end=Math.max(end,b.right+3)
      }
      const space=Math.min(153,(end-edge)*direction)-2*pad-suffix
      if(space<=0)continue
      const name=[m.name,...(m.alternatives??[])].find(candidate=>measure(candidate,font.size)<=space)
      if(!name)continue
      const text=name+m.suffix, width=measure(text,font.size)+2*pad
      if(width>space+suffix+2*pad+.01)continue
      if(!best||text.length>best.text.length)best={left:direction>0?edge:edge-width,width,text}
    }
    if(!best)continue
    result.set(m.key,best)
    reserve({row:m.row,left:best.left,right:best.left+best.width,top:m.y-font.lineHeight/2,bottom:m.y+font.lineHeight/2})
    named.add(key);rowCount.set(m.row,(rowCount.get(m.row)??0)+1);taskCount.set(m.task,(taskCount.get(m.task)??0)+1)
  }
  return result
}


// A short suffix is useful on a small bar only when it still identifies one
// task. Keep the source title untouched for inspection and keyboard users.
export function taskSuffixes(tasks:readonly {key:string;name:string;compactName?:string}[]) {
  const options=new Map<string,string[]>(), owners=new Map<string,Set<string>>()
  const words=typeof Intl.Segmenter==='function'?new Intl.Segmenter('zh-CN',{granularity:'word'}):null
  for(const task of tasks){
    const name=task.name.trim()
    const tail=name.match(/\p{Script=Han}+$/u)?.[0]??name.match(/[\p{L}\p{N}_-]+$/u)?.[0]
    const values:string[]=[]
    if(tail){
      if(words&&/^\p{Script=Han}+$/u.test(tail)){
        let suffix=''
        for(const {segment} of [...words.segment(tail)].reverse()){
          suffix=segment+suffix
          if(Array.from(suffix).length>4)break
          if(Array.from(suffix).length>=2)values.unshift(suffix)
        }
      }else values.push(tail)
    }
    const candidates=[...new Set([task.compactName,...values].filter((value):value is string=>!!value&&Array.from(value).length>=2))]
    options.set(task.key,candidates)
    for(const value of new Set([task.name,...candidates])){
      const ownersOf=owners.get(value)??new Set<string>()
      ownersOf.add(task.key);owners.set(value,ownersOf)
    }
  }
  for(const task of tasks)options.set(task.key,(options.get(task.key)??[]).filter(value=>value!==task.name&&owners.get(value)?.size===1))
  return options
}


type Handoff = { taskKey:string; round:number; restart:boolean; row:number; start:number; end:number }

export function sameRoundHandoff(previous:Handoff, next:Handoff) {
  return previous.taskKey===next.taskKey && previous.round===next.round && !next.restart &&
    previous.end<=next.start && previous.row<=next.row
}


// An unmeasured gap is a connector, never another occupied interval. Its
// horizontal leg stays on the previous phase until the recorded transition.
export function stairConnector(x1:number,y1:number,x2:number,y2:number,arrives:boolean) {
  if (x2<x1) return ''
  return 'M'+x1+' '+y1+(x2>x1?'H'+x2:'')+(arrives&&y2!==y1?'V'+y2:'')
}
