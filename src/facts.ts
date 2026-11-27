import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { readFrozenRelease } from './archive.ts';
import { readReceipt, verifyReceipt } from './evidence.ts';
import { git, gitResult, gitEnvironment, readRef, resolveCommit } from './git.ts';
import type { LocalRuntime } from './local.ts';
import { canonical, digestBytes, putImmutable, safeId } from './profile.ts';
import type { Dependency, Matrix, UseObservation } from './store.ts';
import { configureVerificationCapacity, reconcileVerificationCapacity } from './verification-capacity.ts';

export type Qualification = 'fixed_file' | 'accepted_source' | 'delivered_result';
export type PublishInput = {
  matrixId: string;
  revision: number;
  repoId: string;
  outputKey: string;
  qualification: Qualification;
  path?: string;
  outputIndex?: number;
};
interface PinnedResult {
  producerId: string;
  revision: number;
  matrixDigest: string;
  repoId: string;
  source: string;
  outputKey: string;
  qualification: Qualification;
  file?: { name: string; sha256: string };
  verification?: string;
}
function positive(v: unknown, msg: string): asserts v {
  if (!v) throw new Error(msg);
}
function fixedFileName(path: string): string {
  positive(
    typeof path === 'string' &&
      path.length > 0 &&
      !isAbsolute(path) &&
      !path.includes('\\') &&
      !/[\x00-\x1f]/.test(path) &&
      path.split('/').every((x) => x && x !== '.' && x !== '..' && x.toLowerCase() !== '.git'),
    'Expected a tracked file relative to this repository',
  );
  return path;
}
const factsDir = (rt: Pick<LocalRuntime, 'home'>) => join(rt.home, 'facts');
function toDependency(v: PublishInput): Dependency {
  return {
    producerId: v.matrixId,
    revision: v.revision,
    outputKey: v.outputKey,
    qualification: v.qualification,
  };
}
async function sealResultFile(rt: LocalRuntime, filename: string, bytes: Buffer) {
  const sha256 = digestBytes(bytes),
    name =
      sha256 +
      '-' +
      basename(filename)
        .replace(/[^\p{L}\p{N}_.-]/gu, '_')
        .slice(0, 100);
  await putImmutable(join(factsDir(rt), 'files'), name, bytes);
  return { name, sha256 };
}
function committedBlob(cwd: string, commit: string, path: string): Buffer {
  const entry = git(cwd, [
    '--no-replace-objects',
    '--literal-pathspecs',
    'ls-tree',
    '-z',
    commit,
    '--',
    path,
  ]);
  const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(entry);
  positive(match && match[2] === path, 'Only a tracked regular file from the exact commit can qualify');
  const out = spawnSync('git', ['--no-replace-objects', 'cat-file', 'blob', match[1]], {
    cwd,
    env: gitEnvironment(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (out.error) throw out.error;
  positive(out.status === 0, 'Fixed Git object cannot be read');
  return out.stdout;
}
export async function publishResult(rt: LocalRuntime, v: PublishInput) {
  const m = rt.store.getMatrix(v.matrixId);
  positive(
    m.revision === v.revision && m.repoIds.includes(v.repoId) && m.stage !== 'cancelled',
    'Wrong producer revision or repository',
  );
  positive(
    safeId(v.outputKey) && ['fixed_file', 'accepted_source', 'delivered_result'].includes(v.qualification),
    'Unknown output key or qualification',
  );
  const accepted = rt.store.acceptedRequest(m.id, m.revision, v.repoId);
  const root = rt.root(v.repoId);
  const scope: PinnedResult = {
    ...toDependency(v),
    qualification: v.qualification,
    matrixDigest: m.digest,
    repoId: v.repoId,
    source: '',
  };
  if (v.qualification === 'fixed_file') {
    const path = fixedFileName(v.path ?? '');
    const b = accepted ? null : rt.assertBound(m.id, v.repoId);
    const cwd = b?.path ?? root.cwd,
      head = accepted?.receipt.acceptedHead ?? readRef(cwd, 'HEAD');
    positive(head, 'The output does not yet have a committed source');
    if (b)
      positive(
        !git(cwd, ['--literal-pathspecs', 'status', '--porcelain', '-z', '--', path]),
        'The output still has uncommitted edits',
      );
    scope.source = resolveCommit(cwd, head);
    scope.file = await sealResultFile(rt, path, committedBlob(cwd, head, path));
  } else if (v.qualification === 'accepted_source') {
    positive(accepted, 'The source has not been accepted');
    const receipt = await readReceipt(rt.home, accepted.receipt.evidenceId);
    positive(
      receipt.stage === 'integration' &&
        receipt.context.sourceIds[v.repoId] === accepted.receipt.acceptedHead,
      'Acceptance evidence does not identify this source',
    );
    await verifyReceipt(rt.home, receipt.id, receipt);
    scope.source = resolveCommit(root.cwd, accepted.receipt.acceptedHead);
    scope.verification = receipt.id;
  } else {
    positive(m.delivery, 'A sealed user delivery is required');
    const index = v.outputIndex ?? 0;
    positive(
      Number.isSafeInteger(index) && index >= 0 && index < m.delivery.outputs.length,
      'Unknown delivered output',
    );
    const output = m.delivery.outputs[index];
    scope.source = resolveCommit(root.cwd, m.delivery.sources[v.repoId]);
    if (m.target === 'research') {
      const physical = await realpath(output.reference);
      positive(under(join(rt.home, 'research'), physical), 'Report is outside the sealed research store.');
      const bytes = await readFile(physical);
      positive(digestBytes(bytes) === m.delivery.evidenceId, 'Sealed research output has changed.');
      scope.verification = m.delivery.evidenceId;
      scope.file = await sealResultFile(rt, basename(physical), bytes);
    } else {
      positive(m.target === 'repo_accepted', 'Publish release artifacts through the frozen release record.');
      const ids = new Set([m.delivery.evidenceId]);
      if (m.repoIds.length > 1) {
        const dir = join(rt.home, 'closeouts');
        for (const name of await readdir(dir)) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
          const closure = JSON.parse(await readFile(join(dir, name), 'utf8'));
          if (
            closure.matrix === m.id &&
            closure.revision === m.revision &&
            canonical(closure.sources) === canonical(m.delivery.sources) &&
            canonical(closure.outputs) === canonical(m.delivery.outputs) &&
            Array.isArray(closure.proofs) &&
            closure.proofs.includes(m.delivery.evidenceId) &&
            digestBytes(canonical([m.id, m.revision, closure])) + '.json' === name
          ) {
            for (const id of closure.proofs) ids.add(id);
            break;
          }
        }
      }
      for (const id of ids) {
        const receipt = await readReceipt(rt.home, id);
        positive(
          receipt.stage === 'integration' &&
            canonical(receipt.context.sourceIds) === canonical(m.delivery.sources),
          'Incorrect delivered combination',
        );
        await verifyReceipt(rt.home, receipt.id, receipt);
        const artifact = receipt.checks.map((c) => c.output).find((x) => x?.path === output.reference);
        if (!artifact) continue;
        const bytes = await readFile(artifact.path);
        positive(digestBytes(bytes) === artifact.sha256, 'Delivered bytes changed');
        scope.verification = receipt.id;
        scope.file = await sealResultFile(rt, basename(artifact.path), bytes);
        break;
      }
      positive(scope.file, 'No source-matched verified output at this index in the delivery receipts');
    }
  }
  const encoded = canonical(scope),
    evidenceId = digestBytes(encoded);
  await putImmutable(join(factsDir(rt), 'results'), evidenceId + '.json', encoded);
  rt.store.recordResult({ ...toDependency(v), evidenceId });
  return {
    dependency: toDependency(v),
    evidenceId,
    source: scope.source,
    ...(scope.file && { sha256: scope.file.sha256 }),
    ...(scope.file && { reference: join(factsDir(rt), 'files', scope.file.name) }),
  };
}
export async function readDependencies(rt: Pick<LocalRuntime, 'home' | 'store'>, v: { matrixId: string }) {
  const matrix = rt.store.getMatrix(v.matrixId);
  return Promise.all(
    matrix.dependencies.map(async (d) => {
      const match = rt.store.resultEvidence(d);
      if (!match) return { ...d, state: 'waiting' as const };
      if (!match.valid) return { ...d, state: 'revoked' as const };
      try {
        positive(/^[a-f0-9]{64}$/.test(match.evidenceId), 'Unknown proof format');
        const bytes = await readFile(join(factsDir(rt), 'results', match.evidenceId + '.json'));
        positive(digestBytes(bytes) === match.evidenceId, 'Result proof content no longer matches');
        const fact: PinnedResult = JSON.parse(bytes.toString());
        positive(
          Object.entries(d).every(([key, value]) => key === 'sha256' || fact[key as keyof PinnedResult] === value),
          'Result belongs to a different dependency',
        );
        let reference: string | undefined;
        if (fact.file) {
          positive(
            basename(fact.file.name) === fact.file.name && fact.file.name.startsWith(fact.file.sha256 + '-'),
            'Invalid fixed file',
          );
          reference = join(factsDir(rt), 'files', fact.file.name);
          positive(
            digestBytes(await readFile(reference)) === fact.file.sha256,
            'Fixed file content no longer matches',
          );
        }
        if (d.sha256 && d.sha256 !== fact.file?.sha256)
          return { ...d, state: 'stale' as const, availableSha256: fact.file?.sha256, evidenceId: match.evidenceId };
        return {
          ...d,
          state: 'ready' as const,
          sha256: fact.file?.sha256,
          source: fact.source,
          evidenceId: match.evidenceId,
          ...(reference && { reference }),
        };
      } catch {
        return { ...d, state: 'unverified' as const, evidenceId: match.evidenceId };
      }
    }),
  );
}
export function revokePublishedResult(
  rt: LocalRuntime,
  v: { matrixId: string; revision: number; outputKey: string; qualification: Qualification; reason: string },
) {
  const dep = {
    producerId: v.matrixId,
    revision: v.revision,
    outputKey: v.outputKey,
    qualification: v.qualification,
  };
  positive(rt.store.resultEvidence(dep), 'Unknown published result');
  rt.store.revokeResult({ ...dep, reason: v.reason });
  return { ...dep, state: 'revoked' };
}
export function setProjectCapacity(rt: LocalRuntime, v: { repoId: string; slots: number }) {
  rt.root(v.repoId);
  return configureVerificationCapacity(rt.home, v.repoId, v.slots);
}
export function recoverCapacity(rt: LocalRuntime, v: { jobId: string; drainEvidence: string }) {
  return reconcileVerificationCapacity(rt.home, v.jobId, v.drainEvidence);
}
function under(parent: string, file: string) {
  const part = relative(parent, file);
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep));
}
async function observeFile(name: string) {
  const before = await lstat(name);
  positive(before.isFile(), 'Select the actual installed product file.');
  const hash = createHash('sha256');
  const handle = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const buf of handle.createReadStream({ autoClose: false })) hash.update(buf);
  } finally {
    await handle.close();
  }
  const after = await lstat(name);
  positive(
    after.dev === before.dev &&
      after.ino === before.ino &&
      after.size === before.size &&
      after.mtimeMs === before.mtimeMs,
    'Installed file changed while being observed',
  );
  return { sha256: hash.digest('hex'), bytes: after.size };
}
type Relation = 'included' | 'not_included' | 'unknown' | 'partial';
function lsTree(cwd: string, ref: string | null, paths: string[]): string {
  if (!ref) return '';
  const rows: string[] = [];
  for (let start = 0; start < paths.length; start += 64) {
    rows.push(
      ...git(cwd, [
        '--no-replace-objects',
        '--literal-pathspecs',
        'ls-tree',
        '-z',
        ref,
        '--',
        ...paths.slice(start, start + 64),
      ])
        .split('\0')
        .filter(Boolean),
    );
  }
  return rows.sort().join('\0');
}
export function memberRelation(
  rt: LocalRuntime,
  m: Matrix,
  repo: string,
  at: string,
  latest: string | null,
): Relation {
  const accepted = rt.store.acceptedRequest(m.id, m.revision, repo);
  if (!accepted || !latest) return 'unknown';
  const { request: q, receipt } = accepted,
    cwd = rt.root(repo).cwd;
  try {
    for (const source of [q.candidate, receipt.acceptedHead, at, latest]) resolveCommit(cwd, source);
    const ancestor = (left: string, right: string) =>
      gitResult(cwd, ['--no-replace-objects', 'merge-base', '--is-ancestor', left, right]).status === 0;
    if (!ancestor(receipt.acceptedHead, latest)) return 'unknown';
    const original = q.base ? git(cwd, ['--no-replace-objects', 'merge-base', q.base, q.candidate]) : null;
    const names = (
      original
        ? git(cwd, [
            '--no-replace-objects',
            'diff',
            '--name-only',
            '-z',
            '--no-renames',
            original,
            q.candidate,
            '--',
          ])
        : git(cwd, ['--no-replace-objects', 'ls-tree', '-rz', '--name-only', q.candidate])
    )
      .split('\0')
      .filter(Boolean);
    if (!names.length) return 'unknown';
    const scope = lsTree(cwd, receipt.acceptedHead, names);
    if (scope !== lsTree(cwd, q.candidate, names) || scope !== lsTree(cwd, latest, names)) return 'unknown';
    const version = lsTree(cwd, at, names);
    if (ancestor(receipt.acceptedHead, at) && version === scope) return 'included';
    if (ancestor(at, receipt.acceptedHead) && version !== scope && version === lsTree(cwd, original, names))
      return 'not_included';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
export async function observeInstalledUse(rt: LocalRuntime, v: { releaseId: string; installedPath: string }) {
  const active = await realpath(v.installedPath);
  positive(
    !under(rt.home, active),
    'Select an installed product outside the authority’s evidence and archive directories.',
  );
  const frozen = await readFrozenRelease(rt.home, v.releaseId),
    actual = await observeFile(active);
  const output = frozen.outputs.find(
    (o) =>
      o.sha256 === actual.sha256 &&
      o.bytes === actual.bytes &&
      (o.sha256 === frozen.runtimeOutputSha256 || o.kind === 'html'),
  );
  positive(
    output,
    'The selected installed file does not match a runtime-qualified product or verified static HTML in this release.',
  );
  const overview = rt.store.getOverview(),
    observedAt = new Date().toISOString();
  const statuses = new Map<string, Relation>();
  const pinned = Object.keys(frozen.sources);
  for (const m of overview.matrices.filter(
    (m) => m.repoIds.some((id) => pinned.includes(id)) && Object.keys(m.acceptedSources).length,
  )) {
    const relation = m.repoIds.map((repo) =>
      pinned.includes(repo)
        ? memberRelation(
            rt,
            m,
            repo,
            frozen.sources[repo],
            overview.repos.find((r) => r.id === repo)?.trustedHead ?? null,
          )
        : 'unknown',
    );
    statuses.set(
      m.id,
      relation.every((r) => r === 'included')
        ? 'included'
        : relation.every((r) => r === 'not_included')
          ? 'not_included'
          : relation.includes('included') && relation.includes('not_included')
            ? 'partial'
            : 'unknown',
    );
  }
  const relations = [...statuses].map(([matrixId, relation]) => ({
    matrixId,
    revision: overview.matrices.find((m) => m.id === matrixId)!.revision,
    relation,
  }));
  const evidence = {
    kind: 'operator-selected-installed-file',
    releaseId: v.releaseId,
    releaseDigest: frozen.id,
    outputSha256: actual.sha256,
    bytes: actual.bytes,
    observedAt,
    comparisonSources: Object.fromEntries(
      pinned.map((id) => [id, overview.repos.find((r) => r.id === id)?.trustedHead ?? null]),
    ),
    relations,
  };
  const data = canonical(evidence),
    evidenceId = digestBytes(data);
  await putImmutable(join(factsDir(rt), 'observations'), evidenceId + '.json', data);
  const observations: UseObservation[] = pinned.map((repoId) => {
    const related = relations.filter((x) =>
      Object.hasOwn(overview.matrices.find((m) => m.id === x.matrixId)!.acceptedSources, repoId),
    );
    const keys = (r: typeof related) => r.map(({ matrixId, revision }) => ({ matrixId, revision }));
    return {
      repoId,
      artifactId: digestBytes(canonical([frozen.id, repoId])),
      expectedArtifactId: overview.artifacts.find((a) => a.repoId === repoId && a.inUse)?.id ?? null,
      expectedSource: evidence.comparisonSources[repoId],
      observedAt,
      evidenceId,
      missing: keys(related.filter((r) => r.relation === 'not_included')),
      unknown: keys(related.filter((r) => r.relation === 'unknown' || r.relation === 'partial')),
    };
  });
  rt.store.recordUseBatch(observations);
  return {
    releaseId: v.releaseId,
    label: frozen.label,
    observedAt,
    scope: 'operator-selected-local-installation',
    evidenceId,
    relations,
  };
}
