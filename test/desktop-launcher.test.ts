import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyDashboardEntry } from '../packaging/open.mjs';
import { startServer } from '../src/server.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const html = '<!doctype html><title>Pararepo</title>';
const manifest = {files:[{file:'Contents/Resources/app/ui/dist/index.html', bytes:Buffer.byteLength(html),
  sha256:createHash('sha256').update(html).digest('hex')}]};

test('desktop reuse checks the installed entry without requesting shared repository state', async t => {
  const served: string[] = [];
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    served.push(address);
    return new Response(html);
  });
  const origin = 'http://127.0.0.1:9273';
  await verifyDashboardEntry(origin, manifest);
  assert.deepEqual(served, [origin + '/']);
  await assert.rejects(verifyDashboardEntry(origin, {files:[]}), /no dashboard entry/);
  await assert.rejects(verifyDashboardEntry(origin, {files:[{...manifest.files[0], sha256:'wrong'}]}), /differs/);
  await assert.rejects(verifyDashboardEntry('https://example.test',manifest), /Unexpected dashboard address/);
});

test('the local dashboard entry remains available while the paired overview is blocked', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pararepo-reuse-'));
  const emitter=new EventTarget();
  let complete!: () => void;
  const blocked = new Promise<void>(resolve => { complete=resolve; });
  mkdirSync(join(dir,'ui'));
  writeFileSync(join(dir,'ui','index.html'),html);
  const server=await startServer({operations:[], handler:()=>null, assetsDir:join(dir,'ui'),
    overview:async()=>{emitter.dispatchEvent(new Event('waiting')); await blocked; return {offline:true};}});
  t.after(async()=>{complete(); await server.close(); rmSync(dir,{recursive:true,force:true});});
  const waiting=once(emitter,'waiting',{signal:AbortSignal.timeout(3000)});
  const overview=fetch(server.url+'/api/overview');
  await waiting;
  await verifyDashboardEntry(server.url,manifest);
  complete();
  assert.deepEqual(await (await overview).json(),{offline:true});
});
