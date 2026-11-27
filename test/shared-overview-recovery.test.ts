import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PeerClient } from '../src/peer.ts';

test('shared overview requests coalesce, return offline cache on timeout and recover on reconnect', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pararepo-shared-overview-'));
  writeFileSync(join(home,'peer-connection.json'), JSON.stringify({
    url:'http://127.0.0.1:1234', token:'test-token', authorityId:'fixture', remote:'https://example.test/git',
  }), {mode:0o600});
  const peer = new PeerClient(home);
  t.after(() => {peer.close(); rmSync(home,{recursive:true,force:true});});
  const view = (id:string) => ({repos:[{id}], matrices:[], queue:[], artifacts:[]});
  let mode: 'timeout'|'valid'|'invalid' = 'timeout';
  let requests=0;
  let next='one';
  const expiry=AbortSignal.timeout.bind(AbortSignal);
  const timeout = t.mock.method(AbortSignal, 'timeout', (duration: number) => {
    assert.equal(duration,3000,'the remote read must settle within the browser request budget');
    return expiry(20);
  });
  t.mock.method(globalThis, 'fetch', async (_url:URL, request:RequestInit) => {
    requests++;
    assert.equal(JSON.parse(String(request.body)).operation,'pararepo_peer_overview');
    if(mode==='timeout') {
      await new Promise((_,reject) => {
        const keepAlive=setTimeout(()=>reject(new Error('Remote signal did not abort')),1000);
        request.signal!.addEventListener('abort',()=>{clearTimeout(keepAlive); reject(request.signal!.reason);},{once:true});
      });
    }
    return Response.json({result:mode==='invalid'?{repos:[]}:view(next)});
  });

  assert.deepEqual(await Promise.all([peer.remoteOverview(),peer.remoteOverview()]),[null,null]);
  assert.equal(requests,1);
  mode='valid';
  assert.deepEqual(await peer.remoteOverview(),view('one'));
  mode='timeout';
  assert.deepEqual(await Promise.all([peer.remoteOverview(),peer.remoteOverview()]),
    [{...view('one'),offline:true},{...view('one'),offline:true}]);
  assert.equal(requests,3);
  mode='invalid';
  assert.deepEqual(await peer.remoteOverview(),{...view('one'),offline:true});
  mode='valid';
  next='two';
  assert.deepEqual(await peer.remoteOverview(),view('two'));
  assert.equal(timeout.mock.callCount(),5);
});
