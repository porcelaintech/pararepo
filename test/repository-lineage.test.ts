import assert from 'node:assert/strict';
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
