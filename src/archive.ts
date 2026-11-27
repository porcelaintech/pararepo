// Version archives are immutable local artifacts. Opening one does not mark it as deployed or approved.
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { gitResult } from './git.ts';
import { isClosedStage, type GovernanceStore, type Matrix } from './store.ts';
import { materializeSource, verifyReceipt } from './evidence.ts';
import type { VerificationContext } from './evidence.ts';
import { canonical, digestBytes, loadApprovedProfile, putImmutable, safeId } from './profile.ts';

interface StoredFile {
  name: string;
  sha256: string;
  bytes: number;
}
interface SourceArchive extends StoredFile {
  repoId: string;
  source: string;
}
export interface ReleaseCoverage {
  head: string;
  received: { matrixId: string; revision: number; title: string; source: string }[];
  excluded: { matrixId: string; revision: number; title: string; stage: string }[];
}
export function releaseCoverage(
  store: GovernanceStore,
  repoId: string,
  repository: string,
  head: string,
  snapshot = store.getOverview(),
): ReleaseCoverage {
  const received: ReleaseCoverage['received'] = [],
    excluded: ReleaseCoverage['excluded'] = [];
  const matrices = snapshot.matrices
    .filter((m) => m.target === 'repo_accepted' && !['cancelled', 'superseded'].includes(m.stage) && m.repoIds.includes(repoId))
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const m of matrices) {
    const source = m.acceptedSources[repoId];
    const member = { matrixId: m.id, revision: m.revision, title: m.title };
    if (source) {
      const relation = gitResult(repository, [
        '--no-replace-objects',
        'merge-base',
        '--is-ancestor',
        source,
        head,
      ]).status;
      if (relation !== 0 && relation !== 1) throw new Error('Cannot verify accepted source: ' + m.id);
      if (relation === 0) {
        received.push({ ...member, source });
        continue;
      }
    }
    excluded.push({ ...member, stage: m.stage });
  }
  return { head, received, excluded };
}
export interface ReleasePin {
  id: string;
  coverage?: Record<string, ReleaseCoverage>;
  deliveryRequirement?: 'installed_desktop' | 'archive';
  requiredMatrixIds?: string[];
  matrixId: string;
  revision: number;
  profileDigest: string;
  runtimeProfileDigest: string | null;
  context: VerificationContext;
  sourceFiles: SourceArchive[];
}
export interface ReleasePinOptions {
  stateRoot: string;
  store: GovernanceStore;
  matrixId: string;
  revision: number;
  releaseId: string;
  profileDigest: string;
  /** A separate explicitly approved profile can qualify the actual archived bytes as runnable. */
  runtimeProfileDigest?: string;
  repositories: Record<string, string>;
  requiredMatrixIds?: string[];
  environmentId?: string;
  inputDigest?: string;
}
export interface FreezeOptions {
  stateRoot: string;
  store: GovernanceStore;
  releaseId: string;
  label: string;
  receiptId: string;
  runtimeProof?: { receiptId: string; outputSha256: string };
  desktopPackage?: { dmgPath: string; guidePath: string; manifestPath: string };
}
interface DeliveredFile extends StoredFile {
  label: string;
  kind: 'html' | 'file' | 'image';
  checkId: string;
}
interface ArchiveBody {
  releaseId: string;
  label: string;
  matrixId: string;
  revision: number;
  pinDigest: string;
  evidenceId: string;
  runtimeEvidenceId: string | null;
  runtimeOutputSha256: string | null;
  qualification: 'source_only' | 'verified_outputs' | 'runtime_verified';
  sources: Record<string, string>;
  profileDigest: string;
  sourceFiles: SourceArchive[];
  outputs: DeliveredFile[];
}
export type FrozenRelease = ArchiveBody & {
  id: string;
  manifestPath: string;
  links: { kind: string; label: string; reference: string }[];
};

function requireId(id: string) {
  if (!safeId(id)) throw new Error('Invalid release, repository or Matrix identifier.');
}
function pathFor(root: string, id: string) {
  requireId(id);
  return join(root, 'releases', 'records', id);
}
function objectDir(root: string) {
  return join(root, 'releases', 'objects');
}
function checkedName(name: string) {
  if (!/^[a-f0-9]{64}(?:\.[A-Za-z0-9]{1,12}){0,2}$/.test(name))
    throw new Error('Invalid archive object name.');
  return name;
}
async function digestFile(filename: string): Promise<{ sha256: string; bytes: number }> {
  const stat = await lstat(filename);
  if (!stat.isFile()) throw new Error('Archive object must be a regular file.');
  const hash = createHash('sha256');
  let size = 0;
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const bytes of file.createReadStream({ autoClose: false })) {
      hash.update(bytes);
      size += bytes.length;
    }
  } finally {
    await file.close();
  }
  if (stat.size !== size) throw new Error('Archive changed during verification.');
  return { sha256: hash.digest('hex'), bytes: size };
}
async function saveObject(root: string, file: string, extension: string): Promise<StoredFile> {
  const observed = await digestFile(file),
    name = checkedName(observed.sha256 + extension);
  const dir = objectDir(root),
    target = join(dir, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The delivered file has a separate inode from check evidence. Reflinks can share backing blocks.
  const temp = join(dir, '.' + randomUUID());
  try {
    await copyFile(file, temp, constants.COPYFILE_FICLONE);
    await chmod(temp, 0o444);
    const handle = await open(temp, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(temp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  } finally {
    await rm(temp, { force: true });
  }
  const stored = await digestFile(target);
  if (stored.sha256 !== observed.sha256 || stored.bytes !== observed.bytes)
    throw new Error('Stored artifact failed integrity verification.');
  return { name, ...stored };
}
async function verifyObjects(root: string, entries: StoredFile[]) {
  for (const entry of entries) {
    if (!entry.name.startsWith(entry.sha256)) throw new Error('Invalid archive reference.');
    const data = await digestFile(join(objectDir(root), checkedName(entry.name)));
    if (data.sha256 !== entry.sha256 || data.bytes !== entry.bytes)
      throw new Error('Frozen artifact is damaged.');
  }
}
async function makeTar(source: string, target: string) {
  const out = await open(target, 'wx', 0o600);
  try {
    await new Promise<void>((ok, fail) => {
      const tar = spawn('tar', ['-czf', '-', '-C', source, '.'], {
        stdio: ['ignore', out.fd, 'pipe'],
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', COPYFILE_DISABLE: '1' },
      });
      let error = '';
      tar.stderr?.on('data', (b) => {
        error = (error + b.toString()).slice(-2000);
      });
      tar.once('error', fail);
      tar.once('close', (code) => (code === 0 ? ok() : fail(new Error('Source archiver failed: ' + error))));
    });
    await out.sync();
  } finally {
    await out.close();
  }
}
function sealedReference(value: string) {
  const selected = value.trim();
  if (!/^[a-f0-9]{64}$/.test(selected)) throw new Error('Invalid sealed-release reference.');
  return selected;
}
function sealedBody<T>(bytes: Buffer, selected: string): T {
  if (digestBytes(bytes) !== selected) throw new Error('Sealed-release content has changed.');
  return JSON.parse(bytes.toString());
}
async function readSealed<T>(folder: string, name: string): Promise<T> {
  const selected = sealedReference(await readFile(join(folder, name + '.ref'), 'utf8'));
  return sealedBody<T>(await readFile(join(folder, selected + '.json')), selected);
}
function readSealedSync<T>(folder: string, name: string) {
  const selected = sealedReference(readFileSync(join(folder, name + '.ref'), 'utf8'));
  return sealedBody<T>(readFileSync(join(folder, selected + '.json')), selected);
}
export function releaseMatrixKey(matrixId: string, revision: number) {
  return digestBytes(canonical([matrixId, revision]));
}

/** Summarize sealed metadata without reopening the source archives on every dashboard poll. */
export function releaseProgress(stateRoot: string, matrix: Matrix): 'source_fixed' | 'awaiting_installation' | undefined {
  if (matrix.target !== 'release' || isClosedStage(matrix.stage)) return;
  try {
    const key = releaseMatrixKey(matrix.id, matrix.revision);
    const id = readFileSync(join(stateRoot, 'releases', 'matrices', key), 'utf8');
    const folder = pathFor(stateRoot, id);
    const pin = readSealedSync<ReleasePin>(folder, 'pin');
    if (pin.id !== id || pin.matrixId !== matrix.id || pin.revision !== matrix.revision ||
        pin.context.matrixRevision !== matrix.digest) return;
    if (pin.deliveryRequirement === 'installed_desktop') {
      try {
        const frozen = readSealedSync<ArchiveBody>(folder, 'frozen');
        if (frozen.releaseId === id && frozen.matrixId === matrix.id && frozen.revision === matrix.revision &&
            frozen.pinDigest === digestBytes(canonical(pin))) return 'awaiting_installation';
      } catch {
        // The fixed source remains the last confirmed milestone.
      }
    }
    return 'source_fixed';
  } catch {
    // A release intent or an incomplete pin does not establish a release milestone.
  }
}
async function existing<T>(folder: string, name: string): Promise<T | null> {
  try {
    await lstat(join(folder, name + '.ref'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  return readSealed<T>(folder, name);
}
async function seal<T>(folder: string, name: string, body: T): Promise<T> {
  const bytes = canonical(body),
    sha = digestBytes(bytes);
  await putImmutable(folder, sha + '.json', bytes);
  // A concurrent first writer wins the ID. Both callers must verify the selected contents.
  try {
    await putImmutable(folder, name + '.ref', sha);
  } catch (err) {
    if (!(await existing(folder, name))) throw err;
  }
  return readSealed<T>(folder, name);
}
export async function readReleasePin(stateRoot: string, releaseId: string): Promise<ReleasePin> {
  const pin = await readSealed<ReleasePin>(pathFor(stateRoot, releaseId), 'pin');
  if (pin.id !== releaseId) throw new Error('Mismatched immutable release pin.');
  return pin;
}
function checkRequest(pin: ReleasePin, o: ReleasePinOptions) {
  if (
    (o.requiredMatrixIds !== undefined &&
      canonical(pin.requiredMatrixIds ?? []) !== canonical([...new Set(o.requiredMatrixIds)].sort())) ||
    pin.matrixId !== o.matrixId ||
    pin.revision !== o.revision ||
    pin.profileDigest !== o.profileDigest ||
    pin.runtimeProfileDigest !== (o.runtimeProfileDigest ?? null) ||
    canonical(Object.keys(o.repositories).sort()) !== canonical(Object.keys(pin.context.sourceIds).sort()) ||
    (o.environmentId !== undefined && pin.context.environmentId !== o.environmentId) ||
    (o.inputDigest !== undefined && pin.context.inputDigest !== o.inputDigest)
  ) {
    throw new Error('The release already pins a different contract. Start a new release for new inputs.');
  }
}
export async function pinRelease(o: ReleasePinOptions): Promise<ReleasePin> {
  requireId(o.releaseId);
  const state = await realpath(o.stateRoot),
    folder = pathFor(state, o.releaseId);
  const matrix = o.store.getMatrix(o.matrixId);
  if (matrix.target !== 'release' || matrix.revision !== o.revision || matrix.stage === 'cancelled')
    throw new Error('An explicit release Matrix is required.');
  const prior = await existing<ReleasePin>(folder, 'pin');
  if (prior) {
    checkRequest(prior, o);
    await verifyObjects(state, prior.sourceFiles);
    return prior;
  }
  if (matrix.stage === 'delivered') throw new Error('This release Matrix was already delivered.');
  const keys = Object.keys(o.repositories).sort();
  if (!keys.length || canonical(keys) !== canonical(matrix.repoIds))
    throw new Error('Release must fix every repository in its Matrix.');
  await loadApprovedProfile(state, o.profileDigest);
  if (o.runtimeProfileDigest) await loadApprovedProfile(state, o.runtimeProfileDigest);
  const snapshot = o.store.getOverview();
  const sourceIds: Record<string, string> = Object.create(null);
  for (const id of keys) {
    requireId(id);
    const r = snapshot.repos.find((x) => x.id === id);
    if (!r?.trustedHead || r.observedHead !== r.trustedHead)
      throw new Error('No settled trusted source for ' + id);
    sourceIds[id] = r.trustedHead;
  }
  const coverage = Object.fromEntries(
    keys.map((id) => [id, releaseCoverage(o.store, id, o.repositories[id], sourceIds[id], snapshot)]),
  );
  const requiredMatrixIds = [...new Set(o.requiredMatrixIds ?? [])].sort();
  for (const id of requiredMatrixIds) {
    const required = snapshot.matrices.find((m) => m.id === id);
    if (
      !required?.repoIds.length ||
      required.repoIds.some(
        (repo) =>
          !coverage[repo]?.received.some((m) => m.matrixId === id && m.revision === required.revision),
      )
    )
      throw new Error('Required change is not received in the release scope: ' + id);
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(folder, '.pin-'));
  try {
    const sourceFiles: SourceArchive[] = [];
    const entries = Object.entries(sourceIds);
    for (let start = 0; start < entries.length; start += 2) {
      const prepared = await Promise.allSettled(entries.slice(start, start + 2).map(async ([id, source]) => {
        const dir = join(scratch, 'sources', id);
        await materializeSource(o.repositories[id], source, dir, scratch);
        const archive = join(scratch, id + '.tar.gz');
        await makeTar(dir, archive);
        return { repoId: id, source, ...(await saveObject(state, archive, '.tar.gz')) };
      }));
      for (const item of prepared) {
        if (item.status === 'rejected') throw item.reason;
        sourceFiles.push(item.value);
      }
    }
    const pin: ReleasePin = {
      id: o.releaseId,
      matrixId: matrix.id,
      revision: matrix.revision,
      profileDigest: o.profileDigest,
      runtimeProfileDigest: o.runtimeProfileDigest ?? null,
      sourceFiles,
      coverage,
      requiredMatrixIds,
      deliveryRequirement: matrix.deliveryRequirement ?? 'archive',
      context: {
        matrixRevision: matrix.digest,
        sourceIds,
        environmentId: o.environmentId ?? 'local-isolated',
        inputDigest: o.inputDigest ?? digestBytes(''),
      },
    };
    const selected = await seal(folder, 'pin', pin);
    checkRequest(selected, o);
    return selected;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
function presented(state: string, folder: string, body: ArchiveBody): FrozenRelease {
  const id = digestBytes(canonical(body));
  return {
    ...body,
    id,
    manifestPath: join(folder, id + '.json'),
    links: [
      ...body.outputs.map((f) => ({
        kind: f.kind,
        label: f.label,
        reference: join(objectDir(state), f.name),
      })),
      ...body.sourceFiles.map((f) => ({
        kind: 'file',
        label: f.repoId + ' source archive',
        reference: join(objectDir(state), f.name),
      })),
    ],
  };
}
export async function readFrozenRelease(stateRoot: string, releaseId: string): Promise<FrozenRelease> {
  const root = await realpath(stateRoot),
    folder = pathFor(root, releaseId);
  const body = await readSealed<ArchiveBody>(folder, 'frozen');
  const pin = await readReleasePin(root, releaseId);
  if (body.releaseId !== releaseId || body.pinDigest !== digestBytes(canonical(pin)))
    throw new Error('Frozen release does not match its pin.');
  await verifyObjects(root, [...body.sourceFiles, ...body.outputs]);
  return presented(root, folder, body);
}
function publishFacts(store: GovernanceStore, release: FrozenRelease, requireInstallation: boolean) {
  const artifacts = release.sourceFiles.map((s) => ({
    id: digestBytes(canonical([release.id, s.repoId])),
    repoId: s.repoId,
    label: release.label,
    source: s.source,
    evidenceId: release.id,
  }));
  store.recordReleaseArtifacts({ matrixId: release.matrixId, revision: release.revision, artifacts });
  if (requireInstallation) return;
  store.closeMatrix({
    matrixId: release.matrixId,
    revision: release.revision,
    delivery: {
      evidenceId: release.id,
      sources: release.sources,
      summary: release.label + ' · ' + release.qualification,
      outputs: release.links,
    },
  });
}
export async function freezeRelease(o: FreezeOptions): Promise<FrozenRelease> {
  const root = await realpath(o.stateRoot),
    folder = pathFor(root, o.releaseId),
    pin = await readReleasePin(root, o.releaseId);
  const m = o.store.getMatrix(pin.matrixId);
  if (
    m.target !== 'release' ||
    m.revision !== pin.revision ||
    m.digest !== pin.context.matrixRevision ||
    m.stage === 'cancelled'
  )
    throw new Error('Release contract changed.');
  if (typeof o.label !== 'string' || !o.label.trim() || o.label.length > 160)
    throw new Error('Release label is required.');
  const prior = await existing<ArchiveBody>(folder, 'frozen');
  if (prior) {
    if (
      prior.label !== o.label ||
      prior.evidenceId !== o.receiptId ||
      prior.runtimeEvidenceId !== (o.runtimeProof?.receiptId ?? null) ||
      prior.runtimeOutputSha256 !== (o.runtimeProof?.outputSha256 ?? null)
    )
      throw new Error('Frozen release cannot be replaced.');
    const release = await readFrozenRelease(root, o.releaseId);
    publishFacts(o.store, release, pin.deliveryRequirement === 'installed_desktop');
    return release;
  }
  await verifyObjects(root, pin.sourceFiles);
  const verified = await verifyReceipt(root, o.receiptId, {
    context: pin.context,
    stage: 'artifact',
    profileDigest: pin.profileDigest,
  });
  const outputs: DeliveredFile[] = [];
  for (const check of verified.checks) {
    if (!check.output) continue;
    const extension = extname(basename(check.output.path));
    const stored = await saveObject(root, check.output.path, extension);
    if (stored.sha256 !== check.output.sha256)
      throw new Error('Published output differs from verified artifact bytes.');
    outputs.push({ ...stored, kind: check.output.type, label: check.output.label, checkId: check.id });
  }
  if (pin.deliveryRequirement === 'installed_desktop') {
    if (!o.desktopPackage)
      throw new Error('Desktop release requires a verified DMG, installation guide and bundle manifest.');
    outputs.push(
      {
        ...(await saveObject(root, o.desktopPackage.dmgPath, '.dmg')),
        kind: 'file',
        label: 'macOS 安装包',
        checkId: 'desktop.dmg',
      },
      {
        ...(await saveObject(root, o.desktopPackage.guidePath, '.pdf')),
        kind: 'file',
        label: basename(o.desktopPackage.guidePath),
        checkId: 'desktop.install-guide',
      },
      {
        ...(await saveObject(root, o.desktopPackage.manifestPath, '.json')),
        kind: 'file',
        label: '安装包文件清单',
        checkId: 'desktop.manifest',
      },
    );
  } else if (o.desktopPackage) throw new Error('This release did not request a desktop installation.');
  if (pin.runtimeProfileDigest) {
    const proof = o.runtimeProof;
    if (!proof || !outputs.some((f) => f.sha256 === proof.outputSha256))
      throw new Error('Runtime verification must refer to an exact archived output.');
    const runtime = await verifyReceipt(root, proof.receiptId, {
      stage: 'artifact',
      profileDigest: pin.runtimeProfileDigest,
      context: { ...pin.context, inputDigest: proof.outputSha256 },
    });
    if (!runtime.fixtureVerified)
      throw new Error('Runtime probe did not receive the actual output as its verified input.');
  } else if (o.runtimeProof)
    throw new Error('Runtime verification must be authorized by the frozen release contract.');
  const body: ArchiveBody = {
    releaseId: o.releaseId,
    label: o.label,
    matrixId: m.id,
    revision: pin.revision,
    pinDigest: digestBytes(canonical(pin)),
    evidenceId: verified.id,
    runtimeEvidenceId: o.runtimeProof?.receiptId ?? null,
    runtimeOutputSha256: o.runtimeProof?.outputSha256 ?? null,
    qualification: pin.runtimeProfileDigest
      ? 'runtime_verified'
      : outputs.length
        ? 'verified_outputs'
        : 'source_only',
    sources: pin.context.sourceIds,
    profileDigest: pin.profileDigest,
    sourceFiles: pin.sourceFiles,
    outputs,
  };
  const selected = await seal(folder, 'frozen', body);
  if (canonical(selected) !== canonical(body))
    throw new Error('Another artifact already sealed this release.');
  const release = presented(root, folder, selected);
  publishFacts(o.store, release, pin.deliveryRequirement === 'installed_desktop');
  return release;
}
