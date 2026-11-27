import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGlobalWorkbench } from '../ui/src/global-workbench-data.ts';
import type { Matrix, Overview } from '../ui/src/overview.ts';

test('global workbench separates confirmed execution, cross-repo receipts and queue claims', () => {
  const at = new Date().toISOString();
  const task = (id: string, patch: Partial<Matrix>): Matrix => ({
    id, title:id, goal:id, revision:1, repoIds:['web'], stage:'developing', target:'repo_accepted',
    reason:null, createdAt:at, updatedAt:at, dependencies:[], acceptedSources:{}, delivery:null, ...patch,
  });
  const activity = {state:'working' as const, observedAt:at};
  const data: Overview = {
    repos:['web','api'].map(id => ({id,name:id,trustedHead:null,observedHead:null,versionDiff:null})),
    matrices:[
      task('edit',{activity}),
      task('claim',{activity}),
      task('integrating',{stage:'integrating',activity:{state:'idle',observedAt:at},verifyingRepoIds:['web']}),
      task('cross',{repoIds:['web','api'],stage:'partial',acceptedSources:{web:'accepted'},verifyingRepoIds:['api']}),
      task('stale',{revision:2,activity}),
    ],
    queue:[
      {id:'claim',matrixId:'claim',revision:1,repoId:'web',sequence:1,state:'claimed',resources:[],reason:null},
      {id:'integrating',matrixId:'integrating',revision:1,repoId:'web',sequence:3,state:'claimed',resources:[],reason:null},
      {id:'old',matrixId:'stale',revision:1,repoId:'web',sequence:2,state:'queued',resources:[],reason:null},
    ],
    artifacts:[],
  };
  const view = buildGlobalWorkbench(data);
  assert.equal(view.executing, 4);
  const integrating = view.running.find(task => task.id === 'integrating')?.work[0];
  assert.equal(integrating?.caption,'整合验证执行中');
  assert.deepEqual(integrating?.track,{position:2 + 2/3,tone:'active'});
  assert.deepEqual(view.rows[0].cards.development.map(c => c.matrix.id), ['edit','stale']);
  assert.match(view.rows[0].cards.reception[0].caption, /执行待核实/);
  assert.deepEqual(view.rows[0].cards.reception[0].track,{position:2 + 2/3,tone:'unconfirmed'});
  assert.equal(view.rows[1].cards.verification[0].matrix.id, 'cross');
  const offline = buildGlobalWorkbench({...data,offline:true});
  assert.equal(offline.executing, null);
  assert.equal(offline.running.length,0);
});

test('running cross-repo demand has one identity and known queue order is independent from task order', () => {
  const at = new Date().toISOString();
  const task = (id: string, patch: Partial<Matrix> = {}): Matrix => ({
    id,title:id,goal:id,revision:1,repoIds:['web'],stage:'waiting',target:'repo_accepted',reason:null,
    createdAt:at,updatedAt:at,dependencies:[],acceptedSources:{},delivery:null,...patch,
  });
  const order = ['later','unknown','first'];
  const view = buildGlobalWorkbench({
    repos:['web','api'].map(id => ({id,name:id,trustedHead:null,observedHead:null,versionDiff:null})),
    matrices:[...order.map(id => task(id)), task('cross',{repoIds:['web','api'],verifyingRepoIds:['web','api']})],
    queue:order.map((id,index) => ({
      id,matrixId:id,revision:1,repoId:'web',sequence:index,state:'queued',resources:[],reason:null,
      eligiblePosition:[2,null,1][index],
    })),
    artifacts:[],
  });
  assert.equal(view.executing,1);
  assert.deepEqual(view.running[0].work.map(item=>item.track),[
    {position:2,tone:'active'}, {position:2,tone:'active'},
  ]);
  assert.deepEqual(view.running.map(({id,work}) => [id,work.map(item => item.repo)]), [['cross',['web','api']]]);
  assert.deepEqual(view.rows[0].cards.reception.map(card => card.matrix.id), ['first','later','unknown']);
  assert.match(view.rows[0].cards.reception[2].caption,/队位待核实/);
  assert.deepEqual(view.rows[0].cards.reception.map(card=>card.track),
    ['first','later','unknown'].map(()=>({position:2 + 1/3,tone:'waiting'})));
});
