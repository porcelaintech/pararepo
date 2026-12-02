import type { EngineeringHistory } from './store.ts';
import { readLineageVerification } from './lineage-verification.ts';

type Stage = 'origin' | 'candidate' | 'verification' | 'queue' | 'baseline' | 'merge' | 'conflict' | 'integration' | 'publication' | 'receipt' | 'accepted';
type Identity = { matrixId: string; revision: number };
type Attempt = EngineeringHistory['attempts'][number];
type AttemptEvent = EngineeringHistory['events'][number];
type Member = Identity & { requestId: string; candidateOid: string; integrationEvidenceId: string };
type Batch = { seq: number; at: string; head: string; previous: string | null; members: Member[] };
type Evidence = { candidateOid?: string; baseOid?: string; previousOid?: string; resolutionOid?: string; acceptedOid?: string; evidenceId?: string };
export type EngineeringNode = Evidence & Identity & {
  id: string; requestId?: string; stage: Stage; action: string; at: string; until?: string; ongoing?: boolean; sequence?: number; previousId?: string; eventKind?: string;
};
export function engineeringNodes(home: string,repoId: string,history: EngineeringHistory,batches: Batch[],active: Identity[],observedAt: string): EngineeringNode[] {
  const result: EngineeringNode[] = [];
  const byRequest = new Map(history.attempts.map(q=>[q.requestId,q]));
  const windows = new Map<string,EngineeringNode>();
  const activeKeys = new Set(active.map(t=>JSON.stringify([t.matrixId,t.revision])));
  const accepted = new Map(batches.flatMap(batch=>batch.members.map(member=>[member.requestId,{batch,member}] as const)));
  const proofCache = new Map<string,ReturnType<typeof readLineageVerification>>();
  const emittedProofs = new Set<string>();
  const origins = new Map<string,EngineeringNode>();
  const candidates = new Map<string,EngineeringNode>();
  const firstQueues = new Map<string,EngineeringNode>();
  function add(q: Identity & {requestId?:string},stage: Stage,action: string,at: string,fields: Evidence={},sequence?: number) {
    const id = JSON.stringify([q.matrixId,q.revision,q.requestId??null,stage,sequence??fields.evidenceId]);
    const n: EngineeringNode = {id,matrixId:q.matrixId,revision:q.revision,...(q.requestId&&{requestId:q.requestId}),stage,action,at,...fields,...(sequence!==undefined&&{sequence})};
    result.push(n);
    return n;
  }
  function proof(q: Attempt,kind:'fork'|'integration',key: string,source: string) {
    const cacheKey=JSON.stringify([kind,key,repoId,source]);
    if (!proofCache.has(cacheKey)) proofCache.set(cacheKey,readLineageVerification(home,key,kind,repoId,source));
    const timing=proofCache.get(cacheKey);
    const occurrence=JSON.stringify([q.matrixId,q.revision,cacheKey]);
    // A retried request can reference a previously sealed verification. Draw the
    // recorded execution once per requirement revision, even when it was reused.
    if (!timing || emittedProofs.has(occurrence)) return;
    emittedProofs.add(occurrence);
    const n=add(q,kind==='fork'?'verification':'integration',kind==='fork'?'验证送验提交':'验证集成结果',timing.at,
      kind==='fork'?{candidateOid:source,evidenceId:key}:{acceptedOid:source,evidenceId:key});
    n.until=timing.until;
    return n;
  }
  function finish(id:string,at:string) {
    const old=windows.get(id);
    if (old && Date.parse(old.at)<Date.parse(at)) old.until=at;
    windows.delete(id);
  }
  for(const m of history.milestones){
    const data=JSON.parse(m.body);
    const taskKey=JSON.stringify([m.matrixId,m.revision]);
    if(m.event==='matrix.created' || m.event==='matrix.revised'){
      const node=add(m,'origin',m.event==='matrix.created'?'登记需求':'修订需求',m.at,{},m.seq);
      node.eventKind=m.event;
      origins.set(taskKey,node);
    }else if(m.event==='source.bound'){
      const node=add(m,'origin','绑定任务源码起点',m.at,typeof data.base==='string'?{baseOid:data.base}:{},m.seq);
      node.eventKind=m.event;
      const registered=origins.get(taskKey);
      if(registered && registered.at<=node.at)node.previousId=registered.id;
      origins.set(taskKey,node);
    }else{
      const node=add(m,'candidate','固定送验提交',m.at,{candidateOid:data.candidate},m.seq);
      node.eventKind=m.event;
      const origin=origins.get(taskKey);
      if(origin && origin.at<=node.at) node.previousId=origin.id;
      candidates.set(JSON.stringify([m.matrixId,m.revision,data.candidate]),node);
    }
  }
  const blockedReleases=new Set<number>();
  const preceding=new Map<string,AttemptEvent>();
  for(const event of history.events){
    const prior=preceding.get(event.requestId);
    if(event.event==='request.conflict_blocked' && prior?.event==='claim.released') blockedReleases.add(prior.seq);
    preceding.set(event.requestId,event);
  }
  for(const e of history.events){
    const q=byRequest.get(e.requestId);
    if(!q)continue;
    const data=JSON.parse(e.body),id=q.requestId;
    const point=(s: Stage,a: string,fields: Evidence={})=>{
      const node=add(q,s,a,e.at,fields,e.seq);
      node.eventKind=e.event;
      return node;
    };
    const start=(s: Stage,a: string,fields: Evidence={})=>windows.set(id,point(s,a,fields));
    switch(e.event){
      case 'request.queued':
        start('queue','送验入队，等待接收',{candidateOid:q.candidateOid,evidenceId:q.evidenceId,...(data.base&&{baseOid:data.base})});
        firstQueues.set(id,windows.get(id)!);
        break;
      case 'request.withdrawn':
      case 'request.replaced':
        finish(id,e.at);point('queue',e.event==='request.withdrawn'?'撤回本次送验':'替换本次送验',{candidateOid:q.candidateOid});break;
      case 'claim.granted':
        finish(id,e.at);point('merge','接收方领取集成请求',{candidateOid:q.candidateOid});break;
      case 'claim.released':
        finish(id,e.at);
        // A confirmed conflict is recorded together with release and is a blocked state, not a requeue.
        if(!blockedReleases.has(e.seq)) start('queue','释放接收席位，重新等待');
        break;
      case 'request.base_refreshed':
        finish(id,e.at);
        point('baseline','更新接收基线',{...(data.previousBase&&{previousOid:data.previousBase}),...(data.base&&{baseOid:data.base})});
        start('queue','更新基线后等待接收');break;
      case 'request.conflict_blocked':
        finish(id,e.at);start('conflict','集成因合并冲突受阻',{candidateOid:q.candidateOid,...(data.base&&{baseOid:data.base})});break;
      case 'request.conflict_resolved':
        finish(id,e.at);point('conflict','登记冲突解决提交',{resolutionOid:data.resolution});
        start('queue','冲突解决后等待接收',{resolutionOid:data.resolution});break;
      case 'publication.reserved':
        finish(id,e.at);start('publication','取得主线写入权，等待接收回执');break;
      case 'request.accepted': {
        finish(id,e.at);
        const record=accepted.get(id);
        if(record && record.batch.head===data.source && record.member.integrationEvidenceId===data.evidenceId)
          point('receipt','登记仓库接收回执',{acceptedOid:data.source,evidenceId:data.evidenceId});
        break;
      }
    }
  }
  for(const [id,n] of windows){
    const q=byRequest.get(id)!;
    if(activeKeys.has(JSON.stringify([q.matrixId,q.revision])) && Date.parse(n.at)<=Date.parse(observedAt) &&
      ((n.stage==='queue'&&q.state==='queued')||(n.stage==='conflict'&&q.state==='blocked')||(n.stage==='publication'&&q.state==='claimed'))){
      n.ongoing=true;
    }
  }
  for(const q of history.attempts){
    const verified=proof(q,'fork',q.evidenceId,q.candidateOid);
    const key=JSON.stringify([q.matrixId,q.revision,q.candidateOid]);
    const fixed=candidates.get(key),first=verified??firstQueues.get(q.requestId);
    if(fixed && first && fixed.at<=first.at){
      first.previousId=fixed.id;
      candidates.delete(key);
    }
    const record=accepted.get(q.requestId);
    if(!record)continue;
    const {batch,member}=record;
    proof(q,'integration',member.integrationEvidenceId,batch.head);
    add(q,'accepted','仓库已接收',batch.at,{candidateOid:q.candidateOid,acceptedOid:batch.head,evidenceId:member.integrationEvidenceId,...(batch.previous&&{previousOid:batch.previous})},batch.seq);
  }
  return result.sort((a,b)=>a.at.localeCompare(b.at) || (a.sequence??0)-(b.sequence??0) || a.id.localeCompare(b.id));
}
