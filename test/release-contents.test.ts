import assert from 'node:assert/strict';
import test from 'node:test';
import {mergeDashboardArtifacts} from '../src/dashboard-artifacts.ts';
import {decodeOverview,type Artifact,type DesktopReceipt} from '../ui/src/overview.ts';
import {compareReceived,compareReleaseLookup,findReleaseContents,releaseCounts} from '../ui/src/release-contents.ts';

const task = (matrixId:string,revision:number) => ({matrixId,revision,title:'同名需求'});
const artifact = (id:string,repoId:string,source:string,received: DesktopReceipt['received']): Artifact => ({
  id,repoId,source,label:'同名版本',createdAt:'2026-11-24T08:00:00Z',inUse:false,
  installation:{received,excluded:[],observedAt:'2026-11-24T09:00:00Z',
    evidenceId:'a'.repeat(64),dmgSha256:'b'.repeat(64),manifestSha256:'c'.repeat(64)},
});

test('release contents compare revisions in either direction and keep frozen identity', () => {
  const old=artifact('old','web','abc',[task('a',1),task('old-only',1)]);
  const current=artifact('current','web','def',[task('a',2),task('b',1)]);
  assert.match(releaseCounts(current)!,/收录 2 项/);
  assert.equal(releaseCounts({...current,installation:undefined}),null);
  assert.deepEqual(compareReceived(old,current),{
    added:[task('b',1)],revised:[{before:task('a',1),after:task('a',2)}],previousOnly:[task('old-only',1)],
  });
  assert.deepEqual(compareReceived(current,old)?.revised,[{before:task('a',2),after:task('a',1)}]);
  assert.equal(compareReceived({...old,repoId:'other'},current),null);
  const inconsistent={...current,installation:{...current.installation!,excluded:[task('a',1)]}};
  assert.equal(decodeOverview({repos:[],matrices:[],queue:[],artifacts:[inconsistent]}).artifacts[0].installation,undefined);
});

test('paired authority metadata preserves only locally verified same-source receipts', () => {
  const local=artifact('v','web','abc',[task('a',1)]);
  const peer=artifact('v','web','abc',[task('peer',1)]);
  const onlyRemote=artifact('other','web','def',[task('peer',1)]);
  const [same, extra]=mergeDashboardArtifacts([local],[{...peer,inUse:true},onlyRemote]);
  assert.equal(same.inUse,true);
  assert.deepEqual(same.installation,local.installation);
  assert.equal(extra.installation,undefined);
  assert.equal(mergeDashboardArtifacts([local],[{...peer,source:'other'}])[0].installation,undefined);
  assert.equal(mergeDashboardArtifacts([local],[{...peer,repoId:'other'}])[0].installation,undefined);
});

test('release search spans both receipt sections and compares the same identity through a rename', () => {
  const old=artifact('old','web','abc',[{...task('a',1),title:'旧标题'},task('unrelated',1)]);
  const current=artifact('new','web','def',[{...task('a',2),title:'当前标题'}]);
  current.installation!.excluded=[{...task('other',1),title:'旧标题相关的排队任务'}];
  assert.deepEqual(findReleaseContents(current.installation!,' 标题 ').map(({task,status}) => [task.matrixId,status]),
    [['a','received'],['other','excluded']]);
  const changes=compareReleaseLookup(old,current,'旧标题');
  assert.deepEqual(changes.map(row=>[row.id,row.before?.task.revision,row.after?.status,row.after?.task.revision]),[
    ['a',1,'received',2],['other',undefined,'excluded',1],
  ]);
  assert.deepEqual(compareReleaseLookup(old,current,'unknown'),[]);
  assert.deepEqual(compareReleaseLookup(old,{...current,repoId:'api'},'旧标题'),[]);
});
