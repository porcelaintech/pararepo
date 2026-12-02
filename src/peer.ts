import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertFixedWorktree, detachedBaseline, discoverRepository, git, gitResult, GovernanceError, isTaskBranch, readRef, validateTargetRef, type RepositoryLocation } from './git.ts';
import type { LocalRuntime } from './local.ts';
import type { MatrixDisplay } from './store.ts';
import { selectRepositorySource } from './project-workspace.ts';
import { runTaskCommand } from './executor.ts';
import { materializeSharedResult } from './remote-ops.ts';
import {
  discoverSharedBinding,
  fetchCandidate,
  joinShared,
  registerShared,
  reviewExternal,
  uploadCandidate,
  type SharedBinding,
} from './shared.ts';
import {
  createHttpClient, isRecord,
  validateInput,
  RpcError,
  type RpcOperation,
  type Args,
  type JsonSchema,
  type RpcHandler,
} from './transport.ts';

const key = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const reject = (code: string, reason: string): never => {
  throw new RpcError(code, reason, 409);
};
import { repositoryLineage, type LineagePage } from './repository-lineage.ts';

const idSchema = { type: 'string', minLength: 1, maxLength: 220 };
function op(
  name: string,
  access: 'read' | 'write',
  properties: Record<string, JsonSchema>,
  required: string[],
): RpcOperation {
  return {
    name,
    access,
    description: name.replaceAll('_', ' '),
    exposure: 'remote',
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}
type PeerConfig = { url: string; token: string; authorityId: string; remote: string };
type SourceGrant = { kind: 'directory' | 'https'; value: string };
type Target = { fingerprint: string; provider?: string; name?: string; namespace?: string };
const pairFile = (home: string) => join(home, 'peer-connection.json');
function savePrivate(path: string, data: unknown) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}
function loadConfig(home: string): PeerConfig | null {
  if (!existsSync(pairFile(home))) return null;
  const info = lstatSync(pairFile(home));
  if (!info.isFile() || (info.mode & 0o077) !== 0)
    reject('pairing_permissions', 'The pairing file needs owner-only permissions.');
  return JSON.parse(readFileSync(pairFile(home), 'utf8'));
}
function alias(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(name))
    reject('invalid_remote', 'Choose a locally configured Git remote name.');
  return name;
}
function repoTarget(cwd: string, remote: string): Target | null {
  const res = gitResult(cwd, ['remote', 'get-url', '--all', alias(remote)]);
  if (res.status !== 0) return null;
  const urls = res.stdout.replace(/\r?\n$/, '').split('\n');
  if (urls.length !== 1) reject('ambiguous_remote', 'Multiple Git destinations need a project choice.');
  const raw = urls[0];
  if (!raw || /[\x00-\x1f\x7f]/u.test(raw) || raw.startsWith('-'))
    reject('invalid_remote', 'Choose a valid, configured Git destination.');
  let host = '',
    path = '';
  if (/^https?:\/\/|^ssh:\/\//i.test(raw)) {
    const u = URL.parse(raw);
    if (!u) return reject('invalid_remote', 'Choose a valid Git remote URL.');
    if (u.search || u.hash) reject('invalid_remote', 'Choose a Git remote without a query or fragment.');
    host = u.host.toLowerCase();
    path = u.pathname;
  } else {
    const scp = /^(?:[^@/:]+@)?([a-z0-9.-]+):([a-zA-Z0-9_./-]+)$/i.exec(raw);
    if (scp) {
      host = scp[1].toLowerCase();
      path = scp[2];
    }
  }
  if (host) {
    const parts = path
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/, '')
      .split('/');
    if (parts.length < 2 || parts.some((x) => !/^[-a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(x) || x === '..'))
      reject('invalid_remote', 'The Git target has no unambiguous repository identity.');
    return {
      fingerprint: key(host, ...parts),
      provider: host,
      namespace: parts.slice(0, -1).join('/'),
      name: parts.at(-1),
    };
  }
  if (raw.includes('::') || (/^[a-z]+:/i.test(raw) && !raw.startsWith('file:')))
    reject('invalid_remote', 'This Git transport cannot be paired automatically.');
  let file: string;
  try {
    file = raw.startsWith('file:') ? decodeURIComponent(new URL(raw).pathname) : resolve(cwd, raw);
  } catch {
    return reject('invalid_remote', 'Choose a valid local Git destination.');
  }
  if (!existsSync(file)) reject('unreachable_remote', 'The local Git exchange is currently unavailable.');
  return { fingerprint: key('file', realpathSync(file)) };
}
function targetOf(loc: RepositoryLocation, remote: string, explicit?: string): string {
  const prefix = 'refs/remotes/' + remote + '/';
  const remoteHead = gitResult(loc.root, ['symbolic-ref', '-q', prefix + 'HEAD']);
  const remoteRef = remoteHead.stdout.trim();
  const defaultBranch = remoteHead.status === 0 && remoteRef.startsWith(prefix)
    ? 'refs/heads/' + remoteRef.slice(prefix.length) : null;
  const target = explicit ?? defaultBranch ?? loc.branchRef ?? detachedBaseline(loc);
  if (!target || isTaskBranch(target)) return reject('needs_baseline', 'Identify which existing product branch is the intended baseline.');
  validateTargetRef(loc.root, target);
  return target;
}

/** Owner action, once per receiving machine/namespace. Clients cannot select arbitrary host paths or clone URLs. */
export function allowPeerSources(rt: LocalRuntime, source: string) {
  let grant: SourceGrant;
  if (source.startsWith('https://')) {
    const u = new URL(source);
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      parts.some((x) => !/^[-a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(x) || x === '..')
    )
      reject('invalid_source_scope', 'Use an explicit HTTPS Git namespace without credentials.');
    grant = { kind: 'https', value: 'https://' + u.host.toLowerCase() + '/' + parts.join('/') };
  } else {
    const root = realpathSync(source);
    if (!lstatSync(root).isDirectory())
      reject('invalid_source_scope', 'Choose a local directory of authorised repository checkouts.');
    grant = { kind: 'directory', value: root };
  }
  const existing = rt.readJournal<SourceGrant[]>('peer:source-scopes') ?? [];
  if (!existing.some((g) => g.kind === grant.kind && g.value === grant.value))
    rt.writeJournal('peer:source-scopes', [...existing, grant]);
  return { kind: grant.kind, source: grant.value };
}

export function makePeerResolver(rt: LocalRuntime) {
  let authorityId = rt.readJournal<string>('peer:receiver-id');
  if (!authorityId) {
    rt.db
      .prepare('INSERT OR IGNORE INTO journal(id,data) VALUES(?,?)')
      .run('peer:receiver-id', JSON.stringify(randomUUID()));
    authorityId = rt.readJournal<string>('peer:receiver-id')!;
  }
  const operations = [
    op('pararepo_peer_identity', 'read', {}, []),
    op('pararepo_peer_overview', 'read', {}, []),
    op('pararepo_peer_repository_lineage', 'read', {
      repoId: idSchema, before: {type:'integer',minimum:1}, limit: {type:'integer',minimum:1,maximum:50},
    }, ['repoId','limit']),
    op(
      'pararepo_peer_resolve',
      'write',
      {
        authorityId: idSchema,
        remote: idSchema,
        targetRef: idSchema,
        fingerprint: idSchema,
        provider: idSchema,
        namespace: idSchema,
        name: idSchema,
      },
      ['authorityId', 'remote', 'targetRef', 'fingerprint'],
    ),
  ];
  const handler: RpcHandler = async (name, a, ctx) => {
    const method = operations.find((x) => x.name === name);
    if (!method) reject('unknown_operation', 'Unknown pairing operation.');
    validateInput(method!.inputSchema, a);
    if (name === 'pararepo_peer_identity') return { authorityId };
    if (name === 'pararepo_peer_repository_lineage') return repositoryLineage(rt, a as LineagePage);
    if (name === 'pararepo_peer_overview') {
      const view = rt.verificationOverview();
      return {
        ...view,
        matrices: view.matrices.map((m) => ({
          ...m,
          sessionId: null,
          delivery: m.delivery ? { summary: m.delivery.summary, sources: m.delivery.sources } : null,
        })),
      };
    }
    if (ctx.access !== 'write' || a.authorityId !== authorityId)
      reject('scope_denied', 'The authenticated receiver identity differs from the paired identity.');
    const remote = alias(a.remote as string),
      target = a.targetRef as string,
      fingerprint = a.fingerprint as string;
    if (!/^[a-f0-9]{64}$/.test(fingerprint))
      reject('invalid_target', 'Expected a portable source fingerprint.');
    if (isTaskBranch(target))
      reject('needs_baseline', 'Choose an existing product branch. A private task branch cannot become its baseline.');
    const matches = new Map<string, { cwd: string; id?: string }>();
    const consider = (cwd: string, id?: string) => {
      try {
        const loc = discoverRepository(cwd, { existingOnly: true });
        if (!loc || loc.root !== realpathSync(cwd)) return;
        const targetId = repoTarget(loc.root, remote);
        if (!targetId || targetId.fingerprint !== fingerprint) return;
        if (!readRef(loc.root, target) && !(loc.head === null && loc.branchRef === target)) return;
        const previous = matches.get(loc.commonDir);
        if (!previous || (!previous.id && id)) matches.set(loc.commonDir, { cwd: loc.root, id });
      } catch (error) {
        // An unrelated broken checkout in an allowed directory must not block a valid match.
        if (error instanceof GovernanceError && ['repository_path', 'git_failed', 'invalid_reference'].includes(error.code)) return;
        if (error instanceof RpcError && ['invalid_remote', 'ambiguous_remote', 'unreachable_remote'].includes(error.code)) return;
        if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) return;
        throw error;
      }
    };
    validateTargetRef(rt.home, target);
    for (const row of rt.db.prepare('SELECT id,cwd,target FROM roots').all()) {
      if (row.target === target) consider(String(row.cwd), String(row.id));
    }
    const scopes = rt.readJournal<SourceGrant[]>('peer:source-scopes') ?? [];
    if (!matches.size) {
      for (const grant of scopes.filter((g) => g.kind === 'directory')) {
        if (!existsSync(grant.value)) continue;
        consider(grant.value);
        let entries;
        try { entries = readdirSync(grant.value, { withFileTypes: true }); }
        catch (error) {
          if (error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) continue;
          throw error;
        }
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) consider(join(grant.value, entry.name));
        }
      }
    }
    if (
      !matches.size &&
      typeof a.provider === 'string' &&
      typeof a.namespace === 'string' &&
      typeof a.name === 'string'
    ) {
      const segments = [...a.namespace.split('/'), a.name];
      const sourceScope = 'https://' + a.provider + '/' + a.namespace;
      if (
        segments.every((x) => /^[-a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(x) && x !== '..') &&
        scopes.some((g) => g.kind === 'https' && g.value === sourceScope) &&
        key(a.provider, ...segments) === fingerprint
      ) {
        const cwd = join(rt.home, 'shared-receivers', key(fingerprint, target));
        mkdirSync(join(rt.home, 'shared-receivers'), { recursive: true, mode: 0o700 });
        if (!existsSync(cwd)) {
          const url = sourceScope + '/' + a.name + '.git';
          const result = gitResult(rt.home, [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'protocol.allow=never',
            '-c',
            'protocol.https.allow=always',
            'clone',
            '--bare',
            '--no-tags',
            '--origin',
            remote,
            '--',
            url,
            cwd,
          ]);
          if (result.status !== 0)
            reject(
              'source_unavailable',
              'The receiving machine could not access this repository under its authorised namespace.',
            );
        }
        consider(cwd);
      }
    }
    if (matches.size !== 1)
      reject(
        matches.size ? 'needs_baseline' : 'source_not_authorised',
        matches.size
          ? 'More than one receiving checkout could represent this product. Confirm its authoritative source.'
          : 'The receiver has not authorised this repository or its containing source scope.',
      );
    const match = [...matches.values()][0];
    const registered = match.id ? rt.store.getRepo(match.id) : await rt.attach(match.cwd, target, true);
    const binding: SharedBinding = {
      repoId: registered.id,
      authorityId: authorityId!,
      remote,
      targetRef: target,
    };
    registerShared(match.cwd, binding);
    rt.setShared(registered.id, binding);
    return { repoId: registered.id, authorityId, remote, targetRef: target };
  };
  return { operations, handler, authorityId };
}

export async function pairPeer(
  home: string,
  config: { url: string; token: string; authorityId?: string; remote?: string },
) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const call = createHttpClient({ url: config.url, token: config.token });
  const identity = (await call('pararepo_peer_identity', {})) as { authorityId: string };
  if (!identity?.authorityId || (config.authorityId && config.authorityId !== identity.authorityId))
    reject('identity_mismatch', 'This receiving machine has a different identity.');
  const prior = loadConfig(home);
  if (prior && prior.authorityId !== identity.authorityId)
    reject(
      'different_authority',
      'This installation is already paired to a different authority; preserve its active tasks.',
    );
  const connection: PeerConfig = {
    url: config.url,
    token: config.token,
    authorityId: identity.authorityId,
    remote: alias(config.remote ?? 'origin'),
  };
  savePrivate(pairFile(home), connection);
  return { url: connection.url, authorityId: connection.authorityId, remote: connection.remote };
}

type Scope = {
  matrixId: string;
  repoId: string;
  root: string;
  path: string;
  branch: string;
  base: string | null;
  binding: SharedBinding;
};
function scopedRepository(scope: Scope): RepositoryLocation {
  const location = discoverRepository(scope.path);
  if (!location || location.root !== scope.path || location.branchRef !== scope.branch ||
      location.commonDir !== discoverRepository(scope.root)?.commonDir)
    return reject('worktree_changed', 'The private worktree no longer matches its registered identity.');
  return location;
}
type Cache = {
  id: string;
  session: string;
  revision: number;
  title: string;
  display?: MatrixDisplay;
  stage: string;
  summary?: string;
  receiptId?: string;
  outputs?: { path: string; label: string }[];
};
const ident = [
  '-c',
  'user.name=Pararepo',
  '-c',
  'user.email=pararepo@localhost',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.hooksPath=/dev/null',
];
export class PeerClient {
  readonly db: DatabaseSync;
  readonly home: string;
  private overviewRequest?: { key: string; result: Promise<unknown> };
  constructor(home: string) {
    this.home = realpathSync(home);
    this.db = new DatabaseSync(join(home, 'peer-cache.sqlite'));
    this.db.exec(
      'PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS m(id TEXT PRIMARY KEY, session TEXT, body TEXT);CREATE TABLE IF NOT EXISTS w(matrixId TEXT,repoId TEXT,body TEXT,PRIMARY KEY(matrixId,repoId));CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT);',
    );
  }
  close() {
    this.db.close();
  }
  private matrix(id: string) {
    const r = this.db.prepare('SELECT body FROM m WHERE id=?').get(id);
    return r ? (JSON.parse(String(r.body)) as Cache) : null;
  }
  private save(m: Cache) {
    this.db
      .prepare('INSERT INTO m VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(m.id, m.session, JSON.stringify(m));
  }
  private all(id: string): Scope[] {
    return this.db
      .prepare('SELECT body FROM w WHERE matrixId=? ORDER BY repoId')
      .all(id)
      .map((x) => JSON.parse(String(x.body)));
  }
  private active(session: string) {
    const r = this.db.prepare('SELECT v FROM kv WHERE k=?').get('active:' + session);
    return r ? this.matrix(String(r.v)) : null;
  }
  lookup(session: string) {
    const m = this.active(session);
    return m && !['retired', 'delivered', 'cancelled'].includes(m.stage)
      ? this.all(m.id).map((b) => ({
          matrixId: m.id,
          repoId: b.repoId,
          repositoryPath: b.root,
          worktreePath: b.path,
        }))
      : [];
  }
  delivery(session: string) {
    const m = this.active(session);
    return m?.summary && m.receiptId
      ? {
          text: m.summary + '\n' + (m.outputs ?? []).map((x) => x.label + ' ' + x.path).join('\n'),
          receiptId: m.receiptId,
        }
      : null;
  }
  isPaired() {
    return Boolean(loadConfig(this.home));
  }
  async remoteOverview() {
    const config = loadConfig(this.home);
    if (!config) return null;
    const requestKey = key(config);
    if (this.overviewRequest?.key === requestKey) return this.overviewRequest.result;
    const result = this.readRemoteOverview(config).finally(() => {
      if (this.overviewRequest?.result === result) this.overviewRequest = undefined;
    });
    this.overviewRequest = { key: requestKey, result };
    return result;
  }
  async remoteLineage(page: LineagePage) {
    const config = loadConfig(this.home);
    if (!config) return null;
    const cacheKey = 'lineage:' + JSON.stringify([config.authorityId,page.repoId,page.before ?? null,page.limit]);
    try {
      const result = await createHttpClient({...config, timeoutMs:3000})('pararepo_peer_repository_lineage', {
        repoId:page.repoId, limit:page.limit, ...(page.before !== undefined && {before:page.before}),
      });
      if (!isRecord(result) || result.repoId !== page.repoId || !Array.isArray(result.batches) || !Array.isArray(result.active)) return null;
      if (page.before === undefined)
        this.db.prepare('INSERT OR REPLACE INTO kv VALUES(?,?)').run(cacheKey, JSON.stringify(result));
      return result;
    } catch {
      const cached = this.db.prepare('SELECT v FROM kv WHERE k=?').get(cacheKey);
      return cached ? {...JSON.parse(String(cached.v)), offline:true} : null;
    }
  }
  private async readRemoteOverview(config: PeerConfig) {
    const cacheKey = 'overview:' + config.authorityId;
    try {
      // The dashboard has an eight-second request budget. A slow authority
      // should leave time to return the last confirmed state and mark it offline.
      const overview = await createHttpClient({ ...config, timeoutMs: 3000 })('pararepo_peer_overview', {});
      if (!isRecord(overview) || !['repos', 'matrices', 'queue', 'artifacts'].every(field => Array.isArray(overview[field])))
        throw new Error('Invalid shared overview response.');
      this.db.prepare('INSERT OR REPLACE INTO kv VALUES(?,?)').run(cacheKey, JSON.stringify(overview));
      return overview;
    } catch {
      const old = this.db.prepare('SELECT v FROM kv WHERE k=?').get(cacheKey);
      return old ? { ...JSON.parse(String(old.v)), offline: true } : null;
    }
  }
  private async begin(
    a: Args,
    session: string,
    config: PeerConfig,
    call: ReturnType<typeof createHttpClient>,
  ) {
    const paths = a.repoPaths as string[];
    const selected = paths.map(path => {
      if (!isAbsolute(path) || /[\0\r\n]/u.test(path))
        reject('repository_path', 'Use an existing absolute path to the intended repository.');
      const { repo: loc, workspace, snapshotBase } = selectRepositorySource(path, a.targetRef as string | undefined);
      const target = loc && repoTarget(loc.root, config.remote);
      return loc && target ? {loc, target, workspace, snapshotBase} : null;
    });
    const shared = selected.filter(entry => entry !== null);
    if (!shared.length) return { handled: false };
    if (shared.length !== paths.length)
      reject(
        'mixed_authorities',
        'A requirement spans local-only and shared sources. Bind both sources to the same receiving authority first.',
      );
    if (a.target && a.target !== 'repo_accepted')
      reject('shared_endpoint', 'This shared source path supports requirements ending in accepted code.');
    const targets: { root: string; binding: SharedBinding; snapshotBase?: string }[] = [];
    const choices = new Map<string, { loc: RepositoryLocation; target: Target; targetRef: string; snapshotBase?: string }>();
    for (const {loc, target, workspace, snapshotBase} of shared) {
      const targetRef = targetOf(loc, config.remote, (a.targetRef as string | undefined) ?? workspace?.targetRef);
      const previous = choices.get(loc.commonDir);
      if (previous && previous.targetRef !== targetRef)
        reject('needs_baseline', 'The selected worktrees point to different branches of the same repository.');
      if (previous?.snapshotBase && snapshotBase && previous.snapshotBase !== snapshotBase)
        reject('needs_baseline', 'The stable entry changed while resolving the selected paths. Retry with one confirmed snapshot.');
      if (!previous) choices.set(loc.commonDir, {loc, target, targetRef, snapshotBase});
      else if (snapshotBase) choices.set(loc.commonDir, {...previous, snapshotBase});
    }
    for (const {loc, target, targetRef, snapshotBase} of choices.values()) {
      let binding = discoverSharedBinding(loc.root, {
        remote: config.remote,
        targetRef,
        authorityId: config.authorityId,
      });
      if (!binding)
        binding = (await call('pararepo_peer_resolve', {
          ...target,
          remote: config.remote,
          targetRef,
          authorityId: config.authorityId,
        })) as SharedBinding;
      if (targets.some(entry => entry.binding.repoId === binding.repoId))
        reject('duplicate_checkout', 'Several independent checkouts point to the same authority. Select the checkout that should host this task.');
      targets.push({ root: loc.root, binding, snapshotBase });
    }
    for (const {root, binding, snapshotBase} of targets) {
      const observed = joinShared(root, binding);
      if (snapshotBase && observed.head !== snapshotBase)
        reject('needs_baseline', 'The shared branch differs from the selected stable snapshot. Sync the stable source with the receiving authority before retrying.');
    }
    const id = a.id as string,
      existing = this.matrix(id);
    if (existing && existing.session !== session)
      reject('session_mismatch', 'This requirement belongs to another native session.');
    const r = (await call('pararepo_shared_begin', {
      id,
      title: a.title,
      ...(a.display !== undefined && { display: a.display }),
      goal: a.goal,
      contract: a.contract,
      sessionId: session,
      repoIds: targets.map((x) => x.binding.repoId),
      ...(a.dependencies && {dependencies:a.dependencies}),
      ...(a.outputScopes && {outputScopes:a.outputScopes}),
    })) as {
      matrix: Pick<Cache, 'revision' | 'title' | 'display' | 'stage'>;
      repositories: { repoId: string; base: string | null }[];
    };
    for (const {binding, snapshotBase} of targets) {
      if (snapshotBase && r.repositories.find(repo => repo.repoId === binding.repoId)?.base !== snapshotBase)
        reject('needs_baseline', 'The receiving authority fixed a different baseline. Confirm the stable source before creating a task worktree.');
    }
    const m = {
      ...existing,
      id,
      session,
      revision: r.matrix.revision,
      title: r.matrix.title,
      ...(r.matrix.display && { display: r.matrix.display }),
      stage: r.matrix.stage,
    };
    this.save(m);
    this.db.prepare('INSERT OR REPLACE INTO kv VALUES(?,?)').run('active:' + session, id);
    for (const { root, binding } of targets) {
      const old = this.all(id).find((x) => x.repoId === binding.repoId);
      if (old && existsSync(old.path)) {
        const live = discoverRepository(old.path);
        if (
          live?.root !== old.path ||
          live.branchRef !== old.branch ||
          live.commonDir !== discoverRepository(root)?.commonDir
        )
          reject('worktree_changed', 'The registered local worktree needs reconciliation.');
        continue;
      }
      const info = r.repositories.find((x) => x.repoId === binding.repoId);
      if (!info) reject('missing_scope', 'The authority did not attest every source.');
      const base = info!.base,
        branch = 'pararepo-peer/' + key(binding.authorityId, binding.repoId, id);
      const parent = join(this.home, 'peer-workspaces', key(binding.authorityId, binding.repoId));
      const path = join(parent, key(id));
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const b: Scope = {
        matrixId: id,
        repoId: binding.repoId,
        root,
        path,
        branch: 'refs/heads/' + branch,
        base,
        binding,
      };
      this.db.prepare('INSERT OR IGNORE INTO w VALUES(?,?,?)').run(id, binding.repoId, JSON.stringify(b));
      if (base) {
        if (gitResult(root, ['cat-file', '-e', base + '^{commit}']).status !== 0)
          fetchCandidate(root, binding, { commit: base });
        git(root, [...ident, 'worktree', 'add', '-b', branch, '--', path, base]);
      } else git(root, [...ident, 'worktree', 'add', '--orphan', '-b', branch, '--', path]);
    }
    return { handled: true, value: { matrix: m, workspaces: this.all(id) } };
  }
  async route(name: string, a: Args, session: string): Promise<{ handled: boolean; value?: unknown }> {
    const config = loadConfig(this.home);
    if (!config) return { handled: false };
    const call = createHttpClient({ ...config, timeoutMs: 600000 });
    if (name === 'pararepo_begin') return await this.begin(a, session, config, call);
    const m = a.matrixId ? this.matrix(a.matrixId as string) : this.active(session);
    if (!m) return { handled: false };
    if (m.session !== session)
      reject('session_mismatch', 'This request is bound to a different native session.');
    const all = this.all(m.id),
      b = all.find((x) => x.repoId === a.repoId);
    if (name === 'pararepo_context') return { handled: true, value: { matrix: m, workspaces: all } };
    if (name === 'pararepo_revise') {
      const {matrixId, revision, reason, title, goal, contract, dependencies, outputScopes, display} = a;
      const revised = await call('pararepo_shared_revise', {
        matrixId, revision, reason, title, goal, contract, dependencies, outputScopes, display, sessionId: session,
      }) as Pick<Cache, 'revision' | 'title' | 'display' | 'stage'>;
      this.save({...m, revision: revised.revision, title: revised.title, display: revised.display, stage: revised.stage});
      return {handled: true, value: revised};
    }
    if (name === 'pararepo_finish') {
      // Only the sending machine can see unsubmitted edits. The receiver compares these
      // heads with accepted candidates, which can differ from the integrated repo heads.
      const candidates = m.receiptId ? undefined : Object.fromEntries(all.map(scope => {
        const head = scopedRepository(scope).head ?? reject('source_missing', 'The private worktree has no committed source.');
        assertFixedWorktree(scope.path, head);
        return [scope.repoId, head];
      }));
      const returned = (await call('pararepo_shared_finish', {
        matrixId: m.id, revision: m.revision, ...(candidates && {candidates}),
      })) as {
        summary: string;
        proofs: string[];
        outputs: { repoId: string; requestId: string; checkId: string }[];
      };
      if (!returned.outputs?.length)
        reject('missing_outputs', 'The authority did not return a usable delivery.');
      const outputs = [];
      for (let start = 0; start < returned.outputs.length; start += 2) {
        const files = await Promise.allSettled(returned.outputs.slice(start, start + 2).map(item =>
          materializeSharedResult({ call, ...item, directory: join(this.home, 'peer-results') })));
        for (const file of files) {
          if (file.status === 'rejected') throw file.reason;
          outputs.push(file.value);
        }
      }
      if (candidates) {
        for (const scope of all) {
          scopedRepository(scope);
          assertFixedWorktree(scope.path, candidates[scope.repoId]);
        }
      }
      const done = {
        ...m,
        stage: m.stage === 'retired' ? 'retired' : 'delivered',
        summary: returned.summary,
        receiptId: key(returned.proofs),
        outputs,
      };
      this.save(done);
      return { handled: true, value: { matrix: done, reply: this.delivery(session)?.text, outputs } };
    }
    if (name === 'pararepo_retire') {
      if (m.stage !== 'delivered')
        reject('still_active', 'The requirement has not delivered its fixed result.');
      for (const w of all) {
        if (!existsSync(w.path)) continue;
        const loc = discoverRepository(w.path);
        if (
          !loc?.head ||
          loc.root !== w.path ||
          loc.branchRef !== w.branch ||
          git(w.path, ['status', '--porcelain=v1', '--ignored=matching'])
        )
          reject('worktree_in_use', 'The worktree has changes or is no longer registered.');
        if (!loc?.head) throw new Error('Cannot retire a worktree with unknown source.');
        fetchCandidate(w.root, w.binding, { commit: loc.head });
        git(w.root, [...ident, 'worktree', 'remove', '--', w.path]);
        git(w.root, ['update-ref', '-d', w.branch, loc.head]);
      }
      this.save({ ...m, stage: 'retired' });
      return { handled: true, value: { retired: true } };
    }
    if (!b) return { handled: false };
    if (
      ['delivered', 'retired', 'cancelled'].includes(m.stage) &&
      ['pararepo_exec', 'pararepo_submit'].includes(name)
    )
      throw new Error('This requirement is closed.');
    if (name === 'pararepo_receive')
      return {
        handled: true,
        value: await call('pararepo_shared_receive', { repoId: b.repoId, key: a.key }),
      };
    if (name === 'pararepo_external')
      return { handled: true, value: await call('pararepo_shared_observe', { repoId: b.repoId }) };
    if (['delivered', 'retired'].includes(m.stage))
      reject('already_delivered', 'This requirement already has a sealed result.');
    scopedRepository(b);
    if (name === 'pararepo_exec')
      return { handled: true, value: await runTaskCommand({ workspace: b.path, argv: a.argv as string[] }) };
    if (name === 'pararepo_submit') {
      const files = a.paths as string[] | undefined;
      if (files?.length) {
        for (const p of files) {
          const rel = relative(b.path, resolve(b.path, p));
          if (
            !p ||
            isAbsolute(p) ||
            !rel ||
            rel.startsWith('..' + sep) ||
            rel === '..' ||
            rel.split(sep).includes('.git') ||
            p.includes('\0')
          )
            reject('invalid_file', 'Select a file inside this private worktree.');
        }
        git(b.path, [...ident, '--literal-pathspecs', 'add', '--all', '--', ...files]);
        if (gitResult(b.path, ['diff', '--cached', '--quiet']).status !== 0)
          git(b.path, [
            ...ident,
            '--literal-pathspecs',
            'commit',
            '--only',
            '-m',
            String(a.message ?? m.title),
            '--',
            ...files,
          ]);
      }
      if (git(b.path, ['status', '--porcelain=v1', '--untracked-files=all']))
        reject(
          'uncommitted_source',
          'Commit or explicitly identify all remaining changes in this private worktree.',
        );
      const candidate = readRef(b.path, 'HEAD');
      if (!candidate) reject('source_missing', 'No product source is available yet.');
      // The authority already fixed the original base, including for pre-upgrade receipt replays.
      if (candidate !== b.base) uploadCandidate(b.path, b.binding, { commit: candidate! });
      const result = await call('pararepo_shared_submit', {
        repoId: b.repoId,
        matrixId: m.id,
        revision: m.revision,
        base: b.base,
        candidate,
      });
      return { handled: true, value: result };
    }
    return { handled: false };
  }
}
