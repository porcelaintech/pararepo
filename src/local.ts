import {declaredPublicationEntry} from './project-workspace.ts';
import { preparePnpm } from './pnpm.ts';
import { releaseProgress } from './archive.ts';
import { runningVerifications } from './verification-capacity.ts';
import { installationSummaries } from './installation-overview.ts';
import { displayMatrix, displayRequest } from './overview-language.ts';
import { ProjectCatalog } from './project-catalog.ts';
import { repositoryProject, selectRepositorySource } from './project-workspace.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { detachedBaseline, discoverRepository, git, gitResult, GovernanceError, isTaskBranch, readRef, repositoryHeads, validateTargetRef, type RepositoryLocation } from './git.ts';
import { authorityState, initializeAuthority, createTaskWorkspace, type AuthorityState } from './workspaces.ts';
import { GovernanceStore, isClosedStage } from './store.ts';
import type { MatrixInput } from './store.ts';
import { approveProfile, loadApprovedProfile } from './profile.ts';
import { detectProjectProfile, optimizedPararepoProfile } from './project-profile.ts';
import { observeShared, type SharedBinding } from './shared.ts';

export type Binding = {
  matrixId: string;
  repoId: string;
  root: string;
  path: string;
  base: string | null;
  branch: string;
  profile: string;
};
export interface RepositoryOverviewDetails {
  trustedHeadCommittedAt?: string;
  pendingReceipts?: string[];
}
// Disable rename detection so every NUL-delimited record has one literal path.
function checkoutChanges(path: string, paths: string[] = []) {
  const status = gitResult(path, ['--no-optional-locks', '--literal-pathspecs', '-c', 'status.renames=false',
    'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', ...paths]);
  if (status.status !== 0) {
    if (gitResult(path, ['rev-parse', '--is-bare-repository']).stdout.trim() === 'true') return null;
    return {path, dirty:null, error:status.stderr.trim()};
  }
  const changes = status.stdout.split('\0').filter(Boolean).map(row => ({status:row.slice(0,2), path:row.slice(3)}));
  return {path, dirty:changes.length > 0, changes};
}

function taskCheckoutDirty(binding: Binding, source: string | null) {
  if (!existsSync(binding.path) || readRef(binding.path, 'HEAD') !== source ||
      gitResult(binding.path, ['symbolic-ref', '-q', 'HEAD']).stdout.trim() !== 'refs/heads/' + binding.branch) return null;
  return checkoutChanges(binding.path)?.dirty ?? null;
}

export const defaultHome = () => resolve(process.env.PARAREPO_HOME || join(homedir(), '.pararepo'));
export class LocalRuntime {
  readonly home: string;
  readonly store: GovernanceStore;
  readonly db: DatabaseSync;
  readonly catalog: ProjectCatalog;
  constructor(home = defaultHome()) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.home = realpathSync(home);
    this.store = new GovernanceStore(join(this.home, 'ledger.sqlite'));
    this.db = new DatabaseSync(join(this.home, 'runtime.sqlite'));
    this.catalog = new ProjectCatalog(this.db);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS sightings(commonDir TEXT PRIMARY KEY,name TEXT NOT NULL,head TEXT,firstSeen TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS roots(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,target TEXT NOT NULL,profile TEXT NOT NULL,shared TEXT);
      CREATE TABLE IF NOT EXISTS root_identities(repo TEXT PRIMARY KEY,commonDir TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bindings(matrixId TEXT,repoId TEXT,root TEXT,path TEXT,base TEXT,branch TEXT,profile TEXT,PRIMARY KEY(matrixId,repoId));
      CREATE TABLE IF NOT EXISTS journal(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,active TEXT,generation TEXT,delivered TEXT);
      CREATE TABLE IF NOT EXISTS intake_waits(session TEXT PRIMARY KEY,prompt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS intake_turns(
        session TEXT NOT NULL,prompt INTEGER NOT NULL,repo TEXT,observed TEXT,reminded TEXT,ended TEXT,reviewed TEXT,
        PRIMARY KEY(session,prompt));
      CREATE TABLE IF NOT EXISTS intake_outcomes(
        session TEXT NOT NULL,prompt INTEGER NOT NULL,outcome TEXT NOT NULL,
        planned INTEGER NOT NULL DEFAULT 0,action TEXT,
        PRIMARY KEY(session,prompt,outcome)
      );
      CREATE INDEX IF NOT EXISTS intake_turns_by_repo ON intake_turns(repo,reminded) WHERE reviewed IS NULL;
      CREATE TABLE IF NOT EXISTS registration_issues(
        id TEXT PRIMARY KEY,title TEXT NOT NULL,repos TEXT NOT NULL,kind TEXT NOT NULL,observed TEXT NOT NULL);
    `);
  }
  close() {
    this.db.close();
    this.store.close();
  }
  binding(matrixId: string, repoId: string): Binding {
    const b = this.db.prepare('SELECT * FROM bindings WHERE matrixId=? AND repoId=?').get(matrixId, repoId);
    if (!b) throw new Error('No task worktree binding for this repository.');
    return b as unknown as Binding;
  }
  bindings(matrixId: string): Binding[] {
    return this.db
      .prepare('SELECT * FROM bindings WHERE matrixId=? ORDER BY repoId')
      .all(matrixId) as unknown as Binding[];
  }
  root(id: string) {
    const r = this.db.prepare('SELECT * FROM roots WHERE id=?').get(id);
    if (!r) throw new Error('Repository is not registered on this authority.');
    return r as unknown as {
      id: string;
      cwd: string;
      target: string;
      profile: string;
      shared: string | null;
    };
  }
  setShared(id: string, binding: SharedBinding) {
    this.root(id);
    this.db.prepare('UPDATE roots SET shared=? WHERE id=?').run(JSON.stringify(binding), id);
  }
  readJournal<T>(id: string): T | null {
    const r = this.db.prepare('SELECT data FROM journal WHERE id=?').get(id);
    return r ? JSON.parse(String(r.data)) : null;
  }
  writeJournal(id: string, data: unknown) {
    this.db
      .prepare('INSERT INTO journal VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(id, JSON.stringify(data));
  }
  sight(path: string, existingOnly = false) {
    const loc = existingOnly || existsSync(path) ? selectRepositorySource(path).repo : discoverRepository(path);
    if (!loc) return null;
    return this.recordSighting(loc, authorityState(loc.root));
  }
  private rememberRepositoryLabel(repoId: string, name: string) {
    const key='repository-label:'+repoId;
    if(this.readJournal<string>(key)!==name) this.writeJournal(key,name);
  }
  private recordSighting(loc: RepositoryLocation, authority: AuthorityState | null) {
    if (authority) {
      // A sighting records the actual target ref. Admission still requires independent evidence.
      const local = this.db.prepare('SELECT cwd,shared FROM roots WHERE id=?').get(authority.id);
      const commonDir = this.repositoryCommonDir(authority.id);
      if (local && !local.shared && (commonDir ? commonDir === loc.commonDir : local.cwd === loc.root)) {
        const label = repositoryProject(loc.root, authority.targetRef, loc.commonDir)?.name ?? basename(String(local.cwd));
        this.rememberRepositoryLabel(authority.id,label);
        const previous = this.store.getRepo(authority.id);
        if (previous.observedHead !== authority.observedHead) {
          this.store.observeHead({repoId:authority.id,head:authority.observedHead,expectedObserved:previous.observedHead});
        }
      }
      return loc;
    }
    this.db
      .prepare(
        'INSERT INTO sightings VALUES(?,?,?,?) ON CONFLICT(commonDir) DO UPDATE SET name=excluded.name,head=excluded.head',
      )
      .run(loc.commonDir, repositoryProject(loc.root, loc.branchRef, loc.commonDir)?.name ?? basename(loc.root),
        loc.head, new Date().toISOString());
    return loc;
  }
  repositoryAudit(repoId: string, inspectWorktrees = true) {
    const repo = this.store.getRepo(repoId);
    const root = this.root(repoId);
    const rows = this.db.prepare('SELECT * FROM bindings WHERE repoId=? ORDER BY matrixId').all(repoId) as unknown as Binding[];
    const refs = new Map(git(root.cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'])
      .split('\n').filter(Boolean).map(line => line.split(' ') as [string,string]));
    const included = new Set(repo.trustedHead && !root.shared ? git(root.cwd,
      ['--no-replace-objects','for-each-ref','--merged',repo.trustedHead,'--format=%(refname)','refs/heads/']).split('\n') : []);
    const tasks = rows.map(b => {
      const ref = 'refs/heads/' + b.branch;
      const source = refs.get(ref) ?? null;
      const m = this.store.getMatrix(b.matrixId);
      const accepted = m.acceptedSources[repoId] ?? null;
      const submitted = this.readJournal<string>('submitted-source:' + m.digest + ':' + repoId);
      const receiptPending = !accepted && !!source && submitted === source && source !== b.base &&
        included.has(ref) && m.target === 'repo_accepted' && !isClosedStage(m.stage);
      const dirty = inspectWorktrees || receiptPending ? taskCheckoutDirty(b, source) : null;
      return { matrixId:m.id, revision:m.revision, target:m.target, stage:m.stage, source, base:b.base, accepted, submitted,
        dirty, sourceInRepo:!!source && included.has(ref), receiptPending:receiptPending && dirty === false };
    });
    const owned = new Set([root.target,...rows.map(b => 'refs/heads/' + b.branch)]);
    const otherBranches = [...refs.entries()].filter(([ref]) => !owned.has(ref))
      .map(([ref,source]) => ({ref,source,sourceInRepo:included.has(ref)}));
    const unreviewedIntake = inspectWorktrees ? this.db.prepare(`
      SELECT session AS sessionId,prompt AS turn,observed,reminded,ended FROM intake_turns
      WHERE repo=? AND reviewed IS NULL AND (reminded IS NOT NULL OR ended IS NOT NULL)
      ORDER BY observed DESC`).all(repoId) : [];
    return { repoId, trustedHead:repo.trustedHead, tasks, otherBranches, unreviewedIntake,
      ...(inspectWorktrees && {originalCheckout: checkoutChanges(root.cwd)}) };
  }
  assertDesktopReleaseReady(repoId: string) {
    const { trustedHead, tasks } = this.repositoryAudit(repoId, false);
    const pending = tasks.filter(task =>
      task.target === 'repo_accepted' && !['cancelled', 'superseded'].includes(task.stage) &&
      task.submitted && task.submitted !== task.base && !task.accepted
    );
    if (pending.length) {
      const names = pending.map(task => task.matrixId + ' (' + task.stage + ')').join(', ');
      throw new Error('Fixed submissions are missing acceptance receipts: ' + names +
        '. Reconcile them or explicitly select the received changes for a partial release.');
    }
    return trustedHead;
  }
  overviewVersion() {
    const dataVersion = this.db.prepare('PRAGMA data_version').get()?.data_version;
    const changes = this.db.prepare('SELECT total_changes() AS changes').get()?.changes;
    // A verification lease can advance before any ledger event is written.
    const queue = join(this.home, 'verification-capacity', 'queue.sqlite');
    const verification = [queue, queue + '-wal'].map(path => {
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
      return stat ? stat.ino + ':' + stat.mtimeNs + ':' + stat.size : '';
    });
    return [this.store.changeVersion(), dataVersion, changes, ...verification].join('/');
  }
  supersedeWait(matrixId: string, revision: number, replacementId: string, replacementRevision: number) {
    const m = this.store.getMatrix(matrixId);
    const replacement = this.store.getMatrix(replacementId);
    if (m.revision !== revision || replacement.revision !== replacementRevision)
      throw new Error('Matrix revision changed');
    if (m.activity?.state !== 'awaiting_user') throw new Error('No matching open development wait');
    const trustedHeads = Object.fromEntries(m.repoIds.map(id => {
      const head = this.store.getRepo(id).trustedHead;
      const source = replacement.acceptedSources[id];
      if (!head || !source || gitResult(this.root(id).cwd,
        ['--no-replace-objects', 'merge-base', '--is-ancestor', source, head]).status !== 0)
        throw new Error('Replacement source is absent from the trusted baseline: ' + id);
      return [id, head];
    }));
    return this.store.supersedeWait({
      matrixId, revision, waitId: m.activity.waitId, replacementId, replacementRevision, trustedHeads,
    });
  }
  verificationOverview() {
    const data = this.store.getOverview();
    const running = runningVerifications(this.home);
    return { ...data, matrices: data.matrices.map(m => ({
      ...m, verifyingRepoIds: [...(running.get(m.digest) ?? [])],
    })) };
  }
  repositoryReceiptCandidates(repoId: string) {
    const root = this.db.prepare('SELECT shared FROM roots WHERE id=?').get(repoId);
    if (!root) return undefined;
    if (root.shared) return [];
    // The lineage projection selects open repo_accepted revisions without a receipt for this repository.
    const {active} = this.store.repositoryLineage({repoId, limit:1});
    return active.flatMap(({matrixId, digest}) => {
      const submitted = this.readJournal<string>('submitted-source:' + digest + ':' + repoId);
      if (!submitted) return [];
      const binding = this.db.prepare('SELECT * FROM bindings WHERE matrixId=? AND repoId=?')
        .get(matrixId, repoId) as Binding | undefined;
      return binding && submitted !== binding.base ? [{matrixId, digest, submitted, binding}] : [];
    }).sort((a,b) => a.matrixId < b.matrixId ? -1 : a.matrixId > b.matrixId ? 1 : 0);
  }
  repositoryOverviewDetails(repoId: string, trustedHead: string, knownCommittedAt?: string): RepositoryOverviewDetails {
    if (this.store.getRepo(repoId).trustedHead !== trustedHead) return {};
    try {
      const root = this.root(repoId);
      const committedAt = knownCommittedAt ?? git(root.cwd, ['--no-replace-objects', 'show', '-s', '--format=%cI',
        '--end-of-options', trustedHead, '--']);
      const candidates = this.repositoryReceiptCandidates(repoId);
      const pendingReceipts: string[] = [];
      if (candidates?.length) {
        const merged = new Set(git(root.cwd, ['--no-replace-objects', 'for-each-ref', '--merged', trustedHead,
          '--format=%(refname) %(objectname)', ...candidates.map(({binding}) => 'refs/heads/' + binding.branch)]).split('\n'));
        for (const {binding, submitted} of candidates) {
          if (merged.has('refs/heads/' + binding.branch + ' ' + submitted) && taskCheckoutDirty(binding, submitted) === false)
            pendingReceipts.push(binding.matrixId);
        }
      }
      return {trustedHeadCommittedAt: Number.isFinite(Date.parse(committedAt)) ? committedAt : undefined, pendingReceipts};
    } catch {
      // Keep the recorded trusted identity when the local Git evidence is unavailable.
      return {};
    }
  }
  overview({ discoverLabels = true, includeRepositoryDetails = true } = {}) {
    const data = this.verificationOverview();
    const installations = installationSummaries(this.home, data);
    const sightings = this.db.prepare('SELECT * FROM sightings ORDER BY firstSeen').all();
    const roots = new Map(this.db.prepare('SELECT id,cwd,target,commonDir FROM roots LEFT JOIN root_identities ON root_identities.repo=roots.id').all()
      .map(({ id, cwd, target, commonDir }) => [String(id), { cwd: String(cwd), target: String(target), commonDir: typeof commonDir === 'string' ? commonDir : undefined }]));
    const inputScopes = this.repositoryInputs(data.repos.map(repo => repo.id));
    return {
      ...data,
      projects: this.catalog.list(),
      artifacts: data.artifacts.map(a => installations.has(a.id) ? { ...a, installation: installations.get(a.id) } : a),
      queue: data.queue.map(displayRequest),
      matrices: data.matrices.map(displayMatrix).map(({ sessionId, delivery, activity, ...m }) => ({
        ...m,
        releaseProgress: releaseProgress(this.home, m),
        ...(m.dependencies.length && { inputUpdates: inputScopes.filter(scope =>
          m.repoIds.includes(scope.repoId) && m.dependencies.some(d => d.sha256 && d.outputKey === scope.outputKey &&
            (d.producerId !== scope.producerId || d.revision !== scope.revision))).map(scope =>
              ({ outputKey: scope.outputKey, producerId: scope.producerId, revision: scope.revision })) }),
        executor: sessionId?.match(/^(codex|claude|deepseek|chatgpt-work|mcp|adapter\.[a-z0-9][a-z0-9-]{0,47}):/u)?.[1] ?? null,
        activity: activity?.state === 'awaiting_user'
          ? { state: activity.state, question: activity.question, observedAt: activity.observedAt, startedAt: activity.startedAt }
          : activity,
        delivery: delivery ? { evidenceId: delivery.evidenceId, summary: delivery.summary } : null,
      })),
      registrationIssues: this.db.prepare(
        'SELECT * FROM registration_issues ORDER BY observed DESC LIMIT 25',
      ).all().map(row => ({
        id: row.id, title: row.title, repoIds: JSON.parse(String(row.repos)), kind: row.kind, observedAt: row.observed,
      })),
      repos: [
        ...data.repos.map((repo) => {
          const root = roots.get(repo.id);
          if (!root) return repo;
          const { cwd, target, commonDir } = root;
          const name = discoverLabels ? repositoryProject(cwd,target,commonDir)?.name
            : this.readJournal<string>('repository-label:' + repo.id);
          const display = name ? {...repo,name} : repo;
          if (!repo.trustedHead || !includeRepositoryDetails) return display;
          return { ...display, ...this.repositoryOverviewDetails(repo.id, repo.trustedHead) };
        }),
        ...sightings.map((s) => ({
          id: 'observed-' + createHash('sha256').update(String(s.commonDir)).digest('hex'),
          name: discoverLabels ? repositoryProject(String(s.commonDir), null, String(s.commonDir))?.name ?? s.name : s.name,
          trustedHead: null,
          observedHead: s.head,
          versionDiff: null,
          baselineStatus: 'awaiting_identification',
        })),
      ],
    };
  }
  async trackRegistration<T>(
    session: string, input: {id: string; title: string; repoPaths: string[]}, begin: () => Promise<T>,
  ): Promise<T> {
    const key = createHash('sha256').update(JSON.stringify([session, input.id])).digest('hex');
    try {
      const result = await begin();
      try { this.db.prepare('DELETE FROM registration_issues WHERE id=?').run(key); } catch { /* Diagnostic only. */ }
      return result;
    } catch (error) {
      // Preserve the authoritative error for the agent, and expose only a bounded,
      // actionable classification to the dashboard.
      try {
        const message = error instanceof Error ? error.message : '';
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        const kind = code === 'needs_baseline' || code === 'stable_source_unavailable' || message.includes('needs_baseline') ? 'baseline'
          : code === 'repository_path' ? 'repository' : 'registration';
        const repoIds = input.repoPaths.flatMap(path => {
          try {
            const repo = isAbsolute(path) ? selectRepositorySource(path).repo : null;
            return repo ? [authorityState(repo.root)?.id ?? 'observed-' + createHash('sha256').update(repo.commonDir).digest('hex')] : [];
          } catch { return []; }
        });
        this.db.prepare(`INSERT INTO registration_issues VALUES(?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET title=excluded.title,repos=excluded.repos,kind=excluded.kind,observed=excluded.observed`)
          .run(key, input.title.trim().replace(/\s+/gu, ' ').slice(0, 120), JSON.stringify([...new Set(repoIds)]), kind, new Date().toISOString());
      } catch { /* A missing diagnostic must not hide the original failure. */ }
      throw error;
    }
  }

  private worktreeAt(path: string): Binding | undefined {
    return this.db.prepare(`SELECT * FROM bindings WHERE path=? OR instr(?, path || ?)=1
      ORDER BY length(path) DESC LIMIT 1`).get(path, path, sep) as Binding | undefined;
  }

  observeTaskTool(session: string, promptSequence: number, cwd: string) {
    const bound = this.worktreeAt(realpathSync(cwd));
    this.store.refreshTurnActivity(session, promptSequence, bound?.matrixId);
  }

  observeTaskEdit(session: string, promptSequence: number, paths: string[]) {
    if (!paths.length) return;
    const active = this.store.activeMatricesForSession(session, promptSequence);
    if (!active.length) return;
    const bindings = paths.map(path => this.worktreeAt(path));
    const first = bindings[0];
    const outside = paths.filter((_, index) => !bindings[index]);
    if (outside.length) {
      const options = active
        .filter(m => m.activity?.state !== 'awaiting_user' && m.activity?.state !== 'paused')
        .flatMap(m => this.bindings(m.id).filter(b => !m.acceptedSources[b.repoId]));
      const notices: string[] = [];
      for (const root of new Set(options.map(b => b.root))) {
        const relativePaths = outside.filter(path => path.startsWith(root + sep)).map(path => path.slice(root.length + 1));
        if (!relativePaths.length) continue;
        const checkout = checkoutChanges(root, relativePaths);
        if (!checkout?.dirty) continue;
        const workspaces = options.filter(b => b.root === root).map(b => ({matrixId:b.matrixId, path:b.path}));
        notices.push('The edit targeted the original checkout ' + JSON.stringify(root) +
          '. Review the local changes at ' + JSON.stringify(checkout.changes?.map(c => c.path)) +
          ' and carry the intended edits into the corresponding task worktree. Preserve any pre-existing work. ' +
          'Task worktrees in this conversation: ' + JSON.stringify(workspaces));
      }
      if (notices.length) return notices.join('\n');
    }
    if (!first || !bindings.every((binding): binding is Binding => !!binding && binding.matrixId === first.matrixId)) return;
    const m = active.find(matrix => matrix.id === first.matrixId);
    if (!m) return;
    const activity = m.activity;
    if (activity?.state === 'awaiting_user' || activity?.state === 'paused') return;
    this.store.recordActivity({
      editedRepoIds: [...new Set(bindings.map(binding => binding.repoId))],
      matrixId: m.id, revision: m.revision, sessionId: session, promptSequence, state: 'working', phase: 'developing',
    });
  }

  baselineChoices(path: string) {
    const { repo: loc, workspace } = selectRepositorySource(path);
    if (!loc) throw new Error('No repository identified.');
    this.recordSighting(loc, authorityState(loc.root));
    const refs = git(loc.root, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])
      .split('\n')
      .filter((r) => r && !isTaskBranch(r) && (!workspace || r === workspace.targetRef));
    return refs.map((ref) => {
      const source = readRef(loc.root, ref);
      const name = gitResult(loc.root, ['show', ref + ':README.md'])
        .stdout.split('\n')
        .find((l) => l.startsWith('# '))
        ?.slice(2, 130)
        .trim();
      const page = gitResult(loc.root, ['show', ref + ':index.html'])
        .stdout.match(/<title[^>]*>([^<>]{1,160})<\/title>/iu)?.[1]
        ?.trim();
      const change = git(loc.root, ['log', '-1', '--format=%s', ref]).slice(0, 180);
      return { targetRef: ref, source, product: page || name || repositoryProject(loc.root, ref, loc.commonDir)?.name || basename(loc.root), lastChange: change };
    });
  }
  private repositoryCommonDir(id: string) {
    return this.db.prepare('SELECT commonDir FROM root_identities WHERE repo=?').get(id)?.commonDir as string | undefined;
  }
  private registeredLocation(loc: RepositoryLocation, state: AuthorityState) {
    const registered = this.db.prepare('SELECT cwd FROM roots WHERE id=?').get(state.id);
    if (!registered) return { root: loc.root };
    const previous = String(registered.cwd);
    const recorded = this.repositoryCommonDir(state.id);
    const sameStore = (path: string) => {
      try {
        const source = discoverRepository(path, { existingOnly: true });
        return source?.root === path && source.commonDir === loc.commonDir;
      } catch { return false; }
    };
    if (recorded && recorded !== loc.commonDir)
      throw new GovernanceError('repository_path', 'This checkout carries a registered authority identity but uses a different Git store. Open the original repository before retrying.');
    if (previous === loc.root || sameStore(previous)) return { root: previous };
    // Older registrations may still be linked by existing Pararepo worktrees.
    if ((!recorded && !this.db.prepare('SELECT path FROM bindings WHERE repoId=?').all(state.id)
        .some(({path}) => sameStore(String(path)))) || state.base !== this.store.getRepo(state.id).trustedHead)
      throw new GovernanceError('repository_path', 'The registered location moved and its Git store or last trusted baseline could not be confirmed. Restore the original checkout or reconcile its authority before retrying.');
    return { root: loc.root, previousRoot: previous };
  }
  private resolveRepository(path: string, chosenTarget?: string, createEmpty = false) {
    if (!isAbsolute(path) || /[\0\r\n]/u.test(path))
      throw new GovernanceError('repository_path', 'Use an existing absolute path to the intended repository.');
    if (chosenTarget && isTaskBranch(chosenTarget))
      throw new GovernanceError('needs_baseline', 'Choose an existing product branch. A private task branch cannot become its baseline.');
    const { repo: loc, workspace, snapshotBase } = selectRepositorySource(path, chosenTarget);
    if (!loc) {
      if (createEmpty && existsSync(path) && statSync(path).isDirectory() && readdirSync(path).length === 0) {
        const root = realpathSync.native(path);
        const target = chosenTarget ?? 'refs/heads/main';
        validateTargetRef(root, target);
        return {root, identity:root, target, state:null, initialize:true};
      }
      throw new GovernanceError('repository_path', 'No identifiable repository at ' + JSON.stringify(path) +
        '. Select an existing product directory, or an empty directory for its first version.');
    }
    chosenTarget ??= workspace?.targetRef;
    const state = authorityState(loc.root);
    if (state) {
      if (chosenTarget && chosenTarget !== state.targetRef)
        throw new GovernanceError('needs_baseline', 'This repository is already bound to ' + state.targetRef +
          '. The requested baseline ' + chosenTarget + ' belongs in a separate repository checkout and authority.');
      const location = this.registeredLocation(loc, state);
      if (snapshotBase && state.observedHead !== snapshotBase)
        throw new GovernanceError('needs_baseline', 'The Git branch changed after the stable snapshot was identified. Retry once the snapshot and branch agree.');
      this.recordSighting(loc, state);
      return {...location, identity:loc.commonDir, target:state.targetRef, state, initialize:false, snapshotBase};
    }
    this.recordSighting(loc, null);
    const heads = repositoryHeads(loc.root);
    const upstream = gitResult(loc.root, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
    const remoteRef = upstream.status === 0 ? upstream.stdout.trim() : null;
    const matchingDefault = remoteRef?.startsWith('refs/remotes/origin/')
      ? 'refs/heads/' + remoteRef.slice('refs/remotes/origin/'.length) : null;
    const localDefault = heads.find(([ref]) => ref === matchingDefault);
    const agreedTarget = localDefault && localDefault[1] === readRef(loc.root, remoteRef!) ? localDefault[0] : null;
    const distinct = new Set(heads.map(([, head]) => head));
    const currentBranch = loc.branchRef && !isTaskBranch(loc.branchRef) ? loc.branchRef : null;
    const target = chosenTarget ?? agreedTarget ?? (distinct.size <= 1 ? currentBranch ?? detachedBaseline(loc, heads) : null);
    if (!target)
      throw new GovernanceError('needs_baseline', 'needs_baseline: use pararepo_baselines to choose an existing product branch. If the detached commit has no branch, create the intended branch before retrying.');
    validateTargetRef(loc.root, target);
    if (!heads.some(([ref]) => ref === target) && (heads.length || target !== loc.branchRef || loc.head))
      throw new GovernanceError('needs_baseline', 'Selected baseline does not exist or is a private task branch.');
    return {root:loc.root, identity:loc.commonDir, target, state, initialize:false, snapshotBase};
  }
  async attach(path: string, chosenTarget?: string, createEmpty = false, expectedSnapshot?: string) {
    const choice = this.resolveRepository(path, chosenTarget, createEmpty);
    if (expectedSnapshot && choice.snapshotBase !== expectedSnapshot)
      throw new GovernanceError('needs_baseline', 'The selected stable snapshot changed before confirmation. Select the intended snapshot again.');
    if (choice.snapshotBase && choice.state && choice.state.base !== choice.snapshotBase)
      throw new GovernanceError('needs_baseline', 'The selected stable commit is awaiting independent Git baseline verification.');
    return this.attachResolved(choice);
  }
  async refreshRepositoryProfile(repoId: string): Promise<string> {
    const root = this.root(repoId);
    if (root.shared) return root.profile;
    const policy = await loadApprovedProfile(this.home, root.profile);
    const updated = optimizedPararepoProfile(policy);
    if (!updated) return root.profile;
    const profile = await approveProfile(this.home, updated);
    this.db.prepare('UPDATE roots SET profile=? WHERE id=? AND profile=?').run(profile, repoId, root.profile);
    return this.root(repoId).profile;
  }
  private async attachResolved(choice: ReturnType<LocalRuntime['resolveRepository']>) {
    const {root, target, identity, previousRoot, snapshotBase} = choice;
    if (choice.initialize) git(root, ['init', '-b', target.slice('refs/heads/'.length)]);
    const commonDir = choice.initialize ? discoverRepository(root, {existingOnly:true})!.commonDir : identity;
    if (snapshotBase && readRef(root, target) !== snapshotBase)
      throw new GovernanceError('needs_baseline', 'The Git branch changed after the stable snapshot was identified. Retry once the snapshot and branch agree.');
    const state = choice.state ?? initializeAuthority(root, {targetRef:target, expectedBase:snapshotBase ?? readRef(root,target)});
    const project = repositoryProject(root, target, commonDir);
    const repo = this.store.registerRepo({
      id: state.id,
      authority: state.id,
      name: project?.name ?? basename(root),
      observedHead: state.base,
      trustedHead: state.base,
    });
    const existing = this.db.prepare('SELECT profile FROM roots WHERE id=?').get(repo.id);
    const profile = existing
      ? await this.refreshRepositoryProfile(repo.id)
      : await approveProfile(this.home, (await detectProjectProfile(root, state.base)).profile);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR IGNORE INTO roots VALUES(?,?,?,?,NULL)').run(repo.id, root, state.targetRef, profile);
      this.db.prepare('INSERT OR IGNORE INTO root_identities VALUES(?,?)').run(repo.id, commonDir);
      if (this.repositoryCommonDir(repo.id) !== commonDir)
        throw new GovernanceError('repository_path', 'The registered Git store changed. Reopen the original repository before retrying.');
      if (previousRoot && this.root(repo.id).cwd !== root) {
        const moved = this.db.prepare('UPDATE roots SET cwd=? WHERE id=? AND cwd=?').run(root, repo.id, previousRoot);
        if (!moved.changes) throw new GovernanceError('repository_path', 'The registered checkout location changed. Retry with its current path.');
        this.db.prepare('UPDATE bindings SET root=? WHERE repoId=? AND root=?').run(root, repo.id, previousRoot);
      }
      this.rememberRepositoryLabel(repo.id,project?.name ?? basename(root));
      this.catalog.resolveObserved('observed-' + createHash('sha256').update(commonDir).digest('hex'), repo.id);
      this.db.prepare('DELETE FROM sightings WHERE commonDir=?').run(commonDir);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    const entry = declaredPublicationEntry(root,target);
    if (entry) this.db.prepare('INSERT OR IGNORE INTO journal VALUES(?,?)')
      .run('publication-entry:' + repo.id, JSON.stringify(entry));
    const registered = this.root(repo.id);
    const observed = registered.shared
      ? observeShared(registered.cwd, JSON.parse(registered.shared)).head
      : state.observedHead;
    if (observed !== repo.observedHead)
      this.store.observeHead({ repoId: repo.id, head: observed, expectedObserved: repo.observedHead });
    const current = this.store.getRepo(repo.id);
    return project ? { ...current, name: project.name } : current;
  }
  async begin(input: Omit<MatrixInput, 'repoIds'> & { repoPaths: string[]; targetRef?: string }) {
    const choices = new Map<string, ReturnType<LocalRuntime['resolveRepository']>>();
    for (const path of input.repoPaths) {
      const choice = this.resolveRepository(path, input.targetRef, true);
      const previous = choices.get(choice.identity);
      if (previous && previous.target !== choice.target)
        throw new GovernanceError('needs_baseline', 'The selected worktrees point to different branches of the same repository. Choose the intended baseline.');
      if (previous?.snapshotBase && choice.snapshotBase && previous.snapshotBase !== choice.snapshotBase)
        throw new GovernanceError('needs_baseline', 'The stable entry changed while resolving the selected paths. Retry with one confirmed snapshot.');
      if (!previous) choices.set(choice.identity, choice);
      else if (choice.snapshotBase) choices.set(choice.identity, {...previous, snapshotBase: choice.snapshotBase});
    }
    const repos = [];
    for (const choice of choices.values()) {
      repos.push({ repo: await this.attachResolved(choice), snapshotBase: choice.snapshotBase });
    }
    const m = this.store.createMatrix({ ...input, repoIds: repos.map(({repo}) => repo.id) });
    if (m.sessionId && input.sessionId !== m.sessionId)
      throw new Error('Requirement belongs to another native session.');
    for (const {repo, snapshotBase} of repos) {
      const pinned = this.bindings(m.id).find((b) => b.repoId === repo.id);
      if (pinned) {
        if (snapshotBase && pinned.base !== snapshotBase)
          throw new GovernanceError('needs_baseline', 'The existing task already has a different fixed baseline. Continue in its registered worktree.');
        continue;
      }
      const r = this.root(repo.id);
      if (r.shared)
        throw new Error(
          'Use the shared authority and its registered client workspace to begin this requirement.',
        );
      if (repo.observedHead !== repo.trustedHead)
        await (await import('./workflow.ts')).reviewExternal(this, { repoId: repo.id });
      const fresh = this.store.getRepo(repo.id);
      if (fresh.observedHead !== fresh.trustedHead)
        throw new Error('external_source_pending: the observed update requires verification.');
      if (snapshotBase && fresh.trustedHead !== snapshotBase)
        throw new GovernanceError('needs_baseline', 'The verified Git baseline differs from the selected stable snapshot. Retry after confirming the intended source.');
      const b = createTaskWorkspace(r.cwd, {
        matrixId: m.id,
        base: fresh.trustedHead,
        workspaceRoot: join(this.home, 'workspaces', repo.id),
      });
      const inserted = this.db
        .prepare('INSERT OR IGNORE INTO bindings VALUES(?,?,?,?,?,?,?)')
        .run(m.id, repo.id, r.cwd, b.path, b.base, b.branch, r.profile);
      if (inserted.changes) this.store.recordSourceBound(m.id,m.revision,repo.id,b.base);
    }
    if (m.sessionId)
      this.db
        .prepare(
          'INSERT INTO sessions(id,active) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active',
        )
        .run(m.sessionId, m.id);
    if (m.stage === 'planned')
      this.store.recordStage({ matrixId: m.id, revision: m.revision, stage: 'developing' });
    const workspaces = this.bindings(m.id);
    const verificationReadiness = [];
    if (m.target !== 'research') for (const bound of workspaces) {
      if (!bound.base) continue;
      const policy = await loadApprovedProfile(this.home, bound.profile);
      const input = policy.checks.find(check => check.pnpmInput)?.pnpmInput;
      try {
        if (input) {
          const lock = git(bound.path, ['show', bound.base + ':pnpm-lock.yaml']) + '\n';
          const prepared = await preparePnpm(input, lock, policy.checks.some(c => c.pnpmInput === input && c.containerImage));
          verificationReadiness.push({repoId:bound.repoId, stage:'dependencies', available:prepared.indexes.length,
            unavailable:prepared.missing.length, sample:prepared.missing.slice(0,5)});
        } else if (policy.checks.some(c=>c.id === 'package-manager-unresolved')) {
          throw Error('The declared package manager needs a matching reviewed verification profile.');
        } else if (policy.id === 'auto-npm-v1' &&
                   gitResult(bound.path,['cat-file','-e',bound.base+':pnpm-lock.yaml']).status === 0) {
          throw Error('Review and refresh the legacy npm binding for this pnpm repository before submission.');
        }
      } catch (err) {
        verificationReadiness.push({repoId:bound.repoId, stage:'dependencies', reason:err instanceof Error ? err.message : String(err)});
      }
    }
    return { matrix:this.store.getMatrix(m.id), workspaces, inputScopes:this.repositoryInputs(m.repoIds),
      ...(verificationReadiness.length ? {verificationReadiness} : {}) };
  }
  repositoryInputs(repoIds: string[]) {
    return repoIds.flatMap(repoId => this.store.inputScopes(repoId).map(scope => ({
      ...scope, repoId, result: this.store.resultEvidence(scope),
    })));
  }
  select(sessionId: string, matrixId: string) {
    const m = this.store.getMatrix(matrixId);
    if (m.sessionId !== sessionId) throw new Error('Requirement does not belong to this conversation.');
    if (!isClosedStage(m.stage))
      this.db
        .prepare(
          'INSERT INTO sessions(id,active) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active',
        )
        .run(sessionId, matrixId);
    return { matrix: m, workspaces: this.bindings(matrixId), inputScopes: this.repositoryInputs(m.repoIds) };
  }
  unfinishedWork(sessionId: string, prompt?: number) {
    return this.store.activeMatricesForSession(sessionId, prompt).map(m => ({
      matrixId: m.id, title: m.title, goal: m.goal, revision: m.revision, stage: m.stage, target: m.target,
      state: m.activity?.state, reason: m.reason, accepted: m.acceptedSources,
    }));
  }
  waitForIntakeAnswer(sessionId: string, prompt: number) {
    this.db.prepare(`INSERT INTO intake_waits VALUES(?,?) ON CONFLICT(session)
      DO UPDATE SET prompt=MAX(prompt,excluded.prompt)`).run(sessionId, prompt);
  }
  planIntakeOutcomes(sessionId: string, prompt: number, outcomes: string[]) {
    const add = this.db.prepare(`INSERT INTO intake_outcomes(session,prompt,outcome,planned) VALUES(?,?,?,1)
      ON CONFLICT(session,prompt,outcome) DO UPDATE SET planned=1`);
    for (const outcome of new Set(outcomes)) add.run(sessionId, prompt, outcome);
    if (this.pendingIntakeOutcomes(sessionId, prompt).length)
      this.db.prepare('UPDATE intake_turns SET reviewed=NULL WHERE session=? AND prompt=?').run(sessionId, prompt);
  }
  recordIntakeAction(sessionId: string, prompt: number, outcome: string, action: 'matrix' | 'clarification') {
    this.db.prepare(`INSERT OR IGNORE INTO intake_turns(session,prompt) VALUES(?,?)`).run(sessionId, prompt);
    this.db.prepare(`INSERT INTO intake_outcomes(session,prompt,outcome,action) VALUES(?,?,?,?)
      ON CONFLICT(session,prompt,outcome) DO UPDATE SET action=excluded.action`).run(sessionId, prompt, outcome, action);
  }
  pendingIntakeOutcomes(sessionId: string, prompt: number) {
    return this.db.prepare(`SELECT outcome FROM intake_outcomes
      WHERE session=? AND prompt=? AND planned=1 AND action IS NULL ORDER BY outcome`)
      .all(sessionId,prompt).map(row => String(row.outcome));
  }
  reviewIntakeTurn(sessionId: string, prompt: number) {
    const pending = this.pendingIntakeOutcomes(sessionId, prompt);
    if (pending.length) throw new Error('Independent outcomes still need a Matrix or clarification: ' + pending.join(', '));
    this.db.prepare(`INSERT INTO intake_turns(session,prompt,reviewed) VALUES(?,?,?)
      ON CONFLICT(session,prompt) DO UPDATE SET reviewed=COALESCE(reviewed,excluded.reviewed)`)
      .run(sessionId, prompt, new Date().toISOString());
  }
  endIntakeTurn(sessionId: string, prompt: number) {
    this.db.prepare('UPDATE intake_turns SET ended=? WHERE session=? AND prompt=? AND ended IS NULL')
      .run(new Date().toISOString(), sessionId, prompt);
  }
  continuation(sessionId: string, prompt: number) {
    const expected = this.pendingIntakeOutcomes(sessionId, prompt);
    const waiting = this.db.prepare('SELECT 1 FROM intake_waits WHERE session=? AND prompt=?').get(sessionId, prompt);
    if (waiting && !expected.length) return null;
    const pending = (waiting ? [] : this.unfinishedWork(sessionId, prompt))
      .filter(m => m.state !== 'awaiting_user' && m.state !== 'paused');
    const next = [];
    for (const m of pending) {
      const signature = [sessionId, prompt, m.matrixId, m.revision, m.stage, m.accepted,
        this.bindings(m.matrixId).map(b => readRef(b.root, 'refs/heads/' + b.branch))];
      const key = 'continue-turn:' + createHash('sha256').update(JSON.stringify(signature)).digest('hex');
      if (this.db.prepare('INSERT OR IGNORE INTO journal VALUES(?,?)').run(key, '{}').changes)
        next.push(m);
    }
    const signature = JSON.stringify([sessionId, prompt, expected]);
    const key = 'intake-reminder:' + createHash('sha256').update(signature).digest('hex');
    const reminder = expected.length &&
      this.db.prepare('INSERT OR IGNORE INTO journal VALUES(?,?)').run(key,'{}').changes;
    if (reminder) this.db.prepare('UPDATE intake_turns SET reminded=? WHERE session=? AND prompt=?')
      .run(new Date().toISOString(),sessionId,prompt);
    const review = reminder ? 'Review the current user message against this conversation’s Matrices before ending. ' +
      'Unresolved independent outcomes: ' + JSON.stringify(expected) + '. ' +
      'Register each missing independent outcome, resume an existing Matrix when applicable, or use pararepo_clarify for a needed decision. ' +
      'When every outcome is accounted for, complete intake review before returning control. ' +
      'Do not create a Matrix for ordinary discussion.' : '';
    const unfinished = next.length ? 'Continue the unfinished Matrix work in this original conversation. Read pararepo_context for each listed ID. ' +
      'Resolve recoverable failures, then submit, receive and finish the original Matrix. Use the research finish operation for a research result. ' +
      'If a user decision or external prerequisite is needed, report it specifically. ' + JSON.stringify(next) : '';
    return [review, unfinished].filter(Boolean).join('\n') || null;
  }
  lookup(sessionId: string) {
    const r = this.db.prepare('SELECT active FROM sessions WHERE id=?').get(sessionId);
    if (!r?.active) return [];
    const m = this.store.getMatrix(String(r.active));
    if (isClosedStage(m.stage) || m.stage === 'accepted') return [];
    return this.bindings(m.id)
      .filter((b) => !m.acceptedSources[b.repoId])
      .map((b) => ({ matrixId: b.matrixId, repoId: b.repoId, repositoryPath: b.root, worktreePath: b.path }));
  }
  assertBound(matrixId: string, repoId: string) {
    const m = this.store.getMatrix(matrixId);
    if ((isClosedStage(m.stage) || m.stage === 'accepted') || m.acceptedSources[repoId])
      throw new Error('This work has already been closed or accepted.');
    return this.assertWorkspaceIdentity(matrixId, repoId);
  }
  assertWorkspaceIdentity(matrixId: string, repoId: string) {
    const b = this.binding(matrixId, repoId),
      loc = discoverRepository(b.path);
    if (
      !loc ||
      realpathSync(b.path) !== loc.root ||
      loc.branchRef !== 'refs/heads/' + b.branch.replace(/^refs\/heads\//, '')
    )
      throw new Error('Registered worktree has moved or changed branch.');
    if (loc.commonDir !== discoverRepository(b.root)?.commonDir)
      throw new Error('Task worktree identity mismatch.');
    return b;
  }
}
