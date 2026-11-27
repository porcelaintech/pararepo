import assert from 'node:assert/strict';
import test from 'node:test';
import {startServer} from '../src/server.ts';

test('lineage route validates repository identity, method and pagination', async t => {
  const server = await startServer({operations:[],handler:()=>null,overview:()=>null,
    repositoryLineage: page => page.repoId==='web' ? page : null});
  t.after(() => server.close());
  const endpoint = server.url+'/api/repositories/web/lineage';
  const response = await fetch(endpoint+'?limit=1&before=5');
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{repoId:'web',limit:1,before:5});
  assert.equal((await fetch(endpoint+'?limit=100')).status,400);
  assert.equal((await fetch(endpoint+'?before=0')).status,400);
  assert.equal((await fetch(endpoint,{method:'POST'})).status,405);
  assert.equal((await fetch(server.url+'/api/repositories/missing/lineage')).status,404);
});
