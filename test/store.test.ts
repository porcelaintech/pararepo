import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GovernanceStore } from '../src/store.ts';
import type { Claim, Delivery, Dependency } from '../src/store.ts';

function repository(db: GovernanceStore, id = 'web') {
  return db.registerRepo({
    id,
    authority: 'git://sample/' + id,
    name: id,
    trustedHead: 'v0',
    observedHead: 'v0',
  });
}
function requirement(db: GovernanceStore, id: string, repoIds = ['web'], dependencies: Dependency[] = []) {
  return db.createMatrix({ id, title: id, sessionId: 'chat', repoIds, dependencies });
}
function queue(db: GovernanceStore, matrixId: string, repoId = 'web', resources: string[] = []) {
  return db.enqueue({
    id: [matrixId, repoId].join('-'),
    matrixId,
    revision: 1,
    repoId,
    base: 'v0',
    candidate: 'fork-' + matrixId,
    resources,
    evidenceId: 'local-' + matrixId,
  });
}
function accept(db: GovernanceStore, claim: Claim, newHead = 'combined') {
  return db.recordBatchAcceptance({
    claimId: claim.claimId,
    token: claim.token,
    oldHead: claim.requests[0].base,
    newHead,
    receipts: claim.requests.map((q) => ({
      requestId: q.id,
      candidate: q.candidate,
      acceptedHead: newHead,
      evidenceId: 'integration:' + newHead,
    })),
  });
}
function result(sources: Record<string, string>): Delivery {
  return {
    evidenceId: 'attempt-with-real-output',
    summary: '导出文件与本次固定来源匹配',
    sources,
    outputs: [{ kind: 'file', label: '导出结果', reference: 'files/export.csv' }],
  };
}
test('cross-connection claiming is all-or-nothing and persists after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pararepo-store-')),
    file = join(dir, 'authority.db');
  const a = new GovernanceStore(file),
    b = new GovernanceStore(file);
  try {
    for (const r of ['web', 'api', 'other']) repository(a, r);
    for (const [m, r] of [
      ['w', 'web'],
      ['a', 'api'],
      ['o', 'other'],
    ])
      requirement(a, m, [r]);
    queue(a, 'w', 'web', ['browser']);
    queue(a, 'a', 'api', ['browser', 'database']);
    queue(a, 'o', 'other', ['database']);
    const first = a.claimNext({ owner: 'laptop', key: 'w' })!;
    assert.deepEqual(
      first.requests.map((x) => x.matrixId),
      ['w'],
    );
    const second = b.claimNext({ owner: 'cloud', key: 'o' })!;
    assert.deepEqual(
      second.requests.map((x) => x.matrixId),
      ['o'],
    );
    assert.equal(b.claimNext({ owner: 'other', key: 'none' }), null);
    assert.equal(a.getOverview().queue.find((q) => q.matrixId === 'a')?.eligiblePosition, 1);
    const idem = b.claimNext({ owner: 'laptop', key: 'w' })!;
    assert.equal(idem.token, first.token);
    assert.equal(JSON.stringify(b.getOverview()).includes(first.token), false);
    b.releaseClaim({
      claimId: first.claimId,
      token: first.token,
      reason: 'released by owner after verifying side effects',
    });
    const replacement = a.claimNext({ owner: 'laptop', key: 'w-again' })!;
    assert.ok(replacement.epoch > first.epoch);
    assert.throws(() => accept(b, first), /stale/);
    accept(b, replacement);
    assert.equal(a.getMatrix('w').stage, 'accepted');
    assert.equal(a.getRepo('web').trustedHead, 'combined');
    const c = new GovernanceStore(file);
    try {
      assert.equal(c.getMatrix('w').acceptedSources.web, 'combined');
      assert.ok(c.events(0).length > 0);
    } finally {
      c.close();
    }
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('cross-repository work seals only after exact sources, evidence, and all repositories are accepted', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    repository(db, 'api');
    requirement(db, 'export', ['api', 'web']);
    queue(db, 'export');
    queue(db, 'export', 'api');
    const w = db.claimNext({ owner: 'first', key: 'w' })!;
    accept(db, w, 'web-v1');
    assert.equal(db.getMatrix('export').stage, 'partial');
    assert.throws(
      () => db.closeMatrix({ matrixId: 'export', revision: 1, delivery: result({ web: 'web-v1' }) }),
      /complete accepted/,
    );
    const a = db.claimNext({ owner: 'second', key: 'a' })!;
    accept(db, a, 'api-v1');
    assert.equal(db.getMatrix('export').stage, 'accepted');
    assert.throws(
      () =>
        db.closeMatrix({
          matrixId: 'export',
          revision: 1,
          delivery: result({ api: 'wrong', web: 'web-v1' }),
        }),
      /exact/,
    );
    const delivery = result({ api: 'api-v1', web: 'web-v1' }),
      input = { matrixId: 'export', revision: 1, delivery };
    db.closeMatrix(input);
    const cursor = db.getOverview().eventsCursor;
    db.closeMatrix(input);
    assert.equal(db.getOverview().eventsCursor, cursor);
    assert.deepEqual(db.getMatrix('export').delivery, delivery);
    assert.deepEqual(db.activeMatricesForSession('chat'), []);
    assert.throws(
      () => db.closeMatrix({ ...input, delivery: { ...delivery, summary: 'changed' } }),
      /sealed/,
    );
  } finally {
    db.close();
  }
});
test('one batch advances a source once and cannot omit a Matrix or substitute a candidate', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    for (const m of ['a', 'b']) {
      requirement(db, m);
      queue(db, m);
    }
    const c = db.claimNext({ owner: 'o', key: 'batch', batchLimit: 5 })!;
    assert.equal(c.requests.length, 2);
    const input = {
      claimId: c.claimId,
      token: c.token,
      oldHead: 'v0',
      newHead: 'v1',
      receipts: c.requests.map((q) => ({
        requestId: q.id,
        candidate: q.candidate,
        acceptedHead: 'v1',
        evidenceId: 'verified',
      })),
    };
    assert.throws(
      () => db.recordBatchAcceptance({ ...input, receipts: input.receipts.slice(1) }),
      /every claimed/,
    );
    assert.throws(
      () =>
        db.recordBatchAcceptance({
          ...input,
          receipts: input.receipts.map((q) => ({ ...q, candidate: 'another' })),
        }),
      /source mismatch/,
    );
    assert.equal(db.getRepo('web').trustedHead, 'v0');
    db.recordBatchAcceptance(input);
    db.recordBatchAcceptance(input);
    assert.equal(db.events().filter((e) => e.event === 'repo.trusted').length, 1);
    assert.equal(db.events().filter((e) => e.event === 'request.accepted').length, 2);
    assert.equal(db.getMatrix('a').acceptedSources.web, 'v1');
    assert.equal(db.getMatrix('b').acceptedSources.web, 'v1');
  } finally {
    db.close();
  }
});
test('external moves block old claims and do not replace trusted source without proof', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    requirement(db, 'change');
    const q = queue(db, 'change');
    const c = db.claimNext({ owner: 'agent', key: 'first' })!;
    db.observeHead({ repoId: 'web', expectedObserved: 'v0', head: 'external' });
    assert.throws(() => accept(db, c), /base changed/);
    assert.equal(db.getRepo('web').trustedHead, 'v0');
    assert.throws(() => db.observeHead({ repoId: 'web', head: 'v0', expectedObserved: 'v0' }), /reread/);
    assert.throws(
      () => db.trustObserved({ repoId: 'web', expectedTrusted: 'v0', head: 'external', evidence: '' }),
      /evidence/,
    );
    db.releaseClaim({ claimId: c.claimId, token: c.token, reason: 'reconciled against external head' });
    db.trustObserved({
      repoId: 'web',
      expectedTrusted: 'v0',
      head: 'external',
      evidence: 'verified-external',
    });
    assert.equal(db.claimNext({ owner: 'agent', key: 'new' }), null);
    db.withdraw({ requestId: q.id, reason: 'reintegrate external head' });
    db.enqueue({
      id: 'new-candidate',
      matrixId: 'change',
      revision: 1,
      repoId: 'web',
      base: 'external',
      candidate: 'updated',
      evidenceId: 'local-recheck',
    });
    assert.equal(db.claimNext({ owner: 'agent', key: 'valid' })!.requests[0].base, 'external');
  } finally {
    db.close();
  }
});
test('fixed result dependencies can be revoked and a Matrix revision cannot silently change a queued input', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    requirement(db, 'producer');
    const dep = { producerId: 'producer', revision: 1, outputKey: 'schema', qualification: 'contract' };
    requirement(db, 'consumer', ['web'], [dep]);
    queue(db, 'consumer');
    assert.equal(db.claimNext({ owner: 'o', key: 'empty' }), null);
    assert.equal(db.getOverview().queue[0].eligiblePosition, null);
    assert.throws(
      () => db.reviseMatrix({ id: 'consumer', expectedRevision: 1, title: 'new', reason: 'more scope' }),
      /withdraw/,
    );
    assert.throws(
      () =>
        db.reviseMatrix({
          id: 'producer',
          expectedRevision: 1,
          dependencies: [{ ...dep, producerId: 'consumer' }],
          reason: 'would cycle',
        }),
      /cyclic/,
    );
    db.recordResult({ ...dep, evidenceId: 'schema-v1-proof' });
    const c = db.claimNext({ owner: 'o', key: 'ready' })!;
    db.revokeResult({ ...dep, reason: 'invalid published contract' });
    assert.throws(() => accept(db, c), /dependency/);
    assert.throws(() => db.recordResult({ ...dep, evidenceId: 'new-proof' }), /changed or revoked/);
    db.releaseClaim({ claimId: c.claimId, token: c.token, reason: 'verified no publication' });
    db.withdraw({ requestId: 'consumer-web', reason: 'different requirement' });
    const m = db.reviseMatrix({
      id: 'consumer',
      expectedRevision: 1,
      dependencies: [],
      reason: 'new behavior',
    });
    assert.equal(m.revision, 2);
    assert.throws(
      () => db.recordStage({ matrixId: 'consumer', revision: 1, stage: 'developing' }),
      /permitted/,
    );
  } finally {
    db.close();
  }
});
test('actual use, frozen artifacts, and repository acceptance are distinct', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    db.createMatrix({ id: 'ship', title: 'archive', repoIds: ['web'], target: 'release' });
    queue(db, 'ship');
    accept(db, db.claimNext({ owner: 'o', key: 'a' })!);
    const close = { matrixId: 'ship', revision: 1, delivery: result({ web: 'combined' }) };
    assert.throws(() => db.closeMatrix(close), /frozen artifact/);
    db.recordReleaseArtifacts({
      matrixId: 'ship',
      revision: 1,
      artifacts: [
        {
          id: 'r1',
          repoId: 'web',
          label: 'v1',
          source: 'combined',
          evidenceId: 'frozen manifest',
        },
      ],
    });
    db.closeMatrix(close);
    assert.equal(db.getOverview().artifacts[0].inUse, false);
    db.recordUse({
      repoId: 'web',
      artifactId: 'r1',
      expectedArtifactId: null,
      observedAt: '2026-11-20T00:00:00Z',
      evidenceId: 'actual-use',
      missing: [],
    });
    assert.equal(db.getOverview().artifacts[0].inUse, true);
    assert.deepEqual(db.getRepo('web').versionDiff, { artifactId: 'r1', missing: [] });
    db.observeHead({ repoId: 'web', head: 'external', expectedObserved: 'combined' });
    assert.equal(db.getRepo('web').versionDiff, null);
  } finally {
    db.close();
  }
});

test('simultaneous independent processes can serialize only one claim for a repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pararepo-race-')),
    file = join(dir, 'authority.db');
  const db = new GovernanceStore(file);
  try {
    repository(db);
    requirement(db, 'one');
    queue(db, 'one');
    const run = promisify(execFile);
    const script = `
      import { GovernanceStore } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
      const store=new GovernanceStore(process.argv[1]);
      const c=store.claimNext({owner:process.argv[2],key:'first'});
      console.log(c?.claimId??'waiting');store.close();
    `;
    const results = await Promise.all(
      ['local', 'cloud'].map((owner) =>
        run(process.execPath, ['--input-type=module', '--eval', script, file, owner]),
      ),
    );
    assert.equal(results.filter((r) => r.stdout.trim() !== 'waiting').length, 1);
    assert.equal(db.events().filter((e) => e.event === 'claim.granted').length, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('opaque repository identifiers always require real accepted receipts', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db, 'constructor');
    requirement(db, 'special', ['constructor']);
    assert.throws(
      () => db.closeMatrix({ matrixId: 'special', revision: 1, delivery: result({}) }),
      /complete accepted/,
    );
    queue(db, 'special', 'constructor');
    accept(db, db.claimNext({ owner: 'agent', key: 'special' })!);
    db.closeMatrix({ matrixId: 'special', revision: 1, delivery: result({ constructor: 'combined' }) });
  } finally {
    db.close();
  }
});

test('revalidating a queued candidate atomically replaces the old request and preserves the candidate identity', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    requirement(db, 'change');
    queue(db, 'change');
    const input = {
      requestId: 'change-web',
      expectedBase: 'v0',
      newBase: 'v1',
      evidenceId: 'revalidated',
      newId: 'replacement',
    };
    assert.throws(() => db.rebaseQueued(input), /before enqueueing/);
    assert.equal(db.getRequest('change-web').state, 'queued');
    db.observeHead({ repoId: 'web', head: 'v1', expectedObserved: 'v0' });
    db.trustObserved({ repoId: 'web', head: 'v1', expectedTrusted: 'v0', evidence: 'actual-observation' });
    const first = db.rebaseQueued(input);
    assert.equal(first.candidate, 'fork-change');
    assert.equal(first.base, 'v1');
    assert.equal(db.getRequest('change-web').state, 'withdrawn');
    assert.deepEqual(db.rebaseQueued(input), first);
    assert.throws(() => db.rebaseQueued({ ...input, newId: 'another' }), /already replaced/);
  } finally {
    db.close();
  }
});

test('an execution proof binds one Matrix identity and revision even when requirements have identical wording', () => {
  const db = new GovernanceStore(':memory:');
  try {
    repository(db);
    const details = { title: 'export', repoIds: ['web'] };
    const a = db.createMatrix({ id: 'one', ...details });
    const b = db.createMatrix({ id: 'two', ...details });
    assert.notEqual(a.digest, b.digest);
    assert.equal(db.createMatrix({ id: 'one', ...details }).digest, a.digest);
    const revised = db.reviseMatrix({
      id: a.id,
      expectedRevision: 1,
      reason: 'reconfirmed against changed external circumstances',
    });
    assert.notEqual(revised.digest, a.digest);
  } finally {
    db.close();
  }
});

test('a short durable publication reservation protects dependencies while recording later external observations faithfully', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pararepo-publish-')),
    file = join(dir, 'authority.db');
  const db = new GovernanceStore(file),
    observer = new GovernanceStore(file);
  try {
    repository(db);
    requirement(db, 'api');
    const dep = { producerId: 'api', revision: 1, outputKey: 'schema', qualification: 'reviewed' };
    db.recordResult({ ...dep, evidenceId: 'schema-receipt' });
    requirement(db, 'consumer', ['web'], [dep]);
    queue(db, 'consumer');
    const c = db.claimNext({ owner: 'worker', key: 'accept' })!;
    db.reservePublication({ claimId: c.claimId, token: c.token });
    observer.reservePublication({ claimId: c.claimId, token: c.token });
    assert.throws(
      () => observer.revokeResult({ ...dep, reason: 'producer is correcting the result' }),
      /reconcile publication/,
    );
    observer.observeHead({ repoId: 'web', expectedObserved: 'v0', head: 'later-external' });
    assert.throws(
      () =>
        observer.trustObserved({
          repoId: 'web',
          expectedTrusted: 'v0',
          head: 'later-external',
          evidence: 'observed',
        }),
      /reconcile publication/,
    );
    accept(db, c, 'accepted-first');
    const r = observer.getRepo('web');
    assert.equal(r.trustedHead, 'accepted-first');
    assert.equal(r.observedHead, 'later-external');
    observer.revokeResult({ ...dep, reason: 'producer corrected result' });
    observer.trustObserved({
      repoId: 'web',
      expectedTrusted: 'accepted-first',
      head: 'later-external',
      evidence: 'verified',
    });
    assert.equal(db.getMatrix('consumer').acceptedSources.web, 'accepted-first');
    assert.equal(db.getRepo('web').trustedHead, 'later-external');
  } finally {
    db.close();
    observer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
