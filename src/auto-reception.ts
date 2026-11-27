import { randomUUID } from 'node:crypto';
import type { LocalRuntime } from './local.ts';
import { GovernanceError } from './git.ts';
import { receiveNext } from './workflow.ts';

const prefix = 'auto-receive:';

export function configureAutoReception(rt: LocalRuntime, repoId: string, enabled: boolean) {
  if (rt.root(repoId).shared) throw new Error('Configure automatic reception on a local authority repository.');
  if (enabled) rt.writeJournal(prefix + repoId, true);
  else rt.db.prepare('DELETE FROM journal WHERE id=?').run(prefix + repoId);
  return { repoId, automaticReception: enabled };
}

export function startAutoReception(rt: LocalRuntime, intervalMs = 500) {
  const running = new Map<string, Promise<void>>();
  const retryAt = new Map<string, number>();
  const waiting = new Map<string, { version: string; until: number }>();
  let stopping = false;
  const tick = () => {
    const configured = rt.db.prepare('SELECT substr(id, ?) AS repo FROM journal WHERE id LIKE ?')
      .all(prefix.length + 1, prefix + '%');
    for (const { repo } of configured) {
      const repoId = String(repo);
      const previous = waiting.get(repoId);
      if (running.has(repoId) || (retryAt.get(repoId) ?? 0) > Date.now() ||
          (previous && previous.until > Date.now() && previous.version === rt.store.changeVersion()) ||
          !rt.store.receptionQueue(repoId).length) continue;
      const run = (async () => {
        try {
          while (!stopping && rt.readJournal(prefix + repoId) && rt.store.receptionQueue(repoId).length) {
            const result = await receiveNext(rt, { repoId, owner: 'automatic-reception', key: randomUUID() });
            if (result.state === 'waiting') {
              // Ledger changes wake blocked work early. Conflict edits live in Git,
              // so periodically recheck them even without a new ledger event.
              waiting.set(repoId, { version: rt.store.changeVersion(), until: Date.now() + 2_000 });
              break;
            }
          }
        } catch (error) {
          if (!(error instanceof GovernanceError && error.code === 'operation_busy'))
            retryAt.set(repoId, Date.now() + 5_000);
        } finally {
          running.delete(repoId);
        }
      })();
      running.set(repoId, run);
    }
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return async () => {
    stopping = true;
    clearInterval(timer);
    await Promise.all(running.values());
  };
}
