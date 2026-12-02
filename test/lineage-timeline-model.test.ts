import assert from 'node:assert/strict'
import test from 'node:test'
import { buildLineageTimeline, type EngineeringNode, type LineageTimelinePage } from '../ui/src/lineage-timeline-model.ts'
import type { Active, Batch } from '../ui/src/repository-lineage-graph.ts'

const at=(ms:number)=>new Date(ms).toISOString()
function task(matrixId:string,revision=1,title=matrixId): Active {
  return {matrixId,revision,title,origin:{kind:'unknown'},request:null}
}
function event(id:string, matrixId:string, from:number, to?:number, extra:Partial<EngineeringNode>={}): EngineeringNode {
  return {id,matrixId,revision:1,stage:'queue',action:'等待接收',at:at(from),...(to!==undefined&&{until:at(to)}),...extra}
}
function page(active:Active[],timeline?:EngineeringNode[],batches:Batch[]=[]):LineageTimelinePage {
  return {active,timeline,batches,observedAt:at(100)}
}

test('allocates only the overlap of true intervals and preserves each earlier section', () => {
  const events=[event('a','A',0,6),event('b','B',2,8),event('c','C',4,12)]
  const model=buildLineageTimeline([page(['C','A','B'].map(id=>task(id)),events)])
  const bands=(id:string)=>model.nodes.find(n=>n.key===id)!.pieces.map(p=>[p.start,p.end,p.top,p.height])
  assert.deepEqual(bands('a'),[[0,2,0,1],[2,4,.5,.5],[4,6,2/3,1/3]])
  assert.deepEqual(bands('b'),[[2,4,0,.5],[4,6,1/3,1/3],[6,8,.5,.5]])
  assert.deepEqual(bands('c'),[[4,6,0,1/3],[6,8,0,.5],[8,12,0,1]])
  assert.deepEqual([model.start,model.end],[0,12])
  assert.equal(model.tasks.every(t=>t.kind==='task'),true)
})

test('keeps separate attempts, links confirmed adjacent transitions, preserves simultaneous points and retries', () => {
  const model=buildLineageTimeline([page([task('A')],[
    event('first','A',1,7,{requestId:'first'}),
    event('withdrawn','A',7,undefined,{requestId:'first',sequence:2,action:'撤回送验'}),
    event('second','A',7,9,{requestId:'second',sequence:3}),
    event('conflict','A',9,15,{requestId:'second',stage:'conflict'}),
    event('resolved','A',15,undefined,{requestId:'second',stage:'conflict',sequence:5}),
    event('waiting-again','A',15,19,{requestId:'second',sequence:6}),
    event('next-observation','A',24,undefined,{requestId:'second',stage:'accepted'}),
  ])])
  const get=(key:string)=>model.nodes.find(n=>n.key===key)!
  assert.equal(get('second').previousKey,undefined)
  assert.equal(get('withdrawn').previousKey,'first')
  assert.equal(get('conflict').previousKey,'second')
  assert.equal(get('resolved').previousKey,'conflict')
  assert.equal(get('waiting-again').previousKey,'resolved')
  assert.equal(get('next-observation').previousKey,'waiting-again')
  assert.deepEqual(get('withdrawn').pieces,[])
  assert.deepEqual([get('waiting-again').start,get('waiting-again').end],[15,19])
})

test('does not give multiple simultaneous attempts more row space than another task', () => {
  const model=buildLineageTimeline([page([task('A'),task('B')],[
    event('old','A',0,10),event('new','A',0,10),event('peer','B',0,10),
    event('q1','A',4),event('q2','B',4),
  ])])
  const p=(id:string)=>model.nodes.find(n=>n.key===id)!
  assert.deepEqual([p('new').pieces[0].height,p('old').pieces[0].height,p('peer').pieces[0].height],[.25,.25,.5])
  assert.deepEqual([p('q1').pointY,p('q2').pointY],[.25,.75])
  assert.equal(p('peer').pieces.length,1)
})

test('uses the newest observation for ongoing work, preserves missing evidence and scope in paged history', () => {
  const row=task('work',2,'工作台 · 历史分页')
  const ongoing=event('waiting','work',25,undefined,{revision:2,ongoing:true})
  const latest=page([row],[ongoing])
  const stale={...latest,observedAt:at(70)}
  const old=task('work',1,'第一版标题')
  const model=buildLineageTimeline([latest,stale,page([old],[
    event('previous','work',5),event('future','work',7,3),event('bad','work',2,undefined,{at:'unknown'}),
  ])])
  const current=model.tasks.find(t=>t.revision===2)!
  assert.equal(current.title,'工作台 · 历史分页')
  assert.equal(current.module,'工作台');assert.equal(current.name,'历史分页')
  assert.equal(current.colorIndex,model.tasks.find(t=>t.revision===1)!.colorIndex)
  const waiting=model.nodes.find(n=>n.key==='waiting')!
  assert.deepEqual([waiting.open,waiting.end],[true,100]);assert.equal(model.nodes.length,3)
  assert.deepEqual(model.nodes.find(n=>n.key==='future')!.pieces,[])
})

test('old peers retain exact receipt points and distinguish registration and external updates', () => {
  const member={...task('card'),requestId:'r',candidateOid:'candidate',resolutionOid:'resolved',integrationEvidenceId:'proof'}
  const batch:Batch={seq:25,at:at(80),previous:'old',head:'result',kind:'batch',members:[member]}
  const initial:Batch={seq:2,at:at(2),previous:null,head:'first',kind:'initial',members:[]}
  const external:Batch={seq:20,at:at(60),previous:'first',head:'old',kind:'external',members:[],externalEvidenceId:'verified'}
  const inputs=page([],undefined,[batch,external,initial])
  const model=buildLineageTimeline([inputs,inputs],'仓库')
  assert.equal(model.tasks.length,3);assert.equal(model.nodes.length,3)
  assert.equal(model.nodes.every(n=>n.pieces.length===0 && n.start===n.end),true)
  assert.deepEqual(model.nodes.map(n=>n.batchSeq),[2,20,25])
  assert.equal(model.nodes[2].facts.some(f=>f.value==='proof'),true)
  assert.equal(model.tasks.filter(t=>t.kind==='repository').length,2)
  const current=buildLineageTimeline([{...inputs,timeline:[
    event('accepted','card',80,undefined,{stage:'accepted',requestId:'r',acceptedOid:'result'}),
  ]}])
  assert.equal(current.nodes.length,3)
  assert.equal(current.nodes.find(n=>n.key==='accepted')?.batchSeq,25)
})

test('places a baseline refresh before the new wait when both originate from the same ledger event', () => {
  const model=buildLineageTimeline([page([task('changes')],[
    event('queued','changes',0,8,{requestId:'r',sequence:9}),
    event('waiting','changes',8,13,{requestId:'r',sequence:11}),
    event('refresh','changes',8,undefined,{requestId:'r',sequence:11,stage:'baseline'}),
  ])])
  assert.equal(model.nodes.find(n=>n.key==='refresh')?.previousKey,'queued')
  assert.equal(model.nodes.find(n=>n.key==='waiting')?.previousKey,'refresh')
})

test('joins recorded origins and base refreshes to one earlier reception with all co-received members', () => {
  const firstHead='a'.repeat(40), finalHead='b'.repeat(40)
  const build=(id:string,req:string,base:string)=>({...task(id),requestId:req,
    origin:{kind:'commit' as const,oid:base},candidateOid:id,integrationEvidenceId:'proof'})
  const upstream:Batch={seq:3,at:at(4),kind:'batch',head:firstHead,previous:null,members:[build('界面','r1',firstHead),build('排版','r2',firstHead)]}
  const destination:Batch={seq:7,at:at(12),kind:'batch',head:finalHead,previous:firstHead,members:[build('卡片','r3',firstHead)]}
  const history=[event('base','卡片',6,undefined,{stage:'baseline',baseOid:firstHead}),
    event('invalid','卡片',7,undefined,{stage:'baseline',baseOid:firstHead.slice(0,9)}),
    event('future','卡片',2,undefined,{stage:'baseline',baseOid:firstHead})]
  const current=page([],history,[destination])
  assert.equal(buildLineageTimeline([current]).nodes.some(n=>n.sourceReceipt),false)
  const model=buildLineageTimeline([current,page([],undefined,[upstream])])
  const reference=model.nodes.find(n=>n.key==='base')!.sourceReceipt
  assert.equal(reference?.label,'界面、排版')
  assert.equal(reference?.relation,'baseline')
  assert.deepEqual(reference?.nodeKeys,model.nodes.filter(n=>n.batchSeq===3).map(n=>n.key))
  assert.equal(model.nodes.find(n=>n.batchSeq===7)?.sourceReceipt?.relation,'origin')
  assert.equal(model.nodes.some(n=>n.batchSeq===3&&n.sourceReceipt),false)
  assert.equal(model.nodes.find(n=>n.key==='invalid')?.sourceReceipt,undefined)
  assert.equal(model.nodes.find(n=>n.key==='future')?.sourceReceipt,undefined)
  const repeated={...upstream,seq:2,at:at(1),kind:'external' as const,members:[]}
  const ambiguous=buildLineageTimeline([current,page([],undefined,[upstream,repeated])])
  assert.equal(ambiguous.nodes.find(n=>n.key==='base')?.sourceReceipt,undefined)
})

test('avoids color collisions and keeps old slots across revision, page and polling order changes', () => {
  const source=(ids:string[])=>page(ids.map(id=>task(id)),ids.map(id=>event(id,id,1,5)))
  const cache=new Map<string,number>(), first=source(['A','I','old','same','other'])
  const initial=buildLineageTimeline([first],'repo',cache)
  const oldColors=new Map(initial.tasks.map(t=>[t.matrixId,t.colorIndex]))
  assert.equal(new Set(oldColors.values()).size,5)
  const second=buildLineageTimeline([source(['Z','next','newest','A']),first],'repo',cache)
  assert.equal(new Set(second.tasks.map(t=>t.colorIndex)).size,8)
  for(const task of second.tasks) if(oldColors.has(task.matrixId)) assert.equal(task.colorIndex,oldColors.get(task.matrixId))
  const revision=buildLineageTimeline([page([task('A',2)],[event('A2','A',10,20,{revision:2})])],'repo',cache)
  assert.equal(revision.tasks[0].colorIndex,oldColors.get('A'))
})

test('uses explicit module and display name while retaining full searchable titles in a shared module', () => {
  const cards={...task('cards',2,'界面 · 统一工作台详情与操作居中单层卡片'),module:'工作台',displayName:'详情卡片'}
  const history={...task('pages',3,'用分页控件替换历史需求列表'),module:'工作台',displayName:'历史需求分页'}
  const model=buildLineageTimeline([page([cards,history],[
    event('card-inbox','cards',0,6,{revision:2}),event('pages-inbox','pages',4,8,{revision:3}),
  ])])
  assert.deepEqual(model.tasks.map(t=>[t.module,t.name,t.title]),[
    ['工作台','详情卡片',cards.title],['工作台','历史需求分页',history.title],
  ])
})

test('applies configured palette slots before automatic colors and preserves unconflicted assignments', () => {
  const colors=new Map<string,number>(), old=task('existing');
  const first=buildLineageTimeline([page([old],[event('older','existing',1,8)])],'repo',colors);
  const reserved=first.tasks[0].colorIndex;
  const named={...task('named'),displayName:'Feature',compactName:'Item',colorIndex:reserved};
  const all=page([named,old],[event('newer','named',2,6),event('older','existing',1,8)]);
  const next=buildLineageTimeline([all],'repo',colors);
  assert.equal(next.tasks.find(t=>t.matrixId==='named')!.colorIndex,reserved);
  assert.equal(next.tasks.find(t=>t.matrixId==='named')!.compactName,'Item');
  const free=next.tasks.find(t=>t.matrixId==='existing')!.colorIndex;
  assert.notEqual(free,reserved);
  assert.equal(buildLineageTimeline([all],'repo',colors).tasks.find(t=>t.matrixId==='existing')!.colorIndex,free);
});

test('keeps queue preparation and conflict recovery as substages of their common engineering steps', () => {
  const item=(key:string,t:number,stage:EngineeringNode['stage'],eventKind:string,end?:number)=>
    event(key,'card',t,end,{stage,eventKind,action:'localized action',requestId:'card-attempt'})
  const timeline=[
    item('sent',1,'queue','request.queued',3),item('claimed',3,'merge','claim.granted'),
    item('released',5,'queue','claim.released',7),item('baseline',7,'baseline','request.base_refreshed'),
    item('continued',7,'queue','request.base_refreshed',12),item('taken',12,'merge','claim.granted'),
    item('blocked',14,'conflict','request.conflict_blocked',19),item('resolved',19,'conflict','request.conflict_resolved'),
    item('waiting-again',19,'queue','request.conflict_resolved',23),item('reclaimed',23,'merge','claim.granted'),
    item('verified',24,'integration','',26),item('writing',26,'publication','publication.reserved',31),
    item('receipt',31,'receipt','request.accepted'),item('accepted',32,'accepted',''),
  ]
  const model=buildLineageTimeline([page([task('card')],timeline)])
  const key=(id:string)=>model.rows[model.nodes.find(n=>n.key===id)!.row].key
  for (const id of ['sent','released','baseline','continued']) assert.equal(key(id),'queue',id)
  for (const id of ['claimed','taken','blocked','resolved','waiting-again','reclaimed']) assert.equal(key(id),'merge',id)
  assert.equal(model.nodes.find(n=>n.key==='released')!.restart,true)
  assert.equal(model.nodes.find(n=>n.key==='released')!.restartFrom?.nodeKey,'claimed')
  const refresh=model.nodes.find(n=>n.key==='baseline')!
  assert.deepEqual([refresh.rawStage,refresh.label,refresh.start,refresh.end],['baseline','localized action',7,7])
  for(const n of model.nodes){
    const prior=model.nodes.find(p=>p.key===n.previousKey)
    if(prior)assert(prior.row<=n.row)
  }
})

test('starts a separate round for a genuine backward transition and for a distinct submission attempt', () => {
  const timeline=[
    event('original','card',0,2,{requestId:'orig'}),
    event('withdrawn','card',2,undefined,{requestId:'orig',eventKind:'request.withdrawn'}),
    event('resent','card',3,4,{requestId:'next'}),
    event('verified','card',4,6,{requestId:'next',stage:'integration'}),
    event('reserved','card',6,9,{requestId:'next',stage:'publication'}),
    event('requeue','card',9,11,{requestId:'next',stage:'queue',eventKind:'claim.released',previousId:'reserved'}),
    event('retry','card',11,12,{requestId:'next',stage:'merge'}),
    event('received','card',13,undefined,{requestId:'next',stage:'receipt'}),
  ]
  const model=buildLineageTimeline([page([task('card')],timeline)])
  const get=(key:string)=>model.nodes.find(n=>n.key===key)!
  assert.deepEqual([get('original').round,get('original').restart],[1,false])
  assert.deepEqual([get('resent').round,get('resent').restart,get('resent').previousKey],[2,true,undefined])
  assert.deepEqual([get('requeue').round,get('requeue').restart,get('requeue').previousKey],[3,true,undefined])
  assert.equal(model.rows[get('requeue').row].key,'queue')
  assert.equal(get('retry').previousKey,'requeue')
  assert.equal(get('received').round,3)
})

test('shows a verified Figma sync as one forward path, and identifies unknown preceding or intermediate records', () => {
  const full=task('figma',4,'同步工作台全部界面状态到唯一权威 Figma 页面')
  const times:[EngineeringNode['stage'],number,number|undefined,string][]=[
    ['origin',0,undefined,'matrix.revised'],['candidate',1,undefined,'source.fixed'],
    ['verification',2,3,''],['queue',3,6,'request.queued'],['baseline',6,undefined,'request.base_refreshed'],
    ['queue',6,8,'request.base_refreshed'],['merge',8,undefined,'claim.granted'],
    ['integration',9,10,''],['publication',11,12,'publication.reserved'],['receipt',12,undefined,'request.accepted'],['accepted',12,undefined,''],
  ]
  const input=times.map(([stage,from,until,eventKind],i)=> event('step'+i,'figma',from,until,{
    stage,eventKind,revision:4,requestId:i<2?undefined:'attempt',previousId:i>0 && i<3 ? 'step'+(i-1):undefined,
    sequence:i===5?4:i,action:'recorded '+eventKind,
  }))
  const model=buildLineageTimeline([page([full],input)])
  assert.equal(model.rows.length,9)
  assert.equal(model.nodes.filter(n=>n.firstRecorded).length,1)
  assert.equal(model.nodes.find(n=>n.key==='step10')?.lastRecorded,true)
  assert.deepEqual(model.nodes.map(n=>model.rows[n.row].key),['origin','candidate','verification','queue','queue','queue','merge','integration','publication','receipt','accepted'])
  assert(model.nodes.every(n=>n.round===1 && !n.restart && !n.transition))
  for(let i=1;i<input.length;i++)assert.equal(model.nodes.find(n=>n.key==='step'+i)?.previousKey,'step'+(i-1))
  const sparse=buildLineageTimeline([page([full],[input[3],input[10]])])
  assert.equal(sparse.nodes[0].firstRecorded,true)
  assert.equal(sparse.nodes[1].lastRecorded,true)
  assert.deepEqual(sparse.nodes[1].transition,{fromKey:'step3',skippedStages:sparse.rows.slice(4,8).map(row=>row.label)})
})

test('stops a withdrawn request, never drawing a completion or continuation across requests or revisions', () => {
  const model=buildLineageTimeline([page([task('x'),task('x',2)],[
    event('queued','x',0,2,{requestId:'first'}),event('withdraw','x',2,undefined,{requestId:'first',eventKind:'request.withdrawn'}),
    event('new','x',3,undefined,{revision:2,requestId:'second',previousId:'withdraw',ongoing:true}),
  ])])
  const [first,withdraw,resubmit]=model.nodes
  assert.equal(first.firstRecorded,true);assert.equal(withdraw.lastRecorded,true)
  assert.equal(withdraw.eventKind,'request.withdrawn');assert.equal(withdraw.end,2)
  assert.equal(resubmit.firstRecorded,true);assert.equal(resubmit.lastRecorded,true);assert.equal(resubmit.open,true)
  assert.equal(resubmit.round,1);assert.equal(resubmit.previousKey,undefined)
  assert.equal(model.nodes.some(n=>n.rawStage==='accepted'),false)
})

test('records chronology from revision to the first observed Figma verification without inventing the missing candidate step', () => {
  const t={...task('figma',4,'界面同步'),origin:{kind:'commit' as const,oid:'a'.repeat(40)}}
  const registration=event('registered',t.matrixId,100,undefined,{revision:4,stage:'origin',eventKind:'matrix.revised',sequence:1886,action:'修订需求'})
  const verification=event('fork-proof',t.matrixId,150,170,{revision:4,stage:'verification',requestId:'r'})
  const model=buildLineageTimeline([page([t],[verification,registration])])
  const first=model.nodes[1]
  assert.equal(first.chronologyFrom,registration.id);assert.equal(first.previousKey,undefined)
  assert.deepEqual(first.transition?.skippedStages,['固定送验提交'])
  assert.equal(model.nodes[0].sequence,1886)
  assert(model.nodes[0].facts.some(f=>f.label==='任务起点' && f.value===t.origin.oid))
  assert.equal(model.nodes[0].pieces.length,0)
  const concurrent=buildLineageTimeline([page([t],[registration,verification,{...verification,id:'peer-proof',requestId:'other'}])])
  assert.equal(concurrent.nodes.some(n=>n.chronologyFrom),false)
})
