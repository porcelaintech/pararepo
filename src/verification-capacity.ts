import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { safeId } from './profile.ts';

type Job = { seq: number; id: string; phase: string; resources: string };
function openGate(state: string) {
  const dir = join(state, 'verification-capacity');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'queue.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS limits(repo TEXT PRIMARY KEY,slots INTEGER NOT NULL CHECK(slots>0));
    CREATE TABLE IF NOT EXISTS jobs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,phase TEXT NOT NULL,resources TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_demands(job TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(job,digest));
    CREATE TRIGGER IF NOT EXISTS forget_job_demands AFTER DELETE ON jobs BEGIN DELETE FROM job_demands WHERE job=OLD.id; END;
    CREATE TABLE IF NOT EXISTS recoveries(job TEXT PRIMARY KEY,evidence TEXT NOT NULL,at TEXT NOT NULL);`);
  return { db, dir };
}
function tx<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = work();
    db.exec('COMMIT');
    return value;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
function jobs(db: DatabaseSync): Job[] {
  return db.prepare('SELECT * FROM jobs ORDER BY seq').all() as unknown as Job[];
}
function leaseFile(dir: string, id: string) {
  return join(dir, id + '.lease.sqlite');
}
// A lost owner can leave an already started child process behind. Keep its allocation until reconciliation.
function ownerPresent(dir: string, id: string): boolean {
  const d = new DatabaseSync(leaseFile(dir, id));
  try {
    d.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK');
    return false;
  } catch (e) {
    if ((e as { errcode?: number }).errcode === 5) return true;
    throw e;
  } finally {
    d.close();
  }
}
function resourceNames(row: Job): string[] {
  return JSON.parse(row.resources);
}
// An assigned queue item can outlive its worker. Only a live verification
// lease links a background execution to the exact revision and repository.
export function runningVerifications(state: string) {
  const runs = new Map<string, Set<string>>();
  if (!existsSync(join(state, 'verification-capacity', 'queue.sqlite'))) return runs;
  const { db, dir } = openGate(state);
  try {
    return tx(db, () => {
      const rows = db.prepare(`SELECT j.id,j.resources,d.digest FROM jobs j JOIN job_demands d ON d.job=j.id
        WHERE j.phase='active'`).all();
      for (const row of rows) {
        if (!ownerPresent(dir, String(row.id))) continue;
        const digest = String(row.digest);
        const repos = runs.get(digest) ?? new Set<string>();
        for (const repo of JSON.parse(String(row.resources))) repos.add(repo);
        runs.set(digest, repos);
      }
      return runs;
    });
  } finally {
    db.close();
  }
}
export function configureVerificationCapacity(state: string, repoId: string, slots: number) {
  if (!safeId(repoId) || !Number.isSafeInteger(slots) || slots < 1)
    throw new Error('Expected a repository and a positive finite number of slots.');
  const { db } = openGate(state);
  try {
    return tx(db, () => {
      const used = jobs(db).filter((j) => j.phase === 'active' && resourceNames(j).includes(repoId)).length;
      if (used > slots)
        throw new Error('The lower capacity would invalidate active verification allocations.');
      db.prepare('INSERT INTO limits VALUES(?,?) ON CONFLICT(repo) DO UPDATE SET slots=excluded.slots').run(
        repoId,
        slots,
      );
      return { repoId, resource: 'verification', slots, active: used };
    });
  } finally {
    db.close();
  }
}
export function inspectVerificationCapacity(state: string) {
  const { db, dir } = openGate(state);
  try {
    return tx(db, () => ({
      capacities: db.prepare('SELECT repo AS repoId,slots FROM limits ORDER BY repo').all(),
      jobs: jobs(db).map((j) => ({
        id: j.id,
        sequence: j.seq,
        repoIds: resourceNames(j),
        phase: j.phase === 'active' && !ownerPresent(dir, j.id) ? 'recovery_required' : j.phase,
      })),
      defaultSlots: 1,
    }));
  } finally {
    db.close();
  }
}
export function reconcileVerificationCapacity(state: string, id: string, drainEvidence: string) {
  if (!safeId(id) || !drainEvidence?.trim())
    throw new Error('Identify the interrupted allocation and the operator’s drain evidence.');
  const { db, dir } = openGate(state);
  try {
    return tx(db, () => {
      const row = db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as unknown as Job | undefined;
      if (!row) {
        if (db.prepare('SELECT 1 FROM recoveries WHERE job=?').get(id)) return { job: id, recovered: true };
        throw new Error('Unknown verification allocation.');
      }
      if (ownerPresent(dir, id)) throw new Error('The controller is still active.');
      db.prepare('INSERT INTO recoveries VALUES(?,?,?)').run(id, drainEvidence, new Date().toISOString());
      db.prepare('DELETE FROM jobs WHERE id=?').run(id);
      rmSync(leaseFile(dir, id), { force: true });
      return { job: id, recovered: true };
    });
  } finally {
    db.close();
  }
}
export async function withVerificationCapacity<T>(
  state: string,
  repoIds: string[],
  execute: () => Promise<T>,
  demandDigests: readonly string[] = [],
): Promise<T> {
  const resources = [...new Set(repoIds)].sort();
  if (!resources.length || resources.some((id) => !safeId(id)))
    throw new Error('Verification requires valid repository resource identities.');
  const { db, dir } = openGate(state),
    id = randomUUID(),
    file = leaseFile(dir, id);
  const lease = new DatabaseSync(file);
  try {
    lease.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
    db.prepare("INSERT INTO jobs(id,phase,resources) VALUES(?,'queued',?)").run(
      id,
      JSON.stringify(resources),
    );
    for (const digest of new Set(demandDigests))
      db.prepare('INSERT INTO job_demands VALUES(?,?)').run(id, digest);
    while (true) {
      const granted = tx(db, () => {
        const all = jobs(db),
          occupied = new Map<string, number>(),
          orphaned = new Map<string, string[]>();
        const capacity = (name: string) =>
          Number(db.prepare('SELECT slots FROM limits WHERE repo=?').get(name)?.slots ?? 1);
        for (const row of all.filter((j) => j.phase === 'active')) {
          const names = resourceNames(row);
          for (const name of names) occupied.set(name, (occupied.get(name) ?? 0) + 1);
          if (names.some((name) => resources.includes(name)) && !ownerPresent(dir, row.id)) {
            for (const name of names) orphaned.set(name, [...(orphaned.get(name) ?? []), row.id]);
          }
        }
        for (const resource of resources) {
          const ids = orphaned.get(resource) ?? [];
          if (ids.length >= capacity(resource))
            throw new Error(
              'Verification allocation ' +
                ids.join(', ') +
                ' needs reconciliation: the controller stopped. Inspect its children and recover the allocation after they have drained.',
            );
        }
        // Reserve capacity in queue order only when the entire requested set is available.
        // Independent checks can start immediately, including on another authority client’s behalf.
        for (const row of all.filter((j) => j.phase === 'queued')) {
          if (row.id !== id && !ownerPresent(dir, row.id)) {
            db.prepare('DELETE FROM jobs WHERE id=?').run(row.id);
            rmSync(leaseFile(dir, row.id), { force: true });
            continue;
          }
          const names = resourceNames(row);
          if (names.some((name) => (occupied.get(name) ?? 0) >= capacity(name))) continue;
          for (const name of names) occupied.set(name, (occupied.get(name) ?? 0) + 1);
          if (row.id === id) {
            db.prepare("UPDATE jobs SET phase='active' WHERE id=?").run(id);
            return true;
          }
        }
        return false;
      });
      if (granted) return await execute();
      await delay(85);
    }
  } finally {
    try {
      db.prepare('DELETE FROM jobs WHERE id=?').run(id);
    } finally {
      lease.close();
      db.close();
      rmSync(file, { force: true });
    }
  }
}
