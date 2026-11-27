import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { LocalRuntime } from '../src/local.ts';
import { startServer } from '../src/server.ts';

test('dashboard waits cheaply for committed changes, refreshes directly, and closes outstanding requests', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pararepo-overview-'));
  const reader = new LocalRuntime(home);
  const writer = new LocalRuntime(home);
  let snapshots = 0;
  let versionReads = 0;
  const server = await startServer({
    operations: [], handler: () => null,
    overviewVersion: () => { versionReads++; return reader.overviewVersion(); },
    overview: () => { snapshots++; return reader.overview(); },
  });
  let closed = false;
  const lifetime = new AbortController();
  const request = (version?: string) => fetch(server.url + '/api/overview' + (version ? '?since=' + version : ''),
    { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(4000)]) });
  const snapshot = async (response: Response) => ({
    version: response.headers.get('X-Pararepo-Overview-Version')!,
    data: await response.json(),
  });
  async function waitForVersionRead(previous: number) {
    for (let i = 0; versionReads === previous && i < 100; i++) await delay(5);
    assert.ok(versionReads > previous);
  }
  try {
    const before = await snapshot(await request());
    assert.match(before.version, /^[a-f0-9]{64}$/u);
    const reads = versionReads;
    const next = request(before.version);
    void next.catch(() => {});
    await waitForVersionRead(reads);
    await delay(400);
    assert.equal(snapshots, 1);
    const started = performance.now();
    writer.store.createMatrix({id: 'fresh', title: 'New report', target: 'research', repoIds: []});
    const after = await snapshot(await next);
    assert.ok(performance.now() - started < 1800, 'A change should arrive before the legacy poll');
    assert.notEqual(after.version, before.version);
    assert.equal(after.data.matrices[0].id, 'fresh');

    const direct = await snapshot(await request());
    assert.equal(direct.version, after.version);
    const secondWait = versionReads;
    const nextRuntime = request(direct.version);
    void nextRuntime.catch(() => {});
    await waitForVersionRead(secondWait);
    writer.db.prepare('INSERT INTO registration_issues VALUES(?,?,?,?,?)').run(
      'diagnostic', 'Registration attempt', '[]', 'registration', new Date().toISOString());
    const runtime = await snapshot(await nextRuntime);
    assert.equal(runtime.data.registrationIssues[0].id, 'diagnostic');

    const lastRead = versionReads;
    const pending = assert.rejects(request(runtime.version));
    await waitForVersionRead(lastRead);
    await server.close();
    closed = true;
    await pending;
  } finally {
    lifetime.abort();
    if (!closed) await server.close();
    writer.close();
    reader.close();
    rmSync(home, {recursive: true, force: true});
  }
});
