import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
export type LineagePage = { repoId: string; before?: number; limit: number };

export type Stage =
  | 'planned'
  | 'developing'
  | 'validating'
  | 'waiting'
  | 'integrating'
  | 'partial'
  | 'accepted'
  | 'delivered'
  | 'blocked'
  | 'cancelled'
  | 'superseded';
export const isClosedStage = (stage: string) => ['delivered', 'cancelled', 'superseded'].includes(stage);
export type Dependency = { producerId: string; revision: number; outputKey: string; qualification: string; sha256?: string };
export type OutputScope = { outputKey: string; paths: string[]; qualification: 'fixed_file' | 'delivered_result' };
export type ReleaseRequirement = 'archive' | 'installed_desktop';
export type ProductContract = { scope: string; acceptance: string };
export type ResultLink = { label: string; reference: string; kind: string };
export type MatrixActivity = { observedAt: string; startedAt?: string } & (
  | { state: 'working' | 'idle' | 'paused' }
  | { state: 'unknown'; cause?: 'stale' | 'new_turn' | 'offline' }
  | { state: 'awaiting_user'; question: string; waitId: string }
);
type ActivityInput = {
  matrixId: string;
  revision: number;
  sessionId: string;
  promptSequence: number;
  state: 'working' | 'awaiting_user' | 'paused';
  phase?: 'planned' | 'ready_to_edit' | 'developing';
  editedRepoIds?: string[];
  question?: string;
  waitId?: string;
  inlineReply?: boolean;
};
export type Delivery = {
  evidenceId: string;
  summary: string;
  sources: Record<string, string>;
  outputs: ResultLink[];
};
export type MatrixDisplay = { module?: string; name?: string };
export type MatrixInput = {
  display?: MatrixDisplay;
  contract?: ProductContract;
  id?: string;
  title: string;
  goal?: string;
  target?: 'repo_accepted' | 'research' | 'release';
  sessionId?: string;
  repoIds: string[];
  dependencies?: Dependency[];
  outputScopes?: OutputScope[];
  deliveryRequirement?: ReleaseRequirement;
};
type MatrixSpec = {
  display?: MatrixDisplay;
  contract?: ProductContract;
  title: string;
  goal: string;
  target: NonNullable<MatrixInput['target']>;
  repoIds: string[];
  dependencies: Dependency[];
  outputScopes?: OutputScope[];
  deliveryRequirement?: ReleaseRequirement;
};
function normalizeDisplay(input: MatrixDisplay): MatrixDisplay {
  check(input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => key === 'module' || key === 'name') &&
    (input.module !== undefined || input.name !== undefined), 'invalid task display');
  const normalized: MatrixDisplay = {};
  for (const key of ['module','name'] as const) {
    if (input[key] === undefined) continue;
    const text = nonempty(input[key], 'task display ' + key).trim();
    check(!/[\u0000-\u001f\u007f]/.test(text) && [...text].length <= (key === 'module' ? 60 : 120), 'invalid task display ' + key);
    normalized[key] = text;
  }
  return normalized;
}

// Legacy revisions may have a declared common output directory but no display
// metadata. Offer that explicit context without exposing task workspace paths.
export type LineagePresentationLabel = MatrixDisplay & {compactName?: string; colorIndex?: number};
function lineageDisplay(spec: MatrixSpec, configured?: LineagePresentationLabel) {
  const module = spec.display?.module || configured?.module;
  const name = spec.display?.name || configured?.name;
  const display = {
    ...(name && {displayName:name}),
    ...(configured?.compactName && (!spec.display?.name || spec.display.name === configured.name) && {compactName:configured.compactName}),
    ...(configured?.colorIndex !== undefined && {colorIndex:configured.colorIndex}),
  };
  if (module) return {module, ...display};
  const dirs = new Set(spec.outputScopes?.flatMap(scope => scope.paths.map(path =>
    path.includes('/') ? path.slice(0,path.indexOf('/')) : '')));
  const [dir] = dirs;
  return dirs.size === 1 && dir && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,79}$/u.test(dir) ? {module:dir, ...display} : display;
}
export type MatrixFailure = { at: string; reason: string; phase: Stage | null };
const activityFreshnessMs = 5 * 60_000;

export type Matrix = MatrixSpec & {
  id: string;
  revision: number;
  digest: string;
  sessionId: string | null;
  stage: Stage;
  reason: string | null;
  activity?: MatrixActivity | null;
  lastFailure?: MatrixFailure | null;
  planReady?: boolean;
  submissionProgress?: Record<string, 'source_fixed' | 'validating'>;
  acceptedSources: Record<string, string>;
  delivery: Delivery | null;
  createdAt: string;
  updatedAt: string;
};
export type Repo = {
  id: string;
  authority: string;
  name: string;
  observedHead: string | null;
  trustedHead: string | null;
  createdAt: string;
  versionDiff: {
    artifactId: string;
    missing: { matrixId: string; revision: number; title: string }[];
    unknown?: { matrixId: string; revision: number; title: string }[];
  } | null;
};
export type UseObservation = {
  repoId: string;
  artifactId: string;
  expectedArtifactId: string | null;
  expectedSource?: string | null;
  observedAt: string;
  evidenceId: string;
  missing?: { matrixId: string; revision: number }[];
  unknown?: { matrixId: string; revision: number }[];
};
export type QueueInput = {
  id?: string;
  matrixId: string;
  revision: number;
  repoId: string;
  base: string | null;
  candidate: string;
  resources?: string[];
  profile?: string;
  evidenceId?: string;
};
type QueueItem = {
  id: string;
  matrixId: string;
  revision: number;
  repoId: string;
  base: string | null;
  candidate: string;
  resources: string[];
  profile: string;
  evidenceId: string;
  sequence: number;
  state: string;
  reason: string | null;
  owner: string | null;
  conflictPath?: string;
  resolution?: string;
};
export type Claim = { claimId: string; token: string; epoch: number; requests: QueueItem[] };
export type Acceptance = { requestId: string; candidate: string; acceptedHead: string; evidenceId: string };
type Row = Record<string, any>;
type Arg = string | number | null;
const now = () => new Date().toISOString();
const json = JSON.stringify;
const parse = JSON.parse;
function nonempty(input: unknown, label: string): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error(`${label} is required`);
  return input;
}
function unique(items: string[], name: string): string[] {
  if (!Array.isArray(items)) throw new Error(`invalid ${name}`);
  return [...new Set(items.map((x) => nonempty(x, name)))].sort();
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => json(k) + ':' + canonical((value as Row)[k]))
        .join(',') +
      '}'
    );
  return json(value);
}
function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

type MatrixRevisionIdentity = {matrixId:string; revision:number};
type LineageAttempt = MatrixRevisionIdentity & {requestId:string; candidateOid:string; evidenceId:string; state:string};
type Recorded = { seq: number; at: string; event: string; body: string };
type AttemptEvent = Recorded & { requestId: string };
type Milestone = Recorded & MatrixRevisionIdentity;
export type EngineeringHistory = { attempts: LineageAttempt[]; events: AttemptEvent[]; milestones: Milestone[] };
const requestEvents = "'request.queued','request.withdrawn','request.base_refreshed','request.conflict_blocked','request.conflict_resolved','request.accepted'";
const claimEvents = "'claim.granted','claim.released','publication.reserved'";

// Earlier releases discarded requests.claim when returning a request to the queue.
// Preserve the durable grant's original membership for indexed reads, including
// future grants made by older local clients writing to the same ledger.
export function initializeLineageIndexes(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lineage_claim_members'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lineage_claim_members'").get()) {
      db.exec(`
        CREATE INDEX lineage_attempts ON requests(repo,matrix,rev,seq);
        CREATE INDEX lineage_request_events ON events(json_extract(body,'$.requestId'),seq) WHERE event IN (${requestEvents});
        CREATE INDEX lineage_replacements ON events(json_extract(body,'$.previous'),seq) WHERE event='request.replaced';
        CREATE TABLE lineage_claim_members(request TEXT NOT NULL,claim TEXT NOT NULL,PRIMARY KEY(request,claim)) WITHOUT ROWID;
        INSERT OR IGNORE INTO lineage_claim_members SELECT member.value,e.entity
          FROM events e JOIN json_each(e.body,'$.requests') member WHERE e.event='claim.granted';
        CREATE TRIGGER index_lineage_grants AFTER INSERT ON events WHEN NEW.event='claim.granted'
        BEGIN
          INSERT OR IGNORE INTO lineage_claim_members SELECT value,NEW.entity FROM json_each(NEW.body,'$.requests');
        END;
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function readEngineeringHistory(db: DatabaseSync,repoId: string,active: MatrixRevisionIdentity[],batches: {members: MatrixRevisionIdentity[]}[]): EngineeringHistory {
  const keys = new Map<string, [string, number]>();
  for (const {matrixId,revision} of [...active,...batches.flatMap(batch=>batch.members)]) {
    const pair: [string, number] = [matrixId,revision];
    keys.set(JSON.stringify(pair),pair);
  }
  if (!keys.size) return { attempts: [] as LineageAttempt[], events: [] as AttemptEvent[], milestones: [] as Milestone[] };
  const pairs = JSON.stringify([...keys.values()]);
  const attempts = db.prepare(`SELECT q.id AS requestId,q.matrix AS matrixId,q.rev AS revision,q.candidate AS candidateOid,
    q.evidence AS evidenceId,q.state FROM json_each(?) k CROSS JOIN requests q
    WHERE q.repo=? AND q.matrix=json_extract(k.value,'$[0]') AND q.rev=json_extract(k.value,'$[1]') ORDER BY q.seq`)
    .all(pairs,repoId) as LineageAttempt[];
  const ids = JSON.stringify(attempts.map(q=>q.requestId));
  const events = db.prepare(`SELECT e.seq,e.at,e.event,e.body,q.value AS requestId FROM json_each(?) q CROSS JOIN events e
    WHERE json_extract(e.body,'$.requestId')=q.value AND e.event IN (${requestEvents})
    UNION ALL SELECT e.seq,e.at,e.event,e.body,q.value FROM json_each(?) q CROSS JOIN events e
    WHERE e.event='request.replaced' AND json_extract(e.body,'$.previous')=q.value
    UNION ALL SELECT e.seq,e.at,e.event,e.body,q.value FROM json_each(?) q CROSS JOIN lineage_claim_members m CROSS JOIN events e
    WHERE m.request=q.value AND e.entity=m.claim AND e.event IN (${claimEvents})
    ORDER BY seq`).all(ids,ids,ids) as AttemptEvent[];
  const milestones = db.prepare(`SELECT e.seq,e.at,e.event,e.body,e.entity AS matrixId,json_extract(k.value,'$[1]') AS revision
    FROM json_each(?) k CROSS JOIN events e WHERE e.entity=json_extract(k.value,'$[0]')
    AND json_extract(e.body,'$.revision')=json_extract(k.value,'$[1]')
    AND ((e.event IN ('source.bound','source.fixed') AND json_extract(e.body,'$.repoId')=?)
      OR (e.event IN ('matrix.created','matrix.revised') AND EXISTS(
        SELECT 1 FROM specs s WHERE s.matrix=e.entity AND s.rev=json_extract(k.value,'$[1]')
          AND s.digest=json_extract(e.body,'$.digest')
          AND ? IN (SELECT value FROM json_each(s.body,'$.repoIds')))))
    ORDER BY e.seq`).all(pairs,repoId,repoId) as Milestone[];
  return { attempts,events,milestones };
}

export class GovernanceStore {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS repos(id TEXT PRIMARY KEY, authority TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        observed TEXT, trusted TEXT, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS matrices(id TEXT PRIMARY KEY, rev INTEGER NOT NULL, session TEXT, stage TEXT NOT NULL,
        reason TEXT, created TEXT NOT NULL, changed TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS specs(matrix TEXT REFERENCES matrices(id), rev INTEGER NOT NULL, digest TEXT NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(matrix,rev));
      CREATE TABLE IF NOT EXISTS progress_reports(matrix TEXT NOT NULL, rev INTEGER NOT NULL,
        repo TEXT NOT NULL, milestone TEXT NOT NULL, PRIMARY KEY(matrix,rev,repo),
        FOREIGN KEY(matrix,rev) REFERENCES specs(matrix,rev));
      CREATE TABLE IF NOT EXISTS matrix_activity(matrix TEXT PRIMARY KEY, rev INTEGER NOT NULL,
        prompt INTEGER NOT NULL, state TEXT NOT NULL, question TEXT, wait_id TEXT, observed TEXT NOT NULL, started TEXT,
        FOREIGN KEY(matrix,rev) REFERENCES specs(matrix,rev));
      CREATE TABLE IF NOT EXISTS activity_turns(session TEXT PRIMARY KEY,prompt INTEGER NOT NULL,ended INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS results(producer TEXT, rev INTEGER, output TEXT, qualification TEXT,
        evidence TEXT NOT NULL, valid INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(producer,rev,output,qualification),
        FOREIGN KEY(producer,rev) REFERENCES specs(matrix,rev));
      CREATE TABLE IF NOT EXISTS requests(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        matrix TEXT NOT NULL, rev INTEGER NOT NULL, repo TEXT NOT NULL REFERENCES repos(id), base TEXT, candidate TEXT NOT NULL,
        resources TEXT NOT NULL, profile TEXT NOT NULL, evidence TEXT NOT NULL, state TEXT NOT NULL,
        owner TEXT, claim TEXT, reason TEXT, conflict_path TEXT, resolution TEXT,
        FOREIGN KEY(matrix,rev) REFERENCES specs(matrix,rev));
      CREATE TABLE IF NOT EXISTS replacements(previous TEXT PRIMARY KEY REFERENCES requests(id),next TEXT UNIQUE NOT NULL REFERENCES requests(id));
      CREATE UNIQUE INDEX IF NOT EXISTS live_request_with_blocked ON requests(matrix,rev,repo)
        WHERE state IN ('queued','blocked','claimed','accepted');
      CREATE INDEX IF NOT EXISTS reception_queue ON requests(repo,seq)
        WHERE state IN ('queued','blocked','claimed');
      DROP INDEX IF EXISTS live_request;
      CREATE TABLE IF NOT EXISTS claims(epoch INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,
        owner TEXT NOT NULL, idem TEXT NOT NULL, input TEXT NOT NULL, token TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(owner,idem));
      CREATE TABLE IF NOT EXISTS capacity(resource TEXT PRIMARY KEY, size INTEGER NOT NULL CHECK(size>0));
      CREATE TABLE IF NOT EXISTS publications(claim TEXT PRIMARY KEY REFERENCES claims(id), repo TEXT UNIQUE REFERENCES repos(id), cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS publication_dependencies(claim TEXT NOT NULL REFERENCES publications(claim) ON DELETE CASCADE,
        producer TEXT NOT NULL,rev INTEGER NOT NULL,output TEXT NOT NULL,qualification TEXT NOT NULL,
        PRIMARY KEY(claim,producer,rev,output,qualification));
      CREATE TABLE IF NOT EXISTS holds(claim TEXT NOT NULL REFERENCES claims(id), resource TEXT NOT NULL, PRIMARY KEY(claim,resource));
      CREATE TABLE IF NOT EXISTS receipts(request TEXT PRIMARY KEY REFERENCES requests(id), matrix TEXT NOT NULL, rev INTEGER NOT NULL,
        repo TEXT NOT NULL, source TEXT NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries(matrix TEXT PRIMARY KEY REFERENCES matrices(id), rev INTEGER NOT NULL, body TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,repo TEXT REFERENCES repos(id),label TEXT NOT NULL,source TEXT NOT NULL,
        evidence TEXT NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS release_sources(matrix TEXT NOT NULL,rev INTEGER NOT NULL,repo TEXT NOT NULL REFERENCES repos(id),
        source TEXT NOT NULL,artifact TEXT NOT NULL REFERENCES artifacts(id),PRIMARY KEY(matrix,rev,repo),
        FOREIGN KEY(matrix,rev) REFERENCES specs(matrix,rev));
      CREATE TABLE IF NOT EXISTS in_use(repo TEXT PRIMARY KEY REFERENCES repos(id),artifact TEXT NOT NULL REFERENCES artifacts(id),
        observed_at TEXT NOT NULL, comparisons TEXT);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, entity TEXT NOT NULL,
        at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_by_entity ON events(entity,event,seq);
    `);
    initializeLineageIndexes(this.db);
    if (!this.db.prepare('PRAGMA table_info(matrix_activity)').all().some(column => column.name === 'started'))
      this.transaction(() => {
        if (!this.db.prepare('PRAGMA table_info(matrix_activity)').all().some(column => column.name === 'started'))
          this.db.exec('ALTER TABLE matrix_activity ADD COLUMN started TEXT');
      });
    const requestColumns = () => this.db.prepare('PRAGMA table_info(requests)').all().map(column => column.name);
    const columns = requestColumns();
    if (!columns.includes('resolution') || !columns.includes('conflict_path'))
      this.transaction(() => {
        const current = requestColumns();
        if (!current.includes('conflict_path')) this.db.exec('ALTER TABLE requests ADD COLUMN conflict_path TEXT');
        if (!current.includes('resolution')) this.db.exec('ALTER TABLE requests ADD COLUMN resolution TEXT');
      });
  }
  close() {
    this.db.close();
  }
  changeVersion() {
    return [this.row('PRAGMA data_version')!.data_version, this.row('SELECT total_changes() AS changes')!.changes].join(':');
  }
  private row(sql: string, ...args: Arg[]): Row | undefined {
    return this.db.prepare(sql).get(...args);
  }
  private rows(sql: string, ...args: Arg[]): Row[] {
    return this.db.prepare(sql).all(...args);
  }
  private write(sql: string, ...args: Arg[]) {
    return this.db.prepare(sql).run(...args);
  }
  private transaction<T>(fn: () => T, read = false): T {
    this.db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private emit(event: string, entity: string, body: unknown) {
    this.write('INSERT INTO events(event,entity,at,body) VALUES(?,?,?,?)', event, entity, now(), json(body));
  }
  private setStage(id: string, stage: Stage, reason: string | null = null) {
    this.write('UPDATE matrices SET stage=?,reason=?,changed=? WHERE id=?', stage, reason, now(), id);
  }
  getRepo(id: string): Repo {
    const r = this.row('SELECT * FROM repos WHERE id=?', id);
    check(r, 'unknown repository');
    const use = this.row('SELECT * FROM in_use WHERE repo=?', id);
    const diff = use?.comparisons ? parse(use.comparisons) : null;
    return {
      id: r.id,
      authority: r.authority,
      name: r.name,
      observedHead: r.observed,
      trustedHead: r.trusted,
      createdAt: r.created,
      versionDiff: diff
        ? { artifactId: use!.artifact, ...(Array.isArray(diff) ? { missing: diff } : diff) }
        : null,
    };
  }
  registerRepo(v: {
    id?: string;
    authority: string;
    name: string;
    observedHead?: string | null;
    trustedHead?: string | null;
  }): Repo {
    return this.transaction(() => {
      nonempty(v.authority, 'authority');
      nonempty(v.name, 'name');
      const existing = this.row('SELECT id FROM repos WHERE authority=?', v.authority);
      if (existing) {
        check(!v.id || existing.id === v.id, 'conflicting repository identity');
        return this.getRepo(existing.id);
      }
      const id = v.id ?? randomUUID(),
        observed = v.observedHead ?? v.trustedHead ?? null,
        trusted = v.trustedHead ?? null;
      check(!trusted || observed === trusted, 'initial trusted source must be observed');
      this.write('INSERT INTO repos VALUES(?,?,?,?,?,?)', id, v.authority, v.name, observed, trusted, now());
      this.emit('repo.registered', id, { observed, trusted });
      return this.getRepo(id);
    });
  }
  observeHead(v: { repoId: string; head: string | null; expectedObserved?: string | null }): Repo {
    return this.transaction(() => {
      const r = this.getRepo(v.repoId);
      if (r.observedHead === v.head) return r;
      check(
        Object.hasOwn(v, 'expectedObserved') && v.expectedObserved === r.observedHead,
        'observation changed; reread authoritative head',
      );
      this.write('UPDATE repos SET observed=? WHERE id=?', v.head, r.id);
      this.write('UPDATE in_use SET comparisons=NULL WHERE repo=?', r.id);
      this.emit('repo.observed', r.id, { previous: r.observedHead, source: v.head });
      return this.getRepo(r.id);
    });
  }
  trustObserved(v: { repoId: string; head: string; expectedTrusted: string | null; evidence: string }): Repo {
    return this.transaction(() => {
      nonempty(v.evidence, 'validated observation evidence');
      const r = this.getRepo(v.repoId);
      check(r.observedHead === v.head, 'observed source changed');
      if (r.trustedHead === v.head) return r;
      check(r.trustedHead === v.expectedTrusted, 'trusted source changed');
      check(
        !this.row('SELECT 1 FROM publications WHERE repo=?', v.repoId),
        'reconcile publication before trusting another external source',
      );
      this.write('UPDATE repos SET trusted=? WHERE id=?', v.head, v.repoId);
      this.emit('repo.trusted', r.id, { source: v.head, evidence: v.evidence, previous: r.trustedHead });
      return this.getRepo(r.id);
    });
  }
  private spec(v: MatrixInput, id: string): MatrixSpec {
    const repoIds = unique(v.repoIds, 'repository');
    for (const repo of repoIds) this.getRepo(repo);
    const target = v.target ?? 'repo_accepted';
    check(['research', 'release', 'repo_accepted'].includes(target), 'invalid delivery target');
    check(repoIds.length || target === 'research', 'repository required for code delivery');
    if (v.deliveryRequirement !== undefined)
      check(target === 'release' && ['archive', 'installed_desktop'].includes(v.deliveryRequirement), 'invalid release delivery requirement');
    if (v.outputScopes !== undefined) {
      check(Array.isArray(v.outputScopes) && v.outputScopes.length <= 64, 'invalid output scopes');
      const keys = new Set<string>();
      for (const scope of v.outputScopes) {
        check(typeof scope.outputKey === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(scope.outputKey) && !keys.has(scope.outputKey), 'duplicate or invalid output key');
        keys.add(scope.outputKey);
        check(['fixed_file','delivered_result'].includes(scope.qualification) && repoIds.length === 1, 'scoped files require one repository and a file result');
        check(Array.isArray(scope.paths) && scope.paths.length > 0 && scope.paths.every(p => typeof p === 'string' && !/[\\\\\u0000-\u001f]/.test(p) && p.split('/').every(s => s && s !== '.' && s !== '..' && s !== '.git')), 'scope must name repository-relative files or directories');
      }
    }
    const deps = v.dependencies ?? [];
    for (const d of deps) {
      nonempty(d.outputKey, 'required output');
      if (d.sha256 !== undefined) check(/^[a-f0-9]{64}$/.test(d.sha256), 'invalid consumed file digest');
      nonempty(d.qualification, 'qualification');
      check(
        this.row('SELECT 1 FROM specs WHERE matrix=? AND rev=?', d.producerId, d.revision),
        'unknown producer revision',
      );
      const visited = new Set<string>();
      const leadsHere = (p: string, rev: number): boolean => {
        if (p === id) return true;
        const key = json([p, rev]);
        if (visited.has(key)) return false;
        visited.add(key);
        const r = this.row('SELECT body FROM specs WHERE matrix=? AND rev=?', p, rev);
        return r
          ? (parse(r.body) as MatrixSpec).dependencies.some((x) => leadsHere(x.producerId, x.revision))
          : false;
      };
      check(!leadsHere(d.producerId, d.revision), 'cyclic result dependency');
    }
    return {
      title: nonempty(v.title, 'requirement title'),
      ...(v.display !== undefined && {display:normalizeDisplay(v.display)}),
      ...(v.contract && { contract: {
        scope: nonempty(v.contract.scope, 'product scope'),
        acceptance: nonempty(v.contract.acceptance, 'observable acceptance'),
      } }),
      goal: v.goal ?? v.title,
      target,
      repoIds,
      dependencies: deps,
      ...(v.outputScopes?.length && { outputScopes: v.outputScopes }),
      ...(v.deliveryRequirement && { deliveryRequirement: v.deliveryRequirement }),
    };
  }
  private requireEditableScopes(spec: Pick<MatrixSpec, 'repoIds' | 'outputScopes'>) {
    if (spec.outputScopes?.length) for (const repo of spec.repoIds)
      check(!this.row('SELECT 1 FROM publications WHERE repo=?', repo), 'Finish the reserved publication before changing the input contract.');
  }
  createMatrix(v: MatrixInput): Matrix {
    return this.transaction(() => {
      const id = v.id ?? randomUUID(),
        spec = this.spec(v, id),
        digest = hash({ matrixId: id, revision: 1, spec });
      const existing = this.row('SELECT body FROM specs WHERE matrix=? AND rev=1', id);
      if (existing) {
        check(
          canonical(parse(existing.body)) === canonical(spec) &&
            (!v.sessionId || this.getMatrix(id).sessionId === v.sessionId),
          'different input for existing Matrix',
        );
        return this.getMatrix(id);
      }
      this.requireEditableScopes(spec);
      const at = now();
      this.write('INSERT INTO matrices VALUES(?,1,?,?,NULL,?,?)', id, v.sessionId ?? null, 'planned', at, at);
      this.write('INSERT INTO specs VALUES(?,1,?,?)', id, digest, json(spec));
      this.emit('matrix.created', id, { revision: 1, digest });
      return this.getMatrix(id);
    });
  }
  getMatrix(id: string): Matrix {
    const r = this.row(
      'SELECT m.*,s.digest,s.body FROM matrices m JOIN specs s ON s.matrix=m.id AND s.rev=m.rev WHERE m.id=?',
      id,
    );
    check(r, 'unknown Matrix');
    const reports = this.rows('SELECT repo,milestone FROM progress_reports WHERE matrix=? AND rev=?', id, r.rev);
    const submissions = reports.filter(report => report.repo);
    const accepts = this.rows('SELECT repo,source FROM receipts WHERE matrix=? AND rev=?', id, r.rev);
    const delivered = this.row('SELECT body FROM deliveries WHERE matrix=?', id);
    return {
      id: r.id,
      revision: r.rev,
      digest: r.digest,
      ...parse(r.body),
      sessionId: r.session,
      stage: r.stage,
      reason: r.reason,
      activity: isClosedStage(r.stage) ? null : this.matrixActivity(id, r.rev),
      lastFailure: this.lastMatrixFailure(id),
      ...(reports.some(report => report.milestone === 'ready_to_edit') && { planReady: true }),
      ...(submissions.length && { submissionProgress: Object.fromEntries(submissions.map(row => [row.repo, row.milestone])) }),
      acceptedSources: Object.fromEntries(accepts.map((x) => [x.repo, x.source])),
      delivery: delivered ? parse(delivered.body) : null,
      createdAt: r.created,
      updatedAt: r.changed,
    };
  }
  recordSourceBound(matrixId: string, revision: number, repoId: string, base: string | null) {
    this.transaction(() => {
      if (!this.row(`SELECT 1 FROM events WHERE entity=? AND event='source.bound'
          AND json_extract(body,'$.repoId')=? LIMIT 1`, matrixId, repoId))
        this.emit('source.bound',matrixId,{revision,repoId,base});
    });
  }
  reportSubmission(matrixId: string, revision: number, repoId: string, milestone: 'source_fixed' | 'validating', candidate?: string) {
    this.transaction(() => {
      this.write('INSERT OR REPLACE INTO progress_reports VALUES(?,?,?,?)', matrixId, revision, repoId, milestone);
      if (milestone === 'source_fixed' && candidate && !this.row(`SELECT 1 FROM events WHERE entity=? AND event='source.fixed'
        AND json_extract(body,'$.revision')=? AND json_extract(body,'$.repoId')=? AND json_extract(body,'$.candidate')=? LIMIT 1`,
        matrixId,revision,repoId,candidate)) this.emit('source.fixed',matrixId,{revision,repoId,candidate});
    });
  }
  private lastMatrixFailure(id: string): MatrixFailure | null {
    const failed = this.row(`SELECT seq,at,body FROM events WHERE entity=? AND event='matrix.stage'
      AND json_extract(body,'$.stage')='blocked' ORDER BY seq DESC LIMIT 1`, id);
    if (!failed) return null;
    const detail = parse(failed.body);
    const prior = detail.phase ?? this.row(`SELECT json_extract(body,'$.stage') AS stage FROM events
      WHERE entity=? AND event='matrix.stage' AND seq<? AND json_extract(body,'$.stage')!='blocked'
      ORDER BY seq DESC LIMIT 1`, id, failed.seq)?.stage;
    return { at: failed.at, reason: detail.reason, phase: prior ?? null };
  }
  private matrixActivity(id: string, revision: number): MatrixActivity | null {
    const a = this.row('SELECT * FROM matrix_activity WHERE matrix=? AND rev=?', id, revision);
    if (!a) return null;
    const time = { observedAt: a.observed, ...(a.started ? { startedAt: a.started } : {}) };
    if (a.state === 'awaiting_user') return { state: a.state, question: a.question, waitId: a.wait_id, ...time };
    if (a.state === 'working' && Date.now() - Date.parse(a.observed) >= activityFreshnessMs)
      return { state: 'unknown', cause: 'stale', ...time };
    if (a.state === 'unknown') return { state: 'unknown', cause: 'new_turn', ...time };
    return { state: a.state, ...time };
  }
  /** An unscoped tool completion can refresh activity when only one Matrix is working in the turn. */
  refreshTurnActivity(session: string, prompt: number, matrixId?: string) {
    this.write(`WITH candidates AS (
        SELECT a.matrix FROM matrix_activity a JOIN matrices m ON m.id=a.matrix AND m.rev=a.rev
        WHERE m.session=? AND a.prompt=? AND a.state='working'
          AND m.stage NOT IN ('delivered','cancelled','superseded')
          AND (? IS NULL OR a.matrix=?)
      )
      UPDATE matrix_activity SET observed=?
      WHERE matrix=(SELECT matrix FROM candidates WHERE (SELECT COUNT(*) FROM candidates)=1)
        AND NOT EXISTS (SELECT 1 FROM activity_turns WHERE session=? AND (prompt>? OR (prompt=? AND ended=1)))`,
      session, prompt, matrixId ?? null, matrixId ?? null, now(), session, prompt, prompt);
  }
  recordActivity(v: ActivityInput): Matrix {
    return this.transaction(() => {
      const m = this.getMatrix(v.matrixId);
      check(m.sessionId === v.sessionId, 'The Matrix belongs to another native conversation.');
      check(m.revision === v.revision, 'Matrix revision changed');
      check(!isClosedStage(m.stage), 'This Matrix has already closed');
      check(Number.isSafeInteger(v.promptSequence) && v.promptSequence > 0, 'No verified native user turn');
      const turn = this.row('SELECT prompt,ended FROM activity_turns WHERE session=?', v.sessionId);
      check(!turn || turn.prompt < v.promptSequence || (turn.prompt === v.promptSequence && !turn.ended),
        'The observed turn has ended or has been superseded');
      const a = this.row('SELECT * FROM matrix_activity WHERE matrix=? AND rev=?', m.id, m.revision);
      check(!a || a.prompt <= v.promptSequence, 'This user turn is no longer current');
      check(!v.editedRepoIds || a?.state !== 'paused', 'Resume the paused Matrix before observing its edits');
      const question = v.question?.trim().replace(/\s+/gu, ' ');
      check(!v.phase || v.state === 'working', 'Only ongoing work can report a phase');
      check(!v.inlineReply || (v.state === 'working' && v.waitId), 'An inline reply must resume a specific wait');
      if (v.state === 'awaiting_user') {
        check(question && question.length <= 240 && !v.waitId, 'Provide a brief question for the dashboard');
        if (a?.state === 'awaiting_user') {
          check(a.question === question, 'Resolve the existing question before registering another');
          return m;
        }
      } else if (v.state === 'paused') {
        check(!v.question && !v.waitId && a?.state !== 'awaiting_user',
          'A pending decision remains open until it is answered');
      } else {
        check(!v.question, 'Only a wait can include a question');
        if (a?.state === 'awaiting_user') {
          check(v.waitId === a.wait_id, 'Resume the current question by its wait ID');
          check(v.promptSequence > a.prompt || (v.inlineReply && v.promptSequence === a.prompt),
            'Wait for a user answer in the original conversation');
        } else if (v.waitId) {
          check(a?.wait_id === v.waitId && a.prompt === v.promptSequence && a.state === 'working',
            'This question is no longer waiting for a reply');
          return m;
        }
      }
      const at = now();
      if (v.state === 'working') {
        if (v.phase && ['planned', 'developing', 'blocked', 'validating'].includes(m.stage)) {
          const stage = v.phase === 'ready_to_edit' ? 'planned' : v.phase;
          if (v.phase === 'ready_to_edit') {
            check(m.target === 'repo_accepted', 'Only an implementation plan can be ready for editing');
            this.write("INSERT OR REPLACE INTO progress_reports VALUES(?,?, '', 'ready_to_edit')", m.id, m.revision);
          } else if (m.planReady) {
            this.write("DELETE FROM progress_reports WHERE matrix=? AND rev=? AND repo=''", m.id, m.revision);
          }
          if (m.stage !== stage) {
            this.setStage(m.id, stage);
            this.emit('matrix.stage', m.id, { stage, reason: null });
          }
          if (m.submissionProgress) {
            for (const repo of v.editedRepoIds ?? m.repoIds)
              this.write('DELETE FROM progress_reports WHERE matrix=? AND rev=? AND repo=?', m.id, m.revision, repo);
          }
        }
        if (a?.state === 'working' && a.prompt === v.promptSequence) {
          this.write('UPDATE matrix_activity SET observed=? WHERE matrix=?', at, m.id);
          return this.getMatrix(m.id);
        }
      }
      const waitId = v.state === 'awaiting_user' ? randomUUID() : v.waitId ?? null;
      const started = (a?.prompt === v.promptSequence || a?.state === 'awaiting_user') ? a.started ?? null
        : v.state === 'working' ? at : null;
      this.write(`INSERT INTO matrix_activity(matrix,rev,prompt,state,question,wait_id,observed,started) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(matrix) DO UPDATE SET rev=excluded.rev,prompt=excluded.prompt,state=excluded.state,
        question=excluded.question,wait_id=excluded.wait_id,observed=excluded.observed,started=excluded.started`,
        m.id, m.revision, v.promptSequence, v.state, question ?? null, waitId, at, started);
      this.emit('matrix.activity', m.id, { revision: m.revision, state: v.state, waitId, question, observedAt: at });
      return this.getMatrix(m.id);
    });
  }
  endPreviousTurnActivity(sessionId: string, promptSequence: number) {
    this.finishObservedActivity(sessionId, promptSequence, 'unknown');
  }
  endTurnActivity(sessionId: string, promptSequence: number, interrupted = false) {
    this.finishObservedActivity(sessionId, promptSequence, interrupted ? 'paused' : 'idle');
  }
  private finishObservedActivity(sessionId: string, promptSequence: number, state: 'idle' | 'paused' | 'unknown') {
    return this.transaction(() => {
      this.write(`INSERT INTO activity_turns VALUES(?,?,?)
        ON CONFLICT(session) DO UPDATE SET prompt=excluded.prompt,ended=excluded.ended
        WHERE excluded.prompt>activity_turns.prompt OR (excluded.prompt=activity_turns.prompt AND excluded.ended>activity_turns.ended)`,
        sessionId, promptSequence, Number(state !== 'unknown'));
      const working = this.rows(`SELECT a.matrix FROM matrix_activity a JOIN matrices m ON m.id=a.matrix AND m.rev=a.rev
        WHERE m.session=? AND a.prompt ${state === 'unknown' ? '<' : '='} ? AND a.state='working' AND m.stage NOT IN ('delivered','cancelled','superseded')`,
        sessionId, promptSequence);
      for (const row of working) {
        const observedAt = now();
        if (state === 'unknown')
          this.write('UPDATE matrix_activity SET state=? WHERE matrix=?', state, row.matrix);
        else
          this.write('UPDATE matrix_activity SET state=?,observed=? WHERE matrix=?', state, observedAt, row.matrix);
        this.emit('matrix.activity', row.matrix, { state, observedAt });
      }
    });
  }
  activeMatricesForSession(sessionId: string, prompt?: number): Matrix[] {
    return this.rows(
      `SELECT m.id FROM matrices m WHERE m.session=? AND m.stage NOT IN ('delivered','cancelled','superseded')
        AND (? IS NULL OR EXISTS (SELECT 1 FROM matrix_activity a WHERE a.matrix=m.id AND a.rev=m.rev AND a.prompt=?))
        ORDER BY m.created,m.id`,
      sessionId, prompt ?? null, prompt ?? null,
    ).map((r) => this.getMatrix(r.id));
  }
  withUnsubmittedMatrix<T>(matrixId: string, repoId: string, action: () => T): T {
    return this.transaction(() => {
      check(
        !this.row("SELECT 1 FROM requests WHERE matrix=? AND repo=? AND state IN ('queued','blocked','claimed','accepted')", matrixId, repoId),
        'Withdraw or reconcile outstanding requests before repairing the check.',
      );
      return action();
    });
  }
  reviseMatrix(v: Partial<MatrixSpec> & { id: string; expectedRevision: number; reason: string }): Matrix {
    return this.transaction(() => {
      const m = this.getMatrix(v.id);
      check(m.revision === v.expectedRevision, 'Matrix revision changed');
      nonempty(v.reason, 'revision reason');
      check(m.deliveryRequirement !== 'installed_desktop' || v.deliveryRequirement === undefined || v.deliveryRequirement === 'installed_desktop', 'An installation requirement cannot be downgraded to an archive.');
      check(
        !isClosedStage(m.stage) && !['accepted', 'partial'].includes(m.stage),
        'accepted or closed scope requires a linked follow-up Matrix',
      );
      check(
        !this.row("SELECT 1 FROM requests WHERE matrix=? AND state IN ('queued','blocked','claimed')", m.id),
        'withdraw or reconcile active requests before revising',
      );
      const display = v.display === undefined ? m.display : {...m.display, ...normalizeDisplay(v.display)};
      const spec = this.spec({ ...m, ...v, display, sessionId: m.sessionId ?? undefined }, v.id),
        rev = m.revision + 1,
        digest = hash({ matrixId: m.id, revision: rev, spec });
      this.requireEditableScopes(m);
      this.requireEditableScopes(spec);
      this.write('INSERT INTO specs VALUES(?,?,?,?)', m.id, rev, digest, json(spec));
      this.write(
        'UPDATE matrices SET rev=?,stage=?,reason=NULL,changed=? WHERE id=?',
        rev,
        'planned',
        now(),
        m.id,
      );
      // The Agent can revise the same requirement after a decision while continuing the current turn.
      this.write("UPDATE matrix_activity SET rev=? WHERE matrix=? AND rev=? AND state='working'",
        rev, m.id, m.revision);
      this.emit('matrix.revised', m.id, { revision: rev, digest, reason: v.reason });
      return this.getMatrix(m.id);
    });
  }
  recordStage(v: {
    matrixId: string;
    revision: number;
    stage: 'planned' | 'developing' | 'validating' | 'blocked';
    reason?: string;
  }): Matrix {
    return this.transaction(() => {
      const m = this.getMatrix(v.matrixId);
      check(
        ['planned', 'developing', 'validating', 'blocked'].includes(v.stage),
        'stage requires a controlled operation',
      );
      check(
        m.revision === v.revision &&
          !isClosedStage(m.stage) && !['partial', 'accepted', 'integrating', 'waiting'].includes(m.stage),
        'stage change not permitted',
      );
      if (v.stage === 'blocked') nonempty(v.reason, 'block reason');
      if (m.stage !== v.stage || m.reason !== (v.reason ?? null)) {
        this.setStage(m.id, v.stage, v.reason ?? null);
        this.emit('matrix.stage', m.id, {
          stage: v.stage, reason: v.reason ?? null,
          ...(v.stage === 'blocked' && m.stage !== 'blocked' ? { phase: m.stage } : {}),
        });
      }
      return this.getMatrix(m.id);
    });
  }
  /** The latest declaration of a named output governs its paths until explicitly superseded. */
  inputScopes(repoId: string) {
    const scopes = new Map<string, OutputScope & { producerId: string; revision: number }>();
    const rows = this.rows(`SELECT m.id,m.rev,s.body FROM matrices m JOIN specs s ON s.matrix=m.id AND s.rev=m.rev
      WHERE m.stage!='cancelled' AND json_type(s.body,'$.outputScopes')='array'
        AND EXISTS (SELECT 1 FROM json_each(s.body,'$.repoIds') WHERE value=?) ORDER BY s.rowid`, repoId);
    for (const row of rows) {
      for (const scope of (parse(row.body) as MatrixSpec).outputScopes!)
        scopes.set(scope.outputKey, { ...scope, producerId: row.id as string, revision: row.rev as number });
    }
    return [...scopes.values()].sort((a,b) => a.outputKey.localeCompare(b.outputKey));
  }
  resultEvidence(d: Dependency): { evidenceId: string; valid: boolean } | null {
    const found = this.row(
      'SELECT evidence,valid FROM results WHERE producer=? AND rev=? AND output=? AND qualification=?',
      d.producerId,
      d.revision,
      d.outputKey,
      d.qualification,
    );
    return found ? { evidenceId: found.evidence, valid: !!found.valid } : null;
  }
  acceptedRequest(
    matrixId: string,
    revision: number,
    repoId: string,
  ): { request: QueueItem; receipt: Acceptance } | null {
    const row = this.row(
      'SELECT r.*,p.body AS receipt FROM requests r JOIN receipts p ON p.request=r.id WHERE p.matrix=? AND p.rev=? AND p.repo=?',
      matrixId,
      revision,
      repoId,
    );
    return row ? { request: this.queueRow(row), receipt: parse(row.receipt) } : null;
  }
  recordResult(v: Dependency & { evidenceId: string }): void {
    this.transaction(() => {
      nonempty(v.evidenceId, 'verified result evidence');
      const old = this.row(
        'SELECT evidence,valid FROM results WHERE producer=? AND rev=? AND output=? AND qualification=?',
        v.producerId,
        v.revision,
        v.outputKey,
        v.qualification,
      );
      if (old) {
        check(old.evidence === v.evidenceId && old.valid, 'result identity changed or revoked');
        return;
      }
      this.write(
        'INSERT INTO results VALUES(?,?,?,?,?,1)',
        v.producerId,
        v.revision,
        v.outputKey,
        v.qualification,
        v.evidenceId,
      );
      this.emit('result.qualified', v.producerId, v);
    });
  }
  revokeResult(v: Dependency & { reason: string }): void {
    this.transaction(() => {
      nonempty(v.reason, 'revocation reason');
      check(
        !this.row(
          'SELECT 1 FROM publication_dependencies WHERE producer=? AND rev=? AND output=? AND qualification=?',
          v.producerId,
          v.revision,
          v.outputKey,
          v.qualification,
        ),
        'reconcile publication before revoking a dependency used in it',
      );
      const updated = this.write(
        'UPDATE results SET valid=0 WHERE producer=? AND rev=? AND output=? AND qualification=? AND valid=1',
        v.producerId,
        v.revision,
        v.outputKey,
        v.qualification,
      );
      if (updated.changes) this.emit('result.revoked', v.producerId, v);
    });
  }
  private dependenciesReady(m: Matrix) {
    return m.dependencies.every((d) =>
      this.row(
        'SELECT 1 FROM results WHERE producer=? AND rev=? AND output=? AND qualification=? AND valid=1',
        d.producerId,
        d.revision,
        d.outputKey,
        d.qualification,
      ),
    );
  }
  setCapacity(resource: string, size: number): void {
    this.transaction(() => {
      nonempty(resource, 'resource');
      check(!resource.startsWith('repo:') && Number.isSafeInteger(size) && size >= 1, 'invalid capacity');
      const count = this.row('SELECT COUNT(*) AS n FROM holds WHERE resource=?', resource)?.n ?? 0;
      check(size >= count, 'active leases exceed requested capacity');
      this.write(
        'INSERT INTO capacity VALUES(?,?) ON CONFLICT(resource) DO UPDATE SET size=excluded.size',
        resource,
        size,
      );
      this.emit('capacity.changed', resource, { size });
    });
  }
  private queueRow(r: Row): QueueItem {
    return {
      id: r.id,
      matrixId: r.matrix,
      revision: r.rev,
      repoId: r.repo,
      base: r.base,
      candidate: r.candidate,
      resources: parse(r.resources),
      profile: r.profile,
      evidenceId: r.evidence,
      sequence: r.seq,
      state: r.state,
      reason: r.reason,
      owner: r.owner,
      ...(r.state === 'blocked' && r.conflict_path && { conflictPath: r.conflict_path }),
      ...(r.resolution && { resolution: r.resolution }),
    };
  }
  getRequest(id: string): QueueItem {
    const r = this.row('SELECT * FROM requests WHERE id=?', id);
    check(r, 'unknown request');
    return this.queueRow(r);
  }
  enqueue(v: QueueInput): QueueItem {
    return this.transaction(() => this.enqueueInside(v));
  }
  private enqueueInside(v: QueueInput): QueueItem {
    const m = this.getMatrix(v.matrixId);
    check(
      m.revision === v.revision && m.repoIds.includes(v.repoId),
      'Matrix revision or repository mismatch',
    );
    nonempty(v.candidate, 'candidate');
    nonempty(v.evidenceId, 'verified local evidence');
    const resources = unique(['repo:' + v.repoId, ...(v.resources ?? [])], 'resource'),
      profile = v.profile ?? 'default';
    const id = v.id ?? randomUUID(),
      old = this.row('SELECT * FROM requests WHERE id=?', id);
    if (old) {
      check(
        old.matrix === v.matrixId &&
          old.rev === v.revision &&
          old.repo === v.repoId &&
          old.base === v.base &&
          old.candidate === v.candidate &&
          old.resources === json(resources) &&
          old.profile === profile &&
          old.evidence === v.evidenceId,
        'request id reused with different inputs',
      );
      return this.queueRow(old);
    }
    check(
      !isClosedStage(m.stage) && !Object.hasOwn(m.acceptedSources, v.repoId),
      'Matrix already complete for this repository',
    );
    const repo = this.getRepo(v.repoId);
    check(
      repo.trustedHead === v.base && repo.observedHead === v.base,
      'refresh and revalidate the candidate base before enqueueing',
    );
    this.write(
      "INSERT INTO requests(id,matrix,rev,repo,base,candidate,resources,profile,evidence,state) VALUES(?,?,?,?,?,?,?,?,?,'queued')",
      id,
      m.id,
      m.revision,
      v.repoId,
      v.base,
      v.candidate,
      json(resources),
      profile,
      v.evidenceId!,
    );
    this.write('DELETE FROM progress_reports WHERE matrix=? AND rev=? AND repo=?', m.id, m.revision, v.repoId);
    if (m.stage !== 'partial') this.setStage(m.id, 'waiting');
    this.emit('request.queued', m.id, {
      requestId: id,
      repoId: v.repoId,
      base: v.base,
      candidate: v.candidate,
    });
    return this.getRequest(id);
  }
  rebaseQueued(v: {
    requestId: string;
    expectedBase: string | null;
    newBase: string | null;
    evidenceId: string;
    profile?: string;
    newId: string;
  }): QueueItem {
    return this.transaction(() => {
      const old = this.getRequest(v.requestId);
      check(
        old.base === v.expectedBase && v.expectedBase !== v.newBase,
        'expected base mismatch or no change',
      );
      check(nonempty(v.newId, 'replacement request') !== old.id, 'replacement needs a new identity');
      const input: QueueInput = {
        id: v.newId,
        matrixId: old.matrixId,
        revision: old.revision,
        repoId: old.repoId,
        base: v.newBase,
        candidate: old.candidate,
        resources: old.resources,
        profile: v.profile ?? old.profile,
        evidenceId: v.evidenceId,
      };
      const previous = this.row('SELECT next FROM replacements WHERE previous=?', old.id);
      if (previous) {
        check(previous.next === v.newId, 'request already replaced differently');
        return this.enqueueInside(input);
      }
      check(old.state === 'queued', 'only a queued request can be replaced');
      check(!this.row('SELECT 1 FROM requests WHERE id=?', v.newId), 'replacement request id already used');
      this.write(
        "UPDATE requests SET state='withdrawn',reason=? WHERE id=?",
        '基线变化，已重新验证并入队',
        old.id,
      );
      const next = this.enqueueInside(input);
      this.write('INSERT INTO replacements VALUES(?,?)', old.id, next.id);
      this.emit('request.replaced', old.matrixId, {
        previous: old.id,
        next: next.id,
        oldBase: old.base,
        newBase: v.newBase,
      });
      return next;
    });
  }
  refreshLocalRequest(v: {
    requestId: string;
    expectedBase: string | null;
    newBase: string | null;
    resolved?: { path: string; commit: string };
  }): void {
    this.transaction(() => {
      const q = this.getRequest(v.requestId);
      // An explicit withdrawal can happen while the receiver is checking evidence.
      if (q.state === 'withdrawn') return;
      check(q.base === v.expectedBase, 'queued base changed');
      check(
        v.resolved
          ? q.state === 'blocked' && q.conflictPath === v.resolved.path
          : q.state === 'queued' && q.base !== v.newBase,
        'request is no longer available to refresh',
      );
      const repo = this.getRepo(q.repoId);
      check(repo.trustedHead === v.newBase && repo.observedHead === v.newBase, 'trusted base changed');
      const resolution = v.resolved?.commit ?? q.resolution ?? null;
      this.write(
        "UPDATE requests SET base=?,state='queued',reason=NULL,conflict_path=NULL,resolution=? WHERE id=?",
        v.newBase, resolution, q.id,
      );
      this.setComputedStage(q.matrixId);
      this.emit(v.resolved ? 'request.conflict_resolved' : 'request.base_refreshed', q.matrixId, {
        requestId: q.id, sequence: q.sequence, previousBase: q.base, base: v.newBase,
        ...(v.resolved && { resolution, conflictPath: q.conflictPath }),
      });
    });
  }
  withdraw(v: { requestId: string; reason: string }): QueueItem {
    return this.transaction(() => {
      const q = this.getRequest(v.requestId);
      nonempty(v.reason, 'withdrawal reason');
      if (q.state === 'withdrawn') return q;
      check(q.state === 'queued' || q.state === 'blocked', 'reconcile active claim or preserve accepted receipt');
      this.write("UPDATE requests SET state='withdrawn',reason=? WHERE id=?", v.reason, q.id);
      this.setComputedStage(q.matrixId);
      this.emit('request.withdrawn', q.matrixId, { requestId: q.id, reason: v.reason });
      return this.getRequest(q.id);
    });
  }
  private setComputedStage(id: string) {
    const m = this.getMatrix(id);
    if (isClosedStage(m.stage)) return;
    const count = Object.keys(m.acceptedSources).length;
    if (count) {
      this.setStage(id, count === m.repoIds.length ? 'accepted' : 'partial');
      return;
    }
    const act = this.row(
      "SELECT 1 FROM requests WHERE matrix=? AND rev=? AND state='claimed'",
      id,
      m.revision,
    );
    const queued = this.row(
      "SELECT 1 FROM requests WHERE matrix=? AND rev=? AND state='queued'",
      id,
      m.revision,
    );
    const blocked = !act && !queued && this.row(
      "SELECT reason FROM requests WHERE matrix=? AND rev=? AND state='blocked' ORDER BY seq LIMIT 1",
      id, m.revision,
    );
    this.setStage(id, act ? 'integrating' : queued ? 'waiting' : blocked ? 'blocked' : 'developing',
      blocked ? blocked.reason : null);
  }
  private eligibilityReason(q: QueueItem): string | null {
    const m = this.getMatrix(q.matrixId),
      r = this.getRepo(q.repoId);
    if (m.stage === 'superseded') return '需求已由后续交付替代';
    if (m.revision !== q.revision || m.stage === 'cancelled') return '需求已修订或取消';
    if (m.activity?.state === 'paused' || m.activity?.state === 'awaiting_user') return '等待需求恢复';
    if (r.trustedHead !== q.base || r.observedHead !== r.trustedHead) return '等待新基线核验或重新整合';
    if (!this.dependenciesReady(m)) return '等待依赖成果';
    return null;
  }
  private waitReason(q: QueueItem): string | null {
    const blocked = this.eligibilityReason(q);
    if (blocked) return blocked;
    for (const resource of q.resources) {
      const cap = this.row('SELECT size FROM capacity WHERE resource=?', resource)?.size ?? 1;
      const busy = this.row('SELECT COUNT(*) AS n FROM holds WHERE resource=?', resource)!.n;
      if (busy >= cap) return '等待资源 ' + resource;
    }
    return null;
  }
  private claimObject(r: Row): Claim {
    return {
      claimId: r.id,
      token: r.token,
      epoch: r.epoch,
      requests: this.rows('SELECT * FROM requests WHERE claim=? ORDER BY seq', r.id).map((q) =>
        this.queueRow(q),
      ),
    };
  }
  receptionQueue(repoId: string): QueueItem[] {
    return this.rows("SELECT * FROM requests WHERE repo=? AND state IN ('queued','blocked','claimed') ORDER BY seq", repoId)
      .map(row => this.queueRow(row));
  }
  claimNext(v: {
    owner: string;
    key: string;
    allowedRepoIds?: string[];
    resource?: string;
    batchLimit?: number;
    compatibleProfiles?: (first: string, next: string) => boolean;
  }): Claim | null {
    return this.transaction(() => {
      const owner = nonempty(v.owner, 'owner'),
        key = nonempty(v.key, 'claim idempotency key'),
        limit = v.batchLimit ?? 1;
      check(Number.isSafeInteger(limit) && limit > 0, 'invalid batch limit');
      const allowed = v.allowedRepoIds ? unique(v.allowedRepoIds, 'repository') : null;
      const input = hash({ allowed, resource: v.resource ?? null, limit });
      const old = this.row('SELECT * FROM claims WHERE owner=? AND idem=?', owner, key);
      if (old) {
        check(old.input === input, 'claim retry inputs changed');
        check(old.state === 'active', 'claim already finalized');
        return this.claimObject(old);
      }
      const assigned: QueueItem[] = [];
      const candidates = allowed?.length === 1
        ? this.rows("SELECT * FROM requests WHERE repo=? AND state IN ('queued','blocked','claimed') AND state='queued' ORDER BY seq", allowed[0])
        : this.rows("SELECT * FROM requests WHERE state='queued' ORDER BY seq");
      for (const r of candidates) {
        const q = this.queueRow(r);
        if ((allowed && !allowed.includes(q.repoId)) || (v.resource && !q.resources.includes(v.resource)))
          continue;
        if (this.waitReason(q) !== null) continue;
        if (assigned.length) {
          const first = assigned[0];
          if (first.repoId !== q.repoId) continue;
          // Do not jump past a ready, same-repository request with an incompatible profile or resource boundary.
          if (
            first.base !== q.base ||
            (first.profile !== q.profile && !v.compatibleProfiles?.(first.profile, q.profile)) ||
            json(first.resources) !== json(q.resources)
          )
            break;
        }
        assigned.push(q);
        if (assigned.length === limit) break;
      }
      if (!assigned.length) return null;
      const cid = randomUUID(),
        token = randomUUID();
      this.write(
        "INSERT INTO claims(id,owner,idem,input,token,state) VALUES(?,?,?,?,?,'active')",
        cid,
        owner,
        key,
        input,
        token,
      );
      for (const resource of assigned[0].resources)
        this.write('INSERT INTO holds VALUES(?,?)', cid, resource);
      for (const q of assigned) {
        this.write(
          "UPDATE requests SET state='claimed',owner=?,claim=?,reason=NULL WHERE id=?",
          owner,
          cid,
          q.id,
        );
        this.setComputedStage(q.matrixId);
      }
      this.emit('claim.granted', cid, { owner, requests: assigned.map((q) => q.id) });
      return this.claimObject(this.row('SELECT * FROM claims WHERE id=?', cid)!);
    });
  }
  reservePublication(v: { claimId: string; token: string; inputScopes?: ReturnType<GovernanceStore['inputScopes']> }): void {
    this.transaction(() => {
      const c = this.row('SELECT * FROM claims WHERE id=?', v.claimId);
      check(c && c.token === v.token && c.state === 'active', 'inactive or stale publication claim');
      if (this.row('SELECT 1 FROM publications WHERE claim=?', c.id)) return;
      const requests = this.claimObject(c).requests;
      check(requests.length > 0, 'empty publication claim');
      if (v.inputScopes) check(canonical(this.inputScopes(requests[0].repoId)) === canonical(v.inputScopes), 'Input contracts changed before publication. Recheck the affected source.');
      for (const q of requests)
        check(!this.eligibilityReason(q), 'source or dependency no longer eligible for publication');
      const cursor = this.row('SELECT COALESCE(MAX(seq),0) AS n FROM events')!.n;
      this.write('INSERT INTO publications VALUES(?,?,?)', c.id, requests[0].repoId, cursor);
      for (const q of requests)
        for (const d of this.getMatrix(q.matrixId).dependencies)
          this.write(
            'INSERT OR IGNORE INTO publication_dependencies VALUES(?,?,?,?,?)',
            c.id,
            d.producerId,
            d.revision,
            d.outputKey,
            d.qualification,
          );
      this.emit('publication.reserved', c.id, { requests: requests.map((q) => q.id) });
    });
  }
  releaseClaim(v: { claimId: string; token: string; reason: string; conflictPath?: string }): void {
    this.transaction(() => {
      nonempty(v.reason, 'release reason');
      const c = this.row('SELECT * FROM claims WHERE id=?', v.claimId);
      check(c && c.token === v.token, 'invalid or stale claim');
      if (c.state === 'released') return;
      check(c.state === 'active', 'claim already accepted');
      const assigned = this.claimObject(c).requests;
      if (v.conflictPath) {
        check(assigned.length === 1 && !this.row('SELECT 1 FROM publications WHERE claim=?', c.id),
          'only one unpublished request can be blocked by a confirmed conflict');
      }
      this.write('DELETE FROM publications WHERE claim=?', v.claimId);
      this.write('DELETE FROM holds WHERE claim=?', v.claimId);
      this.write("UPDATE claims SET state='released' WHERE id=?", v.claimId);
      this.write(
        'UPDATE requests SET claim=NULL,owner=NULL,state=?,reason=?,conflict_path=? WHERE claim=?',
        v.conflictPath ? 'blocked' : 'queued',
        v.reason,
        v.conflictPath ?? null,
        v.claimId,
      );
      for (const q of assigned) this.setComputedStage(q.matrixId);
      this.emit('claim.released', v.claimId, { reason: v.reason, requests: assigned.map((q) => q.id) });
      if (v.conflictPath) {
        const [q] = assigned;
        this.emit('request.conflict_blocked', q.matrixId, {
          requestId: q.id, sequence: q.sequence, base: q.base, candidate: q.candidate,
          path: v.conflictPath, reason: v.reason,
        });
      }
    });
  }
  recordBatchAcceptance(v: {
    claimId: string;
    token: string;
    oldHead: string | null;
    newHead: string;
    receipts: Acceptance[];
  }): QueueItem[] {
    // Only the trusted authority calls this after checking actual Git publication and exact-combination evidence.
    return this.transaction(() => {
      const c = this.row('SELECT * FROM claims WHERE id=?', v.claimId);
      check(c && c.token === v.token && c.state !== 'released', 'invalid or stale claim');
      const assigned = this.claimObject(c).requests,
        ids = new Set(v.receipts.map((r) => r.requestId));
      check(
        assigned.length &&
          ids.size === v.receipts.length &&
          ids.size === assigned.length &&
          assigned.every((q) => ids.has(q.id)),
        'batch must account for every claimed request',
      );
      nonempty(v.newHead, 'accepted source');
      for (const q of assigned) {
        const r = v.receipts.find((k) => k.requestId === q.id)!;
        check(
          r.acceptedHead === v.newHead && r.candidate === q.candidate && q.base === v.oldHead,
          'receipt source mismatch',
        );
        nonempty(r.evidenceId, 'verified integration evidence');
        if (c.state === 'accepted') {
          const stored = this.row('SELECT body FROM receipts WHERE request=?', q.id);
          check(
            stored && canonical(parse(stored.body)) === canonical(r),
            'retry differs from original receipt',
          );
        }
      }
      if (c.state === 'accepted') return assigned;
      const repo = this.getRepo(assigned[0].repoId);
      const reservation = this.row('SELECT cursor FROM publications WHERE claim=?', c.id);
      check(
        repo.trustedHead === v.oldHead &&
          (reservation || repo.observedHead === v.oldHead || repo.observedHead === v.newHead),
        'trusted or observed base changed',
      );
      for (const q of assigned) {
        const m = this.getMatrix(q.matrixId);
        check(
          m.revision === q.revision && this.dependenciesReady(m),
          'Matrix or dependency changed since claim',
        );
        const r = v.receipts.find((k) => k.requestId === q.id)!;
        this.write(
          'INSERT INTO receipts VALUES(?,?,?,?,?,?,?)',
          q.id,
          q.matrixId,
          q.revision,
          q.repoId,
          v.newHead,
          json(r),
          now(),
        );
        this.write("UPDATE requests SET state='accepted',reason=NULL WHERE id=?", q.id);
        this.setComputedStage(q.matrixId);
        this.emit('request.accepted', q.matrixId, {
          requestId: q.id,
          repoId: q.repoId,
          source: v.newHead,
          evidenceId: r.evidenceId,
        });
      }
      const newerObservation =
        reservation &&
        this.row(
          "SELECT 1 FROM events WHERE entity=? AND event='repo.observed' AND seq>?",
          repo.id,
          reservation.cursor,
        );
      this.write(
        'UPDATE repos SET trusted=?,observed=? WHERE id=?',
        v.newHead,
        newerObservation ? repo.observedHead : v.newHead,
        repo.id,
      );
      this.write('DELETE FROM publications WHERE claim=?', c.id);
      this.write('UPDATE in_use SET comparisons=NULL WHERE repo=?', repo.id);
      this.write('DELETE FROM holds WHERE claim=?', c.id);
      this.write("UPDATE claims SET state='accepted' WHERE id=?", c.id);
      this.emit('repo.trusted', repo.id, { source: v.newHead, previous: v.oldHead, claimId: c.id });
      return assigned.map((q) => this.getRequest(q.id));
    });
  }
  closeMatrix(v: { matrixId: string; revision: number; delivery: Delivery }): Matrix {
    // This entry is internal: evidenceId must already resolve to a verified result issued by the evidence controller.
    return this.transaction(() => {
      const m = this.getMatrix(v.matrixId),
        d = v.delivery;
      check(m.revision === v.revision && (!isClosedStage(m.stage) || m.stage === 'delivered'), 'invalid delivery revision');
      nonempty(d.evidenceId, 'verified delivery evidence');
      nonempty(d.summary, 'delivery summary');
      check(
        d.sources && typeof d.sources === 'object' && !Array.isArray(d.sources),
        'invalid delivery sources',
      );
      check(Array.isArray(d.outputs) && d.outputs.length > 0, 'verifiable result required');
      for (const link of d.outputs) {
        nonempty(link.label, 'result label');
        nonempty(link.kind, 'result type');
        nonempty(link.reference, 'result reference');
      }
      if (m.delivery) {
        check(canonical(m.delivery) === canonical(d), 'delivery already sealed with different inputs');
        return m;
      }
      check(this.dependenciesReady(m), 'dependencies unresolved');
      if (m.target !== 'research') {
        const required =
          m.target === 'release'
            ? Object.fromEntries(
                this.rows(
                  'SELECT repo,source FROM release_sources WHERE matrix=? AND rev=?',
                  m.id,
                  m.revision,
                ).map((r) => [r.repo, r.source]),
              )
            : m.acceptedSources;
        check(
          m.repoIds.length &&
            m.repoIds.every((id) => Object.hasOwn(required, id)) &&
            canonical(d.sources) === canonical(required),
          m.target === 'release'
            ? 'release scope still lacks a frozen artifact for the complete pinned repository combination'
            : 'delivery requires the exact complete accepted repository combination',
        );
      }
      this.write('INSERT INTO deliveries VALUES(?,?,?,?)', m.id, m.revision, json(d), now());
      this.setStage(m.id, 'delivered');
      this.emit('matrix.delivered', m.id, {
        revision: m.revision,
        evidenceId: d.evidenceId,
        sources: d.sources,
      });
      return this.getMatrix(m.id);
    });
  }
  supersedeWait(v: {
    matrixId: string; revision: number; waitId: string;
    replacementId: string; replacementRevision: number; trustedHeads: Record<string, string>;
  }): Matrix {
    return this.transaction(() => {
      const m = this.getMatrix(v.matrixId);
      const replacement = this.getMatrix(v.replacementId);
      check(m.revision === v.revision && replacement.revision === v.replacementRevision, 'Matrix revision changed');
      check(m.activity?.state === 'awaiting_user' && m.activity.waitId === v.waitId &&
        m.target === 'repo_accepted' && !Object.keys(m.acceptedSources).length, 'No matching open development wait');
      check(replacement.target === m.target && replacement.stage === 'delivered' && replacement.delivery &&
        m.repoIds.every(id => Object.hasOwn(replacement.acceptedSources, id) &&
          v.trustedHeads[id] && v.trustedHeads[id] === this.getRepo(id).trustedHead),
      'Replacement must be delivered and present in the trusted source of every affected repository');
      check(!this.row("SELECT 1 FROM requests WHERE matrix=? AND state IN ('queued','blocked','claimed')", m.id),
        'Reconcile outstanding requests before superseding a wait');
      this.setStage(m.id, 'superseded', '由「' + replacement.title + '」交付替代');
      this.emit('matrix.superseded', m.id, {
        revision: m.revision, replacementId: replacement.id, replacementRevision: replacement.revision,
        evidenceId: replacement.delivery.evidenceId, sources: replacement.acceptedSources,
      });
      return this.getMatrix(m.id);
    });
  }
  cancelMatrix(v: { matrixId: string; revision: number; reason: string }): Matrix {
    return this.transaction(() => {
      const m = this.getMatrix(v.matrixId);
      this.requireEditableScopes(m);
      nonempty(v.reason, 'cancel reason');
      check(m.revision === v.revision, 'Matrix revision changed');
      if (m.stage === 'cancelled') return m;
      check(
        !isClosedStage(m.stage) && !['partial', 'accepted'].includes(m.stage),
        'already accepted work cannot be cancelled retrospectively',
      );
      check(
        !this.row("SELECT 1 FROM requests WHERE matrix=? AND state='claimed'", m.id),
        'reconcile active claim before cancelling',
      );
      this.write(
        "UPDATE requests SET state='withdrawn',reason=? WHERE matrix=? AND state IN ('queued','blocked')",
        v.reason,
        m.id,
      );
      this.setStage(m.id, 'cancelled', v.reason);
      this.emit('matrix.cancelled', m.id, { reason: v.reason });
      return this.getMatrix(m.id);
    });
  }
  recordArtifact(v: { id: string; repoId: string; label: string; source: string; evidenceId: string }): void {
    this.transaction(() => this.recordArtifactInside(v));
  }
  private recordArtifactInside(v: {
    id: string;
    repoId: string;
    label: string;
    source: string;
    evidenceId: string;
  }): void {
    for (const k of ['id', 'label', 'source', 'evidenceId'] as const) nonempty(v[k], k);
    this.getRepo(v.repoId);
    const old = this.row('SELECT * FROM artifacts WHERE id=?', v.id);
    if (old) {
      check(
        old.repo === v.repoId &&
          old.label === v.label &&
          old.source === v.source &&
          old.evidence === v.evidenceId,
        'artifact identity already frozen',
      );
      return;
    }
    this.write(
      'INSERT INTO artifacts VALUES(?,?,?,?,?,?)',
      v.id,
      v.repoId,
      v.label,
      v.source,
      v.evidenceId,
      now(),
    );
    this.emit('artifact.frozen', v.repoId, v);
  }
  recordReleaseArtifacts(v: {
    matrixId: string;
    revision: number;
    artifacts: { id: string; repoId: string; label: string; source: string; evidenceId: string }[];
  }): void {
    this.transaction(() => {
      const m = this.getMatrix(v.matrixId);
      check(
        m.revision === v.revision && m.target === 'release' && m.stage !== 'cancelled',
        'release Matrix required',
      );
      check(
        v.artifacts.length === m.repoIds.length &&
          canonical(
            unique(
              v.artifacts.map((x) => x.repoId),
              'repository',
            ),
          ) === canonical(m.repoIds),
        'incomplete release source set',
      );
      for (const item of v.artifacts) {
        const old = this.row(
          'SELECT artifact FROM release_sources WHERE matrix=? AND rev=? AND repo=?',
          m.id,
          m.revision,
          item.repoId,
        );
        if (old) check(old.artifact === item.id, 'release scope already sealed with a different artifact');
        this.recordArtifactInside(item);
        if (!old)
          this.write(
            'INSERT INTO release_sources VALUES(?,?,?,?,?)',
            m.id,
            m.revision,
            item.repoId,
            item.source,
            item.id,
          );
      }
    });
  }
  recordUse(v: UseObservation): void {
    this.recordUseBatch([v]);
  }
  recordUseBatch(items: UseObservation[]): void {
    this.transaction(() => {
      check(
        items.length > 0 && new Set(items.map((x) => x.repoId)).size === items.length,
        'one observation per repository is required',
      );
      for (const v of items) {
        if (v.expectedSource !== undefined)
          check(
            this.getRepo(v.repoId).trustedHead === v.expectedSource,
            'comparison source changed; repeat the observation',
          );
        const artifact = this.row('SELECT * FROM artifacts WHERE id=? AND repo=?', v.artifactId, v.repoId);
        check(artifact, 'unknown artifact for repository');
        nonempty(v.evidenceId, 'usage proof');
        const time = new Date(v.observedAt).toISOString();
        const old = this.row('SELECT * FROM in_use WHERE repo=?', v.repoId);
        check(
          (old?.artifact ?? null) === v.expectedArtifactId || old?.artifact === v.artifactId,
          'observed active version changed',
        );
        check(!old || time >= old.observed_at, 'stale deployment observation');
        const named = (x: { matrixId: string; revision: number }) => {
          const s = this.row('SELECT body FROM specs WHERE matrix=? AND rev=?', x.matrixId, x.revision);
          check(
            s &&
              this.row(
                'SELECT 1 FROM receipts WHERE matrix=? AND rev=? AND repo=?',
                x.matrixId,
                x.revision,
                v.repoId,
              ),
            'version comparison needs an accepted revision',
          );
          return { ...x, title: parse(s.body).title };
        };
        const missing = v.missing?.map(named),
          unknown = v.unknown?.map(named);
        const comparisons = missing ? json(unknown?.length ? { missing, unknown } : missing) : null;
        if (old?.artifact === v.artifactId && old?.observed_at === time && old?.comparisons === comparisons)
          continue;
        this.write(
          'INSERT INTO in_use VALUES(?,?,?,?) ON CONFLICT(repo) DO UPDATE SET artifact=excluded.artifact,observed_at=excluded.observed_at,comparisons=excluded.comparisons',
          v.repoId,
          v.artifactId,
          time,
          comparisons,
        );
        this.emit('usage.observed', v.repoId, {
          artifactId: v.artifactId,
          observedAt: time,
          evidenceId: v.evidenceId,
        });
      }
    });
  }
  events(
    after = 0,
    limit = 100,
  ): { cursor: number; event: string; entity: string; at: string; data: unknown }[] {
    check(
      Number.isSafeInteger(after) && after >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= 5000,
      'invalid event range',
    );
    return this.rows('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?', after, limit).map((e) => ({
      cursor: e.seq,
      event: e.event,
      entity: e.entity,
      at: e.at,
      data: parse(e.body),
    }));
  }
  repositoryLineage({repoId, before, limit}: LineagePage, includeEngineering = false, labels?: ReadonlyMap<string, LineagePresentationLabel>) {
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 50 &&
      (before === undefined || Number.isSafeInteger(before) && before > 0), 'invalid lineage page');
    return this.transaction(() => {
      const repo = this.getRepo(repoId);
      const observedAt = now();
      const events = this.rows(
        "SELECT seq,event,at,body FROM events WHERE entity=? AND event IN ('repo.registered','repo.trusted') " +
        "AND seq<? ORDER BY seq DESC LIMIT ?", repoId, before ?? Number.MAX_SAFE_INTEGER, limit + 1,
      );
      const batches = events.slice(0, limit).flatMap(row => {
        const data = parse<{source?: string; trusted?: string | null; previous?: string | null; claimId?: string; evidence?: string}>(row.body);
        const head = row.event === 'repo.registered' ? data.trusted : data.source;
        if (!head) return [];
        return [{
          seq: Number(row.seq), at: String(row.at), head, previous: data.previous ?? null,
          kind: row.event === 'repo.registered' ? 'initial' as const : data.claimId ? 'batch' as const : 'external' as const,
          ...(row.event === 'repo.trusted' && !data.claimId && data.evidence && {externalEvidenceId: data.evidence}),
          claimId: data.claimId, members: [] as Array<{
            requestId: string; matrixId: string; revision: number; title: string; candidateOid: string;
            acceptedOid: string; integrationEvidenceId: string; resolutionOid?: string; module?: string; displayName?: string; compactName?: string; colorIndex?: number;
          }>,
        }];
      });
      const claims = new Map(batches.filter(batch => batch.claimId).map(batch => [batch.claimId, batch]));
      if (claims.size) {
        const members = this.rows(`SELECT q.id,q.claim,q.matrix,q.rev,q.candidate,q.resolution,r.body AS receipt,s.body AS spec
          FROM requests q JOIN receipts r ON r.request=q.id AND r.repo=q.repo AND r.matrix=q.matrix AND r.rev=q.rev
          JOIN specs s ON s.matrix=q.matrix AND s.rev=q.rev
          WHERE q.repo=? AND q.state='accepted' AND q.claim IN (SELECT value FROM json_each(?)) ORDER BY q.seq`,
          repoId, JSON.stringify([...claims.keys()]));
        for (const row of members) {
          const batch = claims.get(row.claim)!;
          const receipt = parse<Acceptance>(row.receipt);
          if (receipt.acceptedHead !== batch.head || receipt.candidate !== row.candidate || receipt.requestId !== row.id) continue;
          const spec = parse<MatrixSpec>(row.spec);
          batch.members.push({
            requestId:row.id, matrixId:row.matrix, revision:row.rev, title:spec.title, ...lineageDisplay(spec,labels?.get(String(row.matrix))),
            candidateOid:row.candidate, acceptedOid:receipt.acceptedHead, integrationEvidenceId:receipt.evidenceId,
            ...(row.resolution && {resolutionOid:row.resolution}),
          });
        }
      }
      const active = before === undefined ? this.rows(`
        SELECT m.id,m.rev,m.stage,s.digest,s.body,q.id AS request_id,q.state AS request_state,
          q.candidate,q.base,q.resolution,q.evidence,q.claim
        FROM matrices m JOIN specs s ON s.matrix=m.id AND s.rev=m.rev
        LEFT JOIN requests q ON q.matrix=m.id AND q.rev=m.rev AND q.repo=? AND q.state IN ('queued','claimed','blocked')
        WHERE m.stage NOT IN ('delivered','cancelled','superseded')
          AND json_extract(s.body,'$.target')='repo_accepted'
          AND ? IN (SELECT value FROM json_each(s.body,'$.repoIds'))
          AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.matrix=m.id AND r.rev=m.rev AND r.repo=?)
        ORDER BY m.changed DESC,m.id`, repoId,repoId,repoId).map(row => {
          const spec = parse<MatrixSpec>(row.body);
          return {matrixId: String(row.id), revision: Number(row.rev), title: spec.title, ...lineageDisplay(spec,labels?.get(String(row.id))),
          digest: String(row.digest), stage: String(row.stage), claimId: row.claim as string | null,
          request: row.request_id ? {
            id: String(row.request_id), state: String(row.request_state), candidateOid: String(row.candidate),
            integrationBase: row.base as string | null, forkEvidenceId: String(row.evidence),
            ...(row.resolution && {resolutionOid:String(row.resolution)}),
          } : null};
        }) : [];
      const publicationClaim = before === undefined ? this.row('SELECT claim FROM publications WHERE repo=?',repoId)?.claim as string | undefined : undefined;
      return {trustedHead: repo.trustedHead, active, batches, publicationClaim, observedAt,
        history: includeEngineering ? readEngineeringHistory(this.db,repoId,active,batches) : undefined,
        nextBefore: events.length > limit ? Number(events[limit - 1].seq) : null};
    }, true);
  }
  getOverview() {
    return this.transaction(() => {
      const repos = this.rows('SELECT id FROM repos ORDER BY name,id').map((r) => this.getRepo(r.id));
      const matrices = this.rows('SELECT id FROM matrices ORDER BY changed DESC,id').map((r) =>
        this.getMatrix(r.id),
      );
      const positions = new Map<string, number>();
      const queue = this.rows("SELECT * FROM requests WHERE state IN ('queued','blocked','claimed') ORDER BY seq").map(
        (r) => {
          const q = this.queueRow(r);
          const eligible = q.state === 'queued' && this.eligibilityReason(q) === null;
          const resourcePositions: Record<string, number> = Object.create(null);
          if (eligible)
            for (const resource of q.resources) {
              const position = (positions.get(resource) ?? 0) + 1;
              positions.set(resource, position);
              resourcePositions[resource] = position;
            }
          return {
            ...q,
            eligiblePosition: resourcePositions['repo:' + q.repoId] ?? null,
            resourcePositions,
            reason: q.state === 'queued' ? (this.waitReason(q) ?? q.reason) : q.reason,
          };
        },
      );
      const artifacts = this.rows(
        'SELECT a.*,u.artifact AS active FROM artifacts a LEFT JOIN in_use u ON u.repo=a.repo ORDER BY a.created DESC',
      ).map((a) => ({
        id: a.id,
        repoId: a.repo,
        label: a.label,
        source: a.source,
        createdAt: a.created,
        inUse: a.active === a.id,
      }));
      return {
        eventsCursor: Number(this.row('SELECT COALESCE(MAX(seq),0) AS n FROM events')!.n),
        repos,
        matrices,
        queue,
        artifacts,
      };
    }, true);
  }
}
