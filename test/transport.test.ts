import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { startServer } from '../src/server.ts';
import { createHttpClient, runMcpStdio, RpcError, MAX_REQUEST_BYTES } from '../src/transport.ts';
import type { RpcOperation, RpcHandler } from '../src/transport.ts';

const ops: RpcOperation[] = [
  {name: 'read_overview', description: 'Read current state', access: 'read', exposure: 'remote', inputSchema: {type: 'object', additionalProperties: false}},
  {name: 'register_result', description: 'Register a result', access: 'write', exposure: 'remote', inputSchema: {type: 'object', properties: {id: {type: 'string', minLength: 1}}, required: ['id'], additionalProperties: false}},
  {name: 'read_workspace', description: 'Look up a local workspace', access: 'read', exposure: 'local', inputSchema: {type: 'object', additionalProperties: false}},
];

test('HTTP exposes the dashboard and separates authorized read, write, and local tools', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pararepo-ui-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'index.html'), '<!DOCTYPE html><title>Pararepo</title>');
  await writeFile(join(dir, 'assets', 'app.js'), 'export const active = true;');
  await writeFile(join(dir, 'assets', 'raw data'), Buffer.from([1, 0, 2]));
  const readToken = randomBytes(32).toString('hex');
  const writeToken = randomBytes(32).toString('hex');
  const calls: string[] = [];
  const handler: RpcHandler = (name, args, context) => {
    calls.push(name);
    return {id: args.id, access: context.access};
  };
  const server = await startServer({assetsDir: dir, readToken, writeToken, operations: ops, handler, overview: () => ({cursor: 1})});
  t.after(server.close);

  const desktop = await startServer({assetsDir: dir, operations: [], handler: () => null, overview: () => ({cursor: 1})});
  t.after(desktop.close);
  const index = await fetch(desktop.url);
  assert.match(await index.text(), /<title>Pararepo<\/title>/);
  assert.match(index.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal((await fetch(desktop.url + '/assets/app.js', {method:'HEAD'})).status, 200);
  const binary = await fetch(desktop.url + '/assets/raw%20data');
  assert.equal(binary.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await binary.arrayBuffer()), Buffer.from([1, 0, 2]));
  assert.equal((await fetch(server.url + '/assets/raw%20data')).status, 404);
  assert.deepEqual(await (await fetch(desktop.url + '/api/overview')).json(), {cursor: 1});
  assert.equal((await fetch(server.url + '/missing.json')).status, 404);
  assert.equal((await fetch(server.url + '/rpc', {method: 'POST'})).status, 401);
  assert.equal((await fetch(server.url + '/api/overview', {method: 'POST'})).status, 405);
  assert.equal((await fetch(server.url + '/api/overview', {headers: {Origin: 'https://other.example'}})).status, 403);

  assert.equal((await fetch(server.url+'/api/overview')).status,401);
  assert.equal((await fetch(server.url+'/api/overview',{headers:{Authorization:'Bearer '+readToken}})).status,200);
  assert.equal((await fetch(server.url+'/api/local/agents',{headers:{Authorization:'Bearer '+writeToken}})).status,404);
  assert.equal((await fetch(server.url+'/settings',{headers:{Authorization:'Bearer '+writeToken}})).status,404);
  const reader = createHttpClient({url: server.url, token: readToken});
  const writer = createHttpClient({url: server.url, token: writeToken});
  assert.deepEqual(await reader('read_overview', {}), {access: 'read'});
  await assert.rejects(reader('register_result', {id: 'first'}), (e: RpcError) => e.status === 403);
  await assert.rejects(writer('read_workspace', {}), (e: RpcError) => e.status === 404);
  await assert.rejects(writer('register_result', {}), (e: RpcError) => e.code === 'invalid_arguments');
  await assert.rejects(writer('register_result', {id: 1}), (e: RpcError) => e.code === 'invalid_arguments');
  await assert.rejects(writer('register_result', {id: 'x', batch: 2}), (e: RpcError) => e.code === 'invalid_arguments');
  assert.deepEqual(await writer('register_result', {id: 'first'}), {id: 'first', access: 'write'});
  assert.deepEqual(calls, ['read_overview', 'register_result']);
});

test('remote HTTP requires secure access; over-limit and unknown results do not expose private details', async t => {
  assert.throws(() => createHttpClient({url: 'http://example.org', token: 'test'}), /HTTPS/);
  await assert.rejects(startServer({host: '0.0.0.0', operations: [], handler: () => 1, overview: () => ({})}), /TLS/);
  const writeToken = randomBytes(32).toString('hex');
  const server = await startServer({writeToken, operations: ops, handler: () => {throw new Error('private test diagnostic');}, overview: () => ({})});
  t.after(server.close);
  const writer = createHttpClient({url: server.url, token: writeToken});
  await assert.rejects(writer('register_result', {id: 'first'}), (e: RpcError) => e.code === 'operation_failed' && !e.message.includes('private test diagnostic'));
  await assert.rejects(writer('register_result', {id: 'a'.repeat(MAX_REQUEST_BYTES)}), (e: RpcError) => e.status === 413);
});

test('stdio negotiates MCP, lists tools, dispatches valid calls, reports failures, and accepts split frames', async () => {
  const requests = [
    {id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name:'test', version:'1'}}},
    {method: 'notifications/initialized'},
    {id: 2, method: 'tools/list'},
    {id: 3, method: 'tools/call', params: {name: 'register_result', arguments: {id: '账单'}}},
    {id: 4, method: 'tools/call', params: {name: 'register_result', arguments: {id: 'missing'}}},
    {id: 5, method: 'tools/call', params: {name: 'register_result', arguments: {id: 123}}},
  ];
  const bytes = Buffer.from(requests.map(v => JSON.stringify({jsonrpc: '2.0', ...v}) + '\n').join(''));
  const cut = bytes.indexOf(Buffer.from('账')) + 1;
  const output: Buffer[] = [];
  await runMcpStdio({
    operations: ops, input: Readable.from([bytes.subarray(0,cut), bytes.subarray(cut)]),
    output: new Writable({write(buf, _encoding, cb) {output.push(buf); cb();}}),
    handler: (_name, args, context) => {
      if (args.id === 'missing') throw new RpcError('not_ready', 'Source is not ready.', 409);
      return {id: args.id, transport: context.transport};
    },
  });
  const messages = Buffer.concat(output).toString().trim().split('\n').map(l => JSON.parse(l)).sort((a, b) => a.id - b.id);
  assert.equal(messages.length, 5);
  assert.equal(messages[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(messages[1].result.tools.map((item: {name:string}) => item.name), ops.map(x=>x.name));
  assert.deepEqual(JSON.parse(messages[2].result.content[0].text), {id: '账单', transport: 'stdio'});
  assert.equal(messages[3].result.isError, true);
  assert.equal(messages[4].error.code, -32602);
});

test('MCP describes routine task writes without marking them read-only or preapproving higher-impact tools', async () => {
  const routine = ['begin', 'clarify', 'intake_review', 'activity', 'submit', 'finish', 'work_end_turn'];
  const consequential = ['exec', 'receive', 'retire', 'revoke_result', 'release_build'];
  const operations: RpcOperation[] = [
    {...ops[2], name: 'pararepo_context'},
    ...[...routine, ...consequential].map(name => ({
      ...ops[1], name: 'pararepo_' + name, exposure: 'local' as const,
    })),
    ops[1],
  ];
  const output: Buffer[] = [];
  await runMcpStdio({
    operations,
    input: Readable.from([
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}\n',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
    ]),
    output: new Writable({write(chunk, _encoding, done) { output.push(chunk); done(); }}),
    handler: () => null,
  });
  const [, listed] = Buffer.concat(output).toString().trim().split('\n').map(line => JSON.parse(line));
  const annotations = Object.fromEntries(listed.result.tools.map(tool => [tool.name, tool.annotations]));
  assert.deepEqual(annotations.pararepo_context, {readOnlyHint:true, destructiveHint:false, openWorldHint:false});
  for (const name of routine)
    assert.deepEqual(annotations['pararepo_' + name], {readOnlyHint:false, destructiveHint:false, openWorldHint:false}, name);
  for (const name of consequential)
    assert.deepEqual(annotations['pararepo_' + name], {readOnlyHint:false, destructiveHint:true, openWorldHint:false}, name);
  assert.deepEqual(annotations.register_result, {readOnlyHint:false, destructiveHint:true, openWorldHint:true});
});

test('native MCP can finish an accepted task while another task validates', { timeout: 3000 }, async () => {
  const operations: RpcOperation[] = ['pararepo_submit', 'pararepo_receive', 'pararepo_context', 'pararepo_finish']
    .map(name => ({ ...ops[1], name, inputSchema: { type: 'object' } }));
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    ...operations.map(({ name }, i) => ({ id: i + 2, method: 'tools/call', params: { name } })),
  ];
  const responses: Array<{ id: number }> = [];
  const calls: string[] = [];
  let release!: () => void;
  const validating = new Promise<void>(resolve => { release = resolve; });
  let finishReplied!: () => void;
  const finished = new Promise<void>(resolve => { finishReplied = resolve; });
  const server = runMcpStdio({
    operations,
    input: Readable.from(requests.map(r => JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n')),
    output: new Writable({
      write(bytes, _encoding, done) {
        const response = JSON.parse(bytes.toString());
        responses.push(response);
        if (response.id === 5) finishReplied();
        done();
      },
    }),
    async handler(name) {
      calls.push(name);
      if (name === 'pararepo_submit') await validating;
      return name === 'pararepo_finish' ? { stage: 'delivered' } : {};
    },
  });
  try {
    await finished;
    assert.deepEqual(responses.map(r => r.id), [1, 4, 5]);
    assert.deepEqual(calls, ['pararepo_submit', 'pararepo_context', 'pararepo_finish']);
  } finally {
    release();
  }
  await server;
  assert.deepEqual(responses.map(r => r.id), [1, 4, 5, 2, 3]);
});

test('stdio responds to ping and independent writes while a scoped write is running', { timeout: 5000 }, async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ping = Promise.withResolvers<void>();
  const distinct = Promise.withResolvers<void>();
  const seen = new Set<number>();
  output.on('data', bytes => {
    const { id } = JSON.parse(bytes.toString());
    seen.add(id);
    if (id === 3) ping.resolve();
    if (id === 5) distinct.resolve();
  });
  const server = runMcpStdio({
    operations: ops, input, output,
    writeScope: (_name, args) => args.id as string,
    handler: async (_name, _args, context) => {
      if (context.requestId === 2) {
        started.resolve();
        await release.promise;
      }
      return true;
    },
  });
  const send = (id: number, method: string, params?: object) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const call = (id: number, scope: string) => send(id, 'tools/call',
    { name: 'register_result', arguments: { id: scope } });
  send(1, 'initialize', { protocolVersion: '2025-06-18' });
  call(2, 'a');
  await started.promise;
  send(3, 'ping');
  call(4, 'a');
  call(5, 'b');
  try {
    await Promise.all([ping.promise, distinct.promise]);
    assert.equal(seen.has(2), false);
    assert.equal(seen.has(4), false);
  } finally {
    release.resolve();
    input.end();
    await server;
  }
  assert.equal(seen.has(4), true);
});

const exec = promisify(execFile);

test('a separately launched, authenticated agent reads and writes to the same TLS authority', async t => {
  try { await exec('openssl', ['version']); } catch { t.skip('Generating a disposable loopback certificate needs OpenSSL.'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'pararepo-authority-tls-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const privateKey = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  const certConfig = join(dir, 'openssl.cnf');
  await writeFile(certConfig, '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=localhost\n[v3]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=critical,CA:TRUE\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', certConfig, '-keyout', privateKey, '-out', certFile]);
  const readToken = randomBytes(32).toString('hex');
  const writeToken = randomBytes(32).toString('hex');
  const received = new Set();
  const server = await startServer({
    operations: ops, readToken, writeToken, tls: {key:await readFile(privateKey), cert:await readFile(certFile)},
    handler: (op, args) => {
      if (op === 'register_result') received.add(args.id);
      return {received:[...received]};
    },
    overview: () => ({received:[...received]}),
  });
  t.after(server.close);
  const moduleURL = new URL('../src/transport.ts', import.meta.url).href;
  const script = [
    'import {createHttpClient} from ' + JSON.stringify(moduleURL),
    'const call = createHttpClient({url:process.env.AUTHORITY_URL,token:process.env.DEVICE_TOKEN})',
    'const response = await call(process.env.OPERATION,JSON.parse(process.env.OP_ARGUMENTS))',
    'process.stdout.write(JSON.stringify(response))',
  ].join(';');
  async function invoke(op: string, args: Record<string,unknown>, token: string) {
    const response = await exec(process.execPath, ['--input-type=module', '-e', script], {env: {
      NODE_EXTRA_CA_CERTS: certFile, AUTHORITY_URL: server.url, OPERATION: op, OP_ARGUMENTS: JSON.stringify(args), DEVICE_TOKEN: token,
    }});
    return JSON.parse(response.stdout);
  }
  assert.deepEqual(await invoke('register_result', {id: 'stable-source'}, writeToken), {received:['stable-source']});
  assert.deepEqual(await invoke('read_overview', {}, readToken), {received:['stable-source']});
  // This absolute host name resolves to loopback, while exercising public-host policy.
  // Its test server remains off external interfaces.
  const publicMode = await startServer({
    host:'localhost.', operations:ops, handler:()=>({}), overview:()=>({received:[...received]}),
    readToken, writeToken, tls:{key:await readFile(privateKey),cert:await readFile(certFile)},
    localAgents:{list:()=>({hosts:[]}),connect:()=>{throw Error('Unexpected call');},disconnect:()=>{throw Error('Unexpected call');},
      allowCodexAlways:()=>{throw Error('Unexpected call');}},
  });
  t.after(publicMode.close);
  const ca=await readFile(certFile);
  function remoteStatus(path:string,credential?:string) {
    return new Promise<number|undefined>((ok,fail)=>{
      const req=httpsRequest(new URL(path,publicMode.url),{ca,servername:'localhost',headers:credential?{Authorization:'Bearer '+credential}:{}},r=>{
        r.resume();r.on('end',()=>ok(r.statusCode));
      });
      req.on('error',fail);req.end();
    });
  }
  assert.equal(await remoteStatus('/api/overview'),401);
  assert.equal(await remoteStatus('/api/overview',readToken),200);
  assert.equal(await remoteStatus('/settings',writeToken),404);
  assert.equal(await remoteStatus('/api/local/agents',writeToken),404);
  assert.equal(await remoteStatus('/api/local/agents/codex/allow-always',writeToken),404);
});

test('a real native stdio subprocess can initialize, enumerate and call tools in a single stream', async () => {
  const moduleURL = new URL('../src/transport.ts', import.meta.url).href;
  const script = 'import {runMcpStdio} from ' + JSON.stringify(moduleURL) +
    '; await runMcpStdio({operations:' + JSON.stringify([ops[0]]) + ',handler: () => ({cursor:2})})';
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {stdio: ['pipe','pipe','pipe']});
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', b => { stdout += b.toString(); });
  child.stderr.on('data', b => { stderr += b.toString(); });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  child.stdin.end([
    {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',clientInfo:{name:'simulated-harness',version:'1'},capabilities:{}}},
    {method:'notifications/initialized'},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'read_overview',arguments:{}}},
  ].map(x=>JSON.stringify({jsonrpc:'2.0',...x})).join('\n') + '\n');
  assert.equal(await exit, 0, stderr);
  const responses = stdout.trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(responses[0].result.protocolVersion, '2025-11-25');
  assert.equal(responses[1].result.tools[0].name, 'read_overview');
  assert.deepEqual(JSON.parse(responses[2].result.content[0].text), {cursor:2});
});

test('local settings list discoveries and perform only a confirmed same-origin host connection change', async t => {
  const dir=await mkdtemp(join(tmpdir(),'pararepo-settings-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(join(dir,'index.html'),'<title>Pararepo Settings</title>');
  const connected = new Set<string>();
  let approvals = 0;
  const server = await startServer({
    operations:[], handler:()=>null, overview:()=>({}), assetsDir:dir,
    localAgents:{
      list:()=>({hosts:[{id:'codex',configured:connected.has('codex')},{id:'claude',configured:connected.has('claude')}]}),
      connect:(id)=>{connected.add(id);return {id,configured:true};},
      disconnect:(id)=>{connected.delete(id);return {id,configured:false};},
      allowCodexAlways:()=>{approvals++;return {id:'codex'};},
    },
  });
  t.after(server.close);
  for (const path of ['/settings','/settings/']) {
    const page = await fetch(server.url+path);
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    assert.match(await page.text(),/Pararepo Settings/);
  }
  const overviewPage = await fetch(server.url+'/');
  assert.equal(overviewPage.headers.get('referrer-policy'), 'no-referrer');
  await overviewPage.text();
  const get=async()=>await (await fetch(server.url+'/api/local/agents')).json() as {hosts:{id:string;configured:boolean}[];csrfToken:string};
  const initial=await get();
  assert.equal(initial.hosts[0].configured,false);
  assert.equal(typeof initial.csrfToken,'string');
  const path=server.url+'/api/local/agents/codex/';
  const change = async(action:string,origin:string|undefined,csrf:string|undefined,body:unknown={})=> fetch(path+action,{
    method:'POST', headers:{'Content-Type':'application/json',...(origin&&{Origin:origin}),...(csrf&&{'X-Pararepo-CSRF':csrf})}, body:JSON.stringify(body),
  });
  assert.equal((await change('connect',undefined,initial.csrfToken)).status,403);
  assert.equal((await change('connect',server.url,undefined)).status,403);
  assert.equal((await change('connect',server.url,initial.csrfToken,{name:'unregistered'})).status,400);
  assert.equal((await get()).hosts[0].configured,false);
  assert.equal((await change('connect',server.url,initial.csrfToken)).status,200);
  assert.equal((await get()).hosts[0].configured,true);
  assert.equal((await change('allow-always',undefined,initial.csrfToken)).status,403);
  assert.equal((await change('allow-always',server.url,undefined)).status,403);
  assert.equal((await change('allow-always',server.url,initial.csrfToken,{scope:'all'})).status,400);
  assert.equal((await fetch(server.url+'/api/local/agents/claude/allow-always')).status,404);
  assert.equal(approvals,0);
  assert.equal((await change('allow-always',server.url,initial.csrfToken)).status,200);
  assert.equal(approvals,1);
  assert.equal((await change('disconnect',server.url,initial.csrfToken)).status,200);
  assert.equal(connected.size,0);
});
