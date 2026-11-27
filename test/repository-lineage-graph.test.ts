import assert from 'node:assert/strict'
import test from 'node:test'
import { groupReceptionSources, receptionTitle, selectLineageBatch, unreceivedSources, type Active, type Batch, type Origin } from '../ui/src/repository-lineage-graph.ts'

const start: Origin = {kind:'commit',oid:'base'}
const task = (matrixId: string, origin: Origin = start) => ({matrixId,revision:1,title:matrixId,origin})
const active = (matrixId: string, origin: Origin = start): Active => ({
  ...task(matrixId, origin), submittedOid:matrixId + '-candidate', request:null,
})
const batch = (seq: number, ids: string[]): Batch => ({
  seq, at:'2026-11-24T00:00:00Z', head:'received-' + seq, previous:'base', kind:'batch',
  members:ids.map(id => ({...task(id), requestId:id, candidateOid:id + '-candidate', integrationEvidenceId:id + '-proof'})),
})

test('opens the latest trusted transition and lets the user inspect any prior event', () => {
  const initial = {...batch(0,[]),kind:'initial' as const,previous:null};
  const external = {...batch(3,[]),kind:'external' as const,previous:'received-2'};
  const batches = [external,batch(2,['A','B']),batch(1,['C']),initial];
  assert.equal(selectLineageBatch(batches)?.seq,3);
  assert.equal(selectLineageBatch(batches,2)?.seq,2);
  assert.equal(selectLineageBatch(batches,0)?.kind,'initial');
  assert.equal(receptionTitle(external),'核验外部更新');
  assert.equal(receptionTitle(batches[1]),'接收 2 项需求');
});

test('groups exact submitted members by their real origin and identifies the pre-reception commit', () => {
  const item = batch(2,['A','B','C','D']);
  item.members[2].origin={kind:'commit',oid:'older'};
  item.members[3].origin={kind:'unknown'};
  const groups = groupReceptionSources(item);
  assert.deepEqual(groups.map(g => [g.fromPrevious,g.members.map(m=>m.matrixId)]),[
    [true,['A','B']], [false,['C']], [false,['D']],
  ]);
  assert.deepEqual(unreceivedSources([
    active('pending'),{...active('planning'),submittedOid:undefined},
    {...active('queued'),submittedOid:undefined,request:{candidateOid:'queue-sha'}},
  ]).map(source=>[source.matrixId,source.candidateOid]),[
    ['pending','pending-candidate'],['queued','queue-sha'],
  ]);
  assert.equal(groups.flatMap(g=>g.members).some(m=>m.matrixId==='pending'),false);
});
