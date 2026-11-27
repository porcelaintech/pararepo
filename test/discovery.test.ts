import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionDiscovery } from '../src/discovery.ts';
import type { DiscoveryInput } from '../src/discovery.ts';

function fixture(t: { after: (f: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), 'pararepo-host-sessions-'));
  const d = new SessionDiscovery(home);
  t.after(() => {
    d.close();
    rmSync(home, { recursive: true, force: true });
  });
  const event: DiscoveryInput = {
    host: 'codex',
    sessionId: 'session-A',
    cwd: home,
    event: 'UserPromptSubmit',
    turnId: 'turn-1',
  };
  return { d, home, event };
}
test('new installation is explicit, durable and idempotent; already-running work is not claimed', (t) => {
  const { d, home, event } = fixture(t);
  assert.throws(() => d.record(event), { code: 'discovery_not_installed' });
  assert.equal(d.install(100), 100);
  const existing = d.record({ ...event, event: 'PreToolUse' });
  assert.equal(existing.preexisting, true);
  assert.equal(existing.eligibleForNew, false);
  assert.throws(
    () =>
      d.resolve({
        host: 'codex',
        sessionToken: existing.sessionToken,
        environment: {},
        requireEligible: true,
      }),
    { code: 'preexisting_work' },
  );
  const resumed = new SessionDiscovery(home);
  try {
    assert.equal(resumed.install(10000), 100);
    const next = resumed.record({ ...event, turnId: 'turn-2' });
    assert.equal(next.preexisting, true);
    assert.equal(next.eligibleForNew, true);
    assert.equal(next.sessionToken, existing.sessionToken);
    assert.deepEqual(
      d.resolve({ host: 'codex', sessionToken: next.sessionToken, environment: {}, requireEligible: true }),
      {
        host: 'codex',
        key: 'codex:session-A',
        sessionId: 'session-A',
        turnId: 'turn-2',
        promptTurnId: 'turn-2',
        promptSequence: next.promptSequence,
        promptEnded: false,
        cwd: home,
        eligibleForNew: true,
        preexisting: true,
      },
    );
    assert.ok(next.promptSequence > 0);
    assert.equal(resumed.record({ ...event, turnId: 'turn-2' }).promptSequence, next.promptSequence);
    assert.ok(resumed.record({ ...event, turnId: undefined }).promptSequence > next.promptSequence);
  } finally {
    resumed.close();
  }
});
test('same-directory sessions are distinct and caller-provided identity alone cannot select one', (t) => {
  const { d, event } = fixture(t);
  d.install();
  const a = d.record(event);
  const b = d.record({ ...event, sessionId: 'session-B' });
  assert.notEqual(a.sessionToken, b.sessionToken);
  assert.throws(() => d.resolve({ host: 'codex', environment: {}, claimedSessionId: 'session-B' }), {
    code: 'host_session_unverified',
  });
  assert.equal(d.resolve({ host: 'codex', environment: { CODEX_THREAD_ID: a.sessionId } }).key, a.key);
  assert.equal(d.resolve({ host: 'codex', environment: {}, sessionToken: b.sessionToken }).key, b.key);
  assert.throws(
    () =>
      d.resolve({
        host: 'codex',
        sessionToken: b.sessionToken,
        environment: { CODEX_THREAD_ID: 'session-A' },
      }),
    { code: 'host_session_mismatch' },
  );
  assert.throws(
    () =>
      d.resolve({
        host: 'codex',
        sessionToken: b.sessionToken,
        environment: { CODEX_THREAD_ID: 'not-registered' },
      }),
    { code: 'host_session_unverified' },
  );
  assert.throws(
    () =>
      d.resolve({
        host: 'codex',
        sessionToken: b.sessionToken,
        claimedSessionId: 'session-A',
        environment: {},
      }),
    { code: 'host_session_mismatch' },
  );
});
test('host separation and tokens survive reopening, resuming a thread never implies a new Matrix', (t) => {
  const { d, event } = fixture(t);
  d.install();
  const a = d.record({ ...event, event: 'SessionStart', source: 'startup', turnId: undefined });
  assert.equal(a.preexisting, false);
  assert.equal(a.eligibleForNew, false);
  const b = d.record({
    ...event,
    host: 'claude',
    event: 'SessionStart',
    source: 'resume',
    turnId: undefined,
  });
  assert.equal(b.preexisting, true);
  assert.notEqual(a.sessionToken, b.sessionToken);
  assert.throws(() => d.resolve({ host: 'claude', sessionToken: a.sessionToken, environment: {} }), {
    code: 'host_session_mismatch',
  });
  assert.equal(
    d.resolve({ host: 'claude', sessionToken: b.sessionToken, environment: { CODEX_THREAD_ID: 'unrelated' } })
      .key,
    b.key,
  );
  assert.equal(d.resolve({host:'Updated Claude Brand',sessionToken:b.sessionToken,
    environment:{CODEX_THREAD_ID:a.sessionId}}).key,b.key);
  const first = d.record(event);
  const second = d.record({ ...event, turnId: 'turn-2' });
  const stop = d.record({ ...event, event: 'Stop', turnId: undefined });
  assert.equal(first.key, second.key);
  assert.equal(stop.turnId, second.turnId);
  assert.equal(stop.preexisting, false);
});
