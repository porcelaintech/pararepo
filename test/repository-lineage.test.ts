import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeLineageIndexes } from '../src/store.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {LocalRuntime} from '../src/local.ts';
import {repositoryLineage} from '../src/repository-lineage.ts';

test('lineage keeps original task origins, publishes one durable batch and pages by event', t => {
  const home = mkdtempSync(join(tmpdir(),'pararepo-lineage-'));
  const rt = new LocalRuntime(home);
  t.after(() => {rt.close(); rmSync(home,{recursive:true,force:true});});
  const repoId = 'web';
  const store = rt.store;
  store.registerRepo({id:repoId,authority:'fixture-repo',name:'Web',trustedHead:'s0'});
  rt.db.prepare('INSERT INTO roots VALUES(?,?,?,?,NULL)').run(repoId,'/private/fixture','main','profile');
  for (const matrixId of ['a','b']) {
    const matrix = store.createMatrix({id:matrixId,title:matrixId,repoIds:[repoId]});
    rt.db.prepare('INSERT INTO bindings VALUES(?,?,?,?,?,?,?)').run(matrixId,repoId,'/private/fixture','/private/task',
      'earlier','private-branch','profile');
    store.enqueue({id:'q-'+matrixId,matrixId,revision:matrix.revision,repoId,base:'s0',candidate:'source-'+matrixId,evidenceId:'fork'});
  }
  const claim = store.claimNext({owner:'private-owner',key:'receipt',batchLimit:2})!;
  assert.equal(claim.requests.length,2);
  const before = repositoryLineage(rt,{repoId,limit:20})!;
  assert.deepEqual(before.active.map(t => t.origin), [{kind:'commit',oid:'earlier'},{kind:'commit',oid:'earlier'}]);
  assert.ok(before.active.every(t => t.request?.integrationBase==='s0'));
  assert.equal(before.batches.filter(b => b.kind==='batch').length,0);
  const acceptance = {
    claimId:claim.claimId,token:claim.token,oldHead:'s0',newHead:'merged',
    receipts:claim.requests.map(q => ({requestId:q.id,candidate:q.candidate,acceptedHead:'merged',evidenceId:'integration'})),
  };
  store.recordBatchAcceptance(acceptance);
  store.recordBatchAcceptance(acceptance);
  const current = repositoryLineage(rt,{repoId,limit:1})!;
  assert.doesNotMatch(JSON.stringify(current),/\/private\/|private-owner|private-branch/);
  assert.equal(current.active.length,0);
  assert.equal(current.batches.length,1);
  assert.equal(current.batches[0].head,'merged');
  assert.deepEqual(current.batches[0].members.map(m=>m.candidateOid),['source-a','source-b']);
  assert.deepEqual(current.batches[0].members.map(m=>m.acceptedOid),['merged','merged']);
  const previous = repositoryLineage(rt,{repoId,limit:1,before:current.nextBefore!})!;
  assert.equal(previous.batches[0].kind,'initial');
  assert.equal(previous.batches[0].head,'s0');
  assert.equal(previous.nextBefore,null);
  store.observeHead({repoId,head:'external',expectedObserved:'merged'});
  store.trustObserved({repoId,head:'external',expectedTrusted:'merged',evidence:'external-proof'});
  const external = repositoryLineage(rt,{repoId,limit:1})!.batches[0];
  assert.equal(external.kind,'external');
  assert.equal(external.previous,'merged');
  assert.equal(external.head,'external');
  assert.equal(external.externalEvidenceId,'external-proof');
  assert.deepEqual(external.members,[]);
  assert.equal(repositoryLineage(rt,{repoId:'missing',limit:20}),null);
});

test('engineering history follows individual attempts through withdrawal, conflict, and receipt', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const home = mkdtempSync(join(tmpdir(),'pararepo-engineering-'));
  const rt = new LocalRuntime(home);
  t.after(() => {rt.close(); rmSync(home,{recursive:true,force:true});});
  const db = rt.store,repoId='repo',matrixId='feature';
  const tick=()=>{t.mock.timers.tick(1000);return new Date().toISOString();};
  db.registerRepo({id:repoId,authority:'test',name:'Repo',trustedHead:'initial'});
  rt.db.prepare('INSERT INTO roots VALUES(?,?,?,?,NULL)').run(repoId,'/private/root','main','profile');
  db.createMatrix({id:matrixId,title:'工作台详情卡片',repoIds:[repoId],outputScopes:[
    {outputKey:'card',paths:['ui/src/Card.tsx','ui/src/card.css'],qualification:'fixed_file'},
  ]});
  const inputs={matrixId,revision:1,repoId,base:'initial',candidate:'card',evidenceId:'fork'};
  const page=()=>repositoryLineage(rt,{repoId,limit:1})!;
  const bound=tick();db.recordSourceBound(matrixId,1,repoId,'initial');
  tick();db.recordSourceBound(matrixId,1,repoId,'initial');
  const fixed=tick();db.reportSubmission(matrixId,1,repoId,'source_fixed','card');
  tick();db.reportSubmission(matrixId,1,repoId,'source_fixed','card');
  const first=tick();db.enqueue({...inputs,id:'attempt-1'});
  const take=tick();const earlier=db.claimNext({owner:'private-owner',key:'first'})!;
  const returned=tick();db.releaseClaim({...earlier,reason:'/private/diagnostic'});
  const withdrawn=tick();db.withdraw({requestId:'attempt-1',reason:'/private/withdrew'});
  const again=tick();db.enqueue({...inputs,id:'attempt-2'});
  const open=page();
  assert.equal(open.active[0].module,'ui');
  assert.deepEqual(open.timeline.filter(n=>n.ongoing).map(n=>[n.stage,n.at,n.requestId]),[['queue',again,'attempt-2']]);
  tick();db.observeHead({repoId,head:'advanced',expectedObserved:'initial'});
  db.trustObserved({repoId,head:'advanced',expectedTrusted:'initial',evidence:'external'});
  const refresh=tick();db.refreshLocalRequest({requestId:'attempt-2',expectedBase:'initial',newBase:'advanced'});
  tick();const blockedClaim=db.claimNext({owner:'private-owner',key:'conflict'})!;
  const blocked=tick();db.releaseClaim({...blockedClaim,reason:'/private/problem',conflictPath:'/private/conflict'});
  assert.deepEqual(page().timeline.filter(n=>n.ongoing).map(n=>[n.stage,n.at]),[['conflict',blocked]]);
  const resolved=tick();db.refreshLocalRequest({requestId:'attempt-2',expectedBase:'advanced',newBase:'advanced',
    resolved:{path:'/private/conflict',commit:'resolution'}});
  tick();const c=db.claimNext({owner:'private-owner',key:'receive'})!;
  const reserved=tick();db.reservePublication(c);
  const received=tick();db.recordBatchAcceptance({...c,oldHead:'advanced',newHead:'merged',
    receipts:[{requestId:'attempt-2',candidate:'card',acceptedHead:'merged',evidenceId:'proof'}]});
  const current=page(),nodes=current.timeline;
  assert.equal(current.batches[0].members[0].module,'ui');
  const registration=nodes.find(n=>n.eventKind==='matrix.created')!;
  const sourceBound=nodes.find(n=>n.eventKind==='source.bound')!;
  assert.equal(registration.stage,'origin');
  assert.equal(registration.at,'2026-01-01T00:00:00.000Z');
  assert.equal(sourceBound.previousId,registration.id);
  assert.deepEqual(nodes.filter(n=>n.eventKind==='source.bound').map(n=>n.at),[bound]);
  const source=nodes.find(n=>n.stage==='candidate')!;
  assert.deepEqual(nodes.filter(n=>n.stage==='candidate').map(n=>n.at),[fixed]);
  assert.equal(source.previousId,sourceBound.id);
  assert.equal(nodes.find(n=>n.requestId==='attempt-1'&&n.at===first)!.previousId,source.id);
  assert.deepEqual(nodes.filter(n=>n.requestId==='attempt-1'&&n.until).map(n=>[n.at,n.until]),[[first,take],[returned,withdrawn]]);
  assert.ok(nodes.some(n=>n.stage==='baseline'&&n.at===refresh&&n.baseOid==='advanced'&&n.previousOid==='initial'&&!n.until));
  assert.ok(nodes.some(n=>n.stage==='conflict'&&n.at===blocked&&n.until===resolved));
  assert.ok(nodes.some(n=>n.stage==='conflict'&&n.at===resolved&&n.resolutionOid==='resolution'&&!n.until));
  assert.ok(nodes.some(n=>n.stage==='publication'&&n.at===reserved&&n.until===received));
  assert.ok(nodes.some(n=>n.stage==='receipt'&&n.evidenceId==='proof'&&n.at===received));
  assert.ok(nodes.some(n=>n.stage==='accepted'&&n.acceptedOid==='merged'&&n.at===received));
  assert.ok(nodes.every(n=>!n.ongoing));
  assert.equal(new Set(nodes.map(n=>n.id)).size,nodes.length);
  assert.doesNotMatch(JSON.stringify(current),/private-owner|\/private\/|diagnostic/);
  const older=repositoryLineage(rt,{repoId,limit:1,before:current.nextBefore!})!;
  assert.equal(older.batches[0].kind,'external');
  assert.deepEqual(older.timeline,[]);
});

test('timeline scopes milestones to the exact repository and revision, including an empty repository', t=>{
  const home=mkdtempSync(join(tmpdir(),'pararepo-lineage-scope-'));
  const rt=new LocalRuntime(home); t.after(()=>{rt.close();rmSync(home,{recursive:true,force:true});});
  const db=rt.store;
  for(const id of ['web','mobile']){
    db.registerRepo({id,authority:id,name:id,trustedHead:null});
    rt.db.prepare('INSERT INTO roots VALUES(?,?,?,?,NULL)').run(id,'/private/root','main','profile');
  }
  db.createMatrix({id:'both',title:'Multiple repositories',repoIds:['web','mobile']});
  db.recordSourceBound('both',1,'web',null);
  db.recordSourceBound('both',1,'mobile','private-mobile-base');
  db.reportSubmission('both',1,'web','source_fixed','old-web-candidate');
  const old=repositoryLineage(rt,{repoId:'web',limit:5})!;
  assert.ok(old.timeline.some(n=>n.stage==='origin'&&!n.baseOid));
  assert.doesNotMatch(JSON.stringify(old),/private-mobile-base/);
  db.reviseMatrix({id:'both',expectedRevision:1,title:'Both v2',reason:'revise'});
  db.recordSourceBound('both',2,'web',null); // A retry must not relocate the original binding.
  db.reportSubmission('both',2,'web','source_fixed','new-web-candidate');
  db.reportSubmission('both',2,'mobile','source_fixed','private-mobile-candidate');
  const current=repositoryLineage(rt,{repoId:'web',limit:5})!;
  assert.equal(current.timeline.some(n=>n.eventKind==='matrix.created'||n.eventKind==='source.bound'),false);
  assert.deepEqual(current.timeline.map(n=>[n.eventKind,n.stage,n.revision,n.candidateOid]),[
    ['matrix.revised','origin',2,undefined],['source.fixed','candidate',2,'new-web-candidate']]);
  assert.doesNotMatch(JSON.stringify(current),/private-mobile|old-web/);
});

test('opening a pre-timeline ledger indexes earlier grants, and old writers keep the index current', t=>{
  const ledger=new DatabaseSync(':memory:');
  t.after(()=>ledger.close());
  ledger.exec(`CREATE TABLE events(seq INTEGER PRIMARY KEY,event TEXT,entity TEXT,at TEXT,body TEXT);
    CREATE TABLE requests(seq INTEGER PRIMARY KEY,repo TEXT,matrix TEXT,rev INTEGER);
    INSERT INTO events VALUES(1,'claim.granted','old','2026-01-01T00:00:00Z','{"requests":["first","second"]}')`);
  initializeLineageIndexes(ledger);
  initializeLineageIndexes(ledger);
  ledger.exec(`INSERT INTO events VALUES(2,'claim.granted','new','2026-01-01T00:01:00Z','{"requests":["first"]}')`);
  const rows=ledger.prepare('SELECT request,claim FROM lineage_claim_members ORDER BY request,claim').all();
  assert.deepEqual(rows.map(row=>[row.request,row.claim]),[['first','new'],['first','old'],['second','old']]);
});

test('registered display metadata follows its revision and preserves the full requirement title', t => {
  const home=mkdtempSync(join(tmpdir(),'pararepo-lineage-display-'));
  const rt=new LocalRuntime(home); t.after(()=>{rt.close();rmSync(home,{recursive:true,force:true});});
  const db=rt.store,repoId='web',title='Unify the workbench detail and action cards';
  db.registerRepo({id:repoId,authority:'display',name:'Web',trustedHead:'initial'});
  rt.db.prepare('INSERT INTO roots VALUES(?,?,?,?,NULL)').run(repoId,'/private/root','main','profile');
  const input={id:'cards',title,repoIds:[repoId],outputScopes:[
    {outputKey:'card',paths:['ui/src/Card.tsx'],qualification:'fixed_file' as const}]};
  for(const display of [{},{module:''},{module:'x'.repeat(61)},{name:'x'.repeat(121)},{module:'a\nb'},{name:'a',extra:'bad'}])
    assert.throws(()=>db.createMatrix({...input,display}));
  const original=db.createMatrix({...input,display:{module:' 工作台 ',name:'详情卡片'}});
  assert.deepEqual(original.display,{module:'工作台',name:'详情卡片'});
  assert.equal(db.createMatrix({...input,display:{module:'工作台',name:'详情卡片'}}).digest,original.digest);
  const next=db.reviseMatrix({id:original.id,expectedRevision:1,reason:'rename only',display:{name:'单层详情卡片'}});
  const kept=db.reviseMatrix({id:original.id,expectedRevision:next.revision,reason:'same display',goal:'Additional context'});
  assert.deepEqual(kept.display,{module:'工作台',name:'单层详情卡片'});
  const current=repositoryLineage(rt,{repoId,limit:1})!.active[0];
  assert.deepEqual([current.title,current.module,current.displayName],[title,'工作台','单层详情卡片']);
  db.enqueue({id:'q',matrixId:original.id,revision:kept.revision,repoId,base:'initial',candidate:'card',evidenceId:'fork'});
  const claim=db.claimNext({owner:'owner',key:'once'})!;
  db.recordBatchAcceptance({...claim,oldHead:'initial',newHead:'merged',receipts:[
    {requestId:'q',candidate:'card',acceptedHead:'merged',evidenceId:'proof'}]});
  const member=repositoryLineage(rt,{repoId,limit:1})!.batches[0].members[0];
  assert.deepEqual([member.title,member.module,member.displayName],[title,'工作台','单层详情卡片']);
  const legacy=db.createMatrix({id:'one',title:'export',repoIds:[repoId]});
  assert.equal(Object.hasOwn(legacy,'display'),false);
  // Revision-one identity computed before optional display metadata existed.
  assert.equal(legacy.digest,'23e3c2363417b4659114235395ffff22a747de24b186b2ff0c212a00d9ffa6a2');
});
