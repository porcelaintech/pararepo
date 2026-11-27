import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { approveProfile } from '../src/profile.ts';
import { makeSharedOperations, materializeSharedResult } from '../src/remote-ops.ts';
import { discoverSharedBinding, registerShared, uploadCandidate, type SharedBinding } from '../src/shared.ts';
import { startServer } from '../src/server.ts';
import { GovernanceStore } from '../src/store.ts';
import { createHttpClient } from '../src/transport.ts';

function git(cwd: string, ...argv: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Temporary fixture',
      '-c',
      'user.email=fixture@invalid',
      '-c',
      'core.hooksPath=/dev/null',
      ...argv,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}
test('one HTTP authority checks uploaded source, batches peers and rechecks external changes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pararepo-peer-receive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = join(root, 'hub.git'),
    app = join(root, 'agent-one'),
    other = join(root, 'agent-two'),
    receiver = join(root, 'receiver'),
    state = join(root, 'state');
  for (const d of [hub, state]) mkdirSync(d);
  git(hub, 'init', '--bare', '-b', 'main');
  git(root, 'clone', hub, app);
  writeFileSync(join(app, 'product'), 'valid\n');
  git(app, 'add', 'product');
  git(app, 'commit', '-m', 'Initial product');
  git(app, 'push', 'origin', 'HEAD:refs/heads/main');
  const base = git(app, 'rev-parse', 'HEAD');
  git(root, 'clone', hub, other);
  git(root, 'clone', hub, receiver);
  const binding: SharedBinding = {
    repoId: 'checkout',
    authorityId: 'one-authority',
    targetRef: 'refs/heads/main',
    remote: 'origin',
  };
  registerShared(receiver, binding);
  assert.deepEqual(discoverSharedBinding(other, binding), binding);
  const profile = await approveProfile(state, {
    id: 'fixture',
    checks: [
      {
        id: 'product',
        label: 'Product directly verified',
        stages: ['fork', 'integration'],
        argv: [
          process.execPath,
          '-e',
          `const fs=require('node:fs');if(fs.readFileSync('product','utf8').trim()!=='valid')process.exit(5);fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/sample.txt',fs.readFileSync('product'));`,
        ],
        output: { type: 'file', label: 'Product result', path: 'sample.txt' },
      },
    ],
  });
  const store = new GovernanceStore(join(state, 'authority.sqlite'));
  t.after(() => store.close());
  store.registerRepo({
    id: binding.repoId,
    name: 'Checkout',
    authority: binding.authorityId,
    trustedHead: base,
    observedHead: base,
  });
  const api = makeSharedOperations({
    store,
    stateRoot: state,
    workRoot: join(root, 'work'),
    getLocalRepo: (id) => (id === binding.repoId ? { binding, cwd: receiver, profileDigest: profile } : null),
  });
  const token = randomBytes(32).toString('hex');
  const server = await startServer({ ...api, writeToken: token, overview: () => ({}) });
  t.after(() => server.close());
  const call = createHttpClient({ url: server.url, token });
  for (const id of ['empty-task', 'included-task']) {
    await call('pararepo_shared_begin', { id, title: id, repoIds: [binding.repoId],
      contract: {scope:'First requirement', acceptance:'The first requirement file exists'} });
  }
  for (const [i, dir] of [
    [1, app],
    [2, other],
  ] as const) {
    const matrix = 'requirement-' + i;
    await call('pararepo_shared_begin', {
      id: matrix,
      title: matrix,
      contract: {scope:matrix, acceptance:'The corresponding requirement file exists'},
      repoIds: [binding.repoId],
      sessionId: 'native-' + i,
    });
    writeFileSync(join(dir, 'requirement-' + i), matrix);
    git(dir, 'add', 'requirement-' + i);
    git(dir, 'commit', '-m', matrix);
    const upload = uploadCandidate(dir, binding, { commit: git(dir, 'rev-parse', 'HEAD') });
    const submitted = { repoId: binding.repoId, matrixId: matrix, revision: 1, base, candidate: upload.commit };
    const rsp = (await call('pararepo_shared_submit', submitted)) as { state: string };
    assert.equal(rsp.state, 'queued');
    assert.deepEqual(await call('pararepo_shared_submit', submitted), rsp);
  }
  const request = { repoId: binding.repoId, key: 'receive-ready-work' };
  const result = (await call('pararepo_shared_receive', request)) as {
    source: string;
    accepted: { requestId: string }[];
    outputs: unknown[];
  };
  assert.equal(result.accepted.length, 2);
  assert.equal(result.outputs.length, 1);
  assert.equal(git(hub, 'rev-parse', 'refs/heads/main'), result.source);
  assert.equal(store.getRepo(binding.repoId).trustedHead, result.source);
  assert.equal(store.getMatrix('requirement-1').acceptedSources.checkout, result.source);
  assert.equal(store.getMatrix('requirement-2').acceptedSources.checkout, result.source);
  assert.equal(git(hub, 'show', 'main:requirement-2'), 'requirement-2');
  assert.deepEqual(await call('pararepo_shared_receive', request), result);
  // A different task advanced the target. Its source cannot make an untouched fork count as work.
  const submission = { repoId: binding.repoId, matrixId: 'empty-task', revision: 1, base, candidate: base };
  await assert.rejects(call('pararepo_shared_submit', submission), {code:'empty_submission'});
  const legacy = store.enqueue({ repoId: binding.repoId, matrixId:'empty-task', revision:1, base:result.source,
    candidate:base, profile, evidenceId:'legacy-empty' });
  await assert.rejects(call('pararepo_shared_receive', {repoId:binding.repoId, key:'legacy-empty'}), {code:'empty_submission'});
  assert.equal(store.getRequest(legacy.id).state, 'withdrawn');
  assert.deepEqual(store.getMatrix('empty-task').acceptedSources, {});
  assert.equal(git(hub, 'rev-parse', 'main'), result.source);
  // A real fork can already be part of the target and independently pass its own checks.
  await call('pararepo_shared_submit', {...submission, matrixId:'included-task', candidate:git(app,'rev-parse','HEAD')});
  await call('pararepo_shared_receive', {repoId:binding.repoId, key:'included-task'});
  assert.equal(store.getMatrix('included-task').acceptedSources.checkout, result.source);
  const delivered = (await call('pararepo_shared_result', {
    repoId: binding.repoId,
    requestId: result.accepted[0].requestId,
    checkId: 'product',
  })) as { source: string; data: string };
  assert.equal(delivered.source, result.source);
  assert.equal(Buffer.from(delivered.data, 'base64').toString(), 'valid\n');
  const native = await materializeSharedResult({
    call,
    repoId: binding.repoId,
    requestId: result.accepted[0].requestId,
    checkId: 'product',
    directory: join(other, 'local-results'),
  });
  assert.equal(readFileSync(native.path, 'utf8'), 'valid\n');
  git(other, 'fetch', 'origin', 'main');
  git(other, 'merge', '--ff-only', 'FETCH_HEAD');
  await call('pararepo_shared_begin', {
    id: 'queued-before-external',
    title: 'Enqueued before an external update',
    contract: {scope:'Independent queued work', acceptance:'The further file contains independent'},
    repoIds: [binding.repoId],
  });
  writeFileSync(join(other, 'further'), 'independent\n');
  git(other, 'add', 'further');
  git(other, 'commit', '-m', 'Independent queued work');
  const laterUpload = uploadCandidate(other, binding, { commit: git(other, 'rev-parse', 'HEAD') });
  await call('pararepo_shared_submit', {
    repoId: binding.repoId,
    matrixId: 'queued-before-external',
    revision: 1,
    base: result.source,
    candidate: laterUpload.commit,
  });
  git(app, 'pull', '--ff-only', 'origin', 'main');
  writeFileSync(join(app, 'product'), 'invalid');
  git(app, 'add', 'product');
  git(app, 'commit', '-m', 'Unvalidated external commit');
  git(app, 'push', 'origin', 'HEAD:main');
  const wrong = git(app, 'rev-parse', 'HEAD');
  const observed = (await call('pararepo_shared_observe', { repoId: binding.repoId })) as {
    observedHead: string;
    trustedHead: string;
  };
  assert.equal(observed.observedHead, wrong);
  assert.equal(observed.trustedHead, result.source);
  await assert.rejects(call('pararepo_shared_review_external', { repoId: binding.repoId, observed: wrong }));
  assert.equal(store.getRepo(binding.repoId).trustedHead, result.source);
  writeFileSync(join(app, 'product'), 'valid\n');
  git(app, 'add', 'product');
  git(app, 'commit', '-m', 'Repaired external source');
  git(app, 'push', 'origin', 'HEAD:main');
  const right = git(app, 'rev-parse', 'HEAD');
  const verified = (await call('pararepo_shared_review_external', {
    repoId: binding.repoId,
    observed: right,
  })) as { state: string };
  assert.equal(verified.state, 'verified');
  assert.equal(store.getRepo(binding.repoId).trustedHead, right);
  const recovered = (await call('pararepo_shared_receive', {
    repoId: binding.repoId,
    key: 'receive-after-external',
  })) as { source: string };
  assert.equal(git(hub, 'rev-parse', 'main'), recovered.source);
  assert.equal(git(hub, 'show', 'main:further'), 'independent');
  assert.equal(store.getMatrix('queued-before-external').acceptedSources.checkout, recovered.source);
  for (const [name, dir] of [
    ['left', app],
    ['right', other],
  ] as const) {
    git(dir, 'pull', '--ff-only', 'origin', 'main');
    await call('pararepo_shared_begin', { id: name, title: name, repoIds: [binding.repoId],
      contract: {scope:'Shared setting', acceptance:'Setting reads ' + name} });
    writeFileSync(join(dir, 'shared-setting'), name);
    git(dir, 'add', 'shared-setting');
    git(dir, 'commit', '-m', 'Propose independent ' + name);
    const source = uploadCandidate(dir, binding, { commit: git(dir, 'rev-parse', 'HEAD') });
    await call('pararepo_shared_submit', {
      repoId: binding.repoId,
      matrixId: name,
      revision: 1,
      base: recovered.source,
      candidate: source.commit,
    });
  }
  const split = (await call('pararepo_shared_receive', {
    repoId: binding.repoId,
    key: 'split-incompatible-batch',
  })) as { accepted: { matrixId: string }[] };
  assert.deepEqual(
    split.accepted.map((x) => x.matrixId),
    ['left'],
  );
  assert.equal(git(hub, 'show', 'main:shared-setting'), 'left');
  assert.deepEqual(store.getMatrix('right').acceptedSources, {});
});

test('one remote requirement over two independent repositories delivers one checked user result', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pararepo-multirepo-rpc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state);
  const store = new GovernanceStore(join(state, 'authority.sqlite'));
  t.after(() => store.close());
  const script = `
    const fs=require('node:fs'), path=require('node:path');
    const roots=process.env.PARAREPO_SOURCES_DIR;
    if(fs.existsSync(path.join(roots,'web','contract')) && fs.existsSync(path.join(roots,'api','contract'))) {
      if(fs.readFileSync(path.join(roots,'web','contract'),'utf8')!==fs.readFileSync(path.join(roots,'api','contract'),'utf8'))process.exit(5)
      fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/result.csv','month,total\\nMarch,42\\n')
    }else{fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/result.csv','single source checked')}
  `;
  const profile = await approveProfile(state, {
    id: 'csv',
    checks: [
      {
        id: 'csv',
        label: 'March statement',
        stages: ['fork', 'integration'],
        argv: [process.execPath, '-e', script],
        output: { type: 'file', label: 'March.csv', path: 'result.csv' },
      },
    ],
  });
  const peers: Record<
    string,
    { cwd: string; agent: string; binding: SharedBinding; profileDigest: string; base: string }
  > = {};
  for (const id of ['web', 'api']) {
    const hub = join(root, id + '.git'),
      agent = join(root, id + '-agent'),
      cwd = join(root, id + '-receiver');
    git(root, 'init', '--bare', '-b', 'main', hub);
    git(root, 'clone', hub, agent);
    writeFileSync(join(agent, 'contract'), 'initial');
    git(agent, 'add', 'contract');
    git(agent, 'commit', '-m', 'Seed');
    git(agent, 'push', 'origin', 'HEAD:main');
    git(root, 'clone', hub, cwd);
    const binding = { repoId: id, authorityId: 'one-receiver', remote: 'origin', targetRef: 'refs/heads/main' },
      base = git(agent, 'rev-parse', 'HEAD');
    registerShared(cwd, binding);
    store.registerRepo({ id, authority: 'target-' + id, name: id, trustedHead: base, observedHead: base });
    peers[id] = { cwd, agent, binding, base, profileDigest: profile };
  }
  const ops = makeSharedOperations({ store, stateRoot: state, getLocalRepo: (id) => peers[id] });
  const token = randomBytes(32).toString('hex'),
    server = await startServer({ ...ops, writeToken: token, overview: () => ({}) });
  t.after(() => server.close());
  const call = createHttpClient({ url: server.url, token });
  await call('pararepo_shared_begin', {
    id: 'export',
    title: 'Export selected month',
    contract: {scope:'Monthly export', acceptance:'Both repositories agree on the month field'},
    repoIds: ['web', 'api'],
    sessionId: 'owner',
  });
  for (const id of ['web', 'api']) {
    const peer = peers[id];
    writeFileSync(join(peer.agent, 'contract'), 'month');
    git(peer.agent, 'add', 'contract');
    git(peer.agent, 'commit', '-m', 'Agreement on month');
    const upload = uploadCandidate(peer.agent, peer.binding, { commit: git(peer.agent, 'rev-parse', 'HEAD') });
    await call('pararepo_shared_submit', {
      repoId: id,
      matrixId: 'export',
      revision: 1,
      base: peer.base,
      candidate: upload.commit,
    });
    await call('pararepo_shared_receive', { repoId: id, key: 'accept-' + id });
    if (id === 'web') {
      assert.equal(store.getMatrix('export').stage, 'partial');
      await assert.rejects(call('pararepo_shared_finish', { matrixId: 'export', revision: 1 }), /repository/i);
    }
  }
  const args = { matrixId: 'export', revision: 1 };
  const final = (await call('pararepo_shared_finish', args)) as {
    sources: Record<string, string>;
    outputs: { repoId: string; requestId: string; checkId: string }[];
  };
  assert.equal(store.getMatrix('export').stage, 'delivered');
  assert.deepEqual(Object.keys(final.sources).sort(), ['api', 'web']);
  assert.deepEqual(await call('pararepo_shared_finish', args), final);
  const item = final.outputs[0];
  const doc = await materializeSharedResult({ call, ...item, directory: join(root, 'native-download') });
  assert.equal(readFileSync(doc.path, 'utf8'), 'month,total\nMarch,42\n');
});
