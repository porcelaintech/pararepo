// Local macOS delivery: the frozen disk image, installed bundle and serving process
// are three different observations, all tied back to one immutable release pin.
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { LocalRuntime } from './local.ts';
import type { Matrix, UseObservation } from './store.ts';
import { readFrozenRelease, readReleasePin, type ReleaseCoverage, type ReleasePin, type FrozenRelease } from './archive.ts';
import { canonical, digestBytes, putImmutable, safeId } from './profile.ts';
import { memberRelation } from './facts.ts';
import { operationGate } from './workflow.ts';
import { activeRecord } from '../packaging/open.mjs';
import { appName, hashFile, manifestFile, verifyBundle, installedBundle } from '../packaging/bundle.mjs';

const html = 'Contents/Resources/app/ui/dist/';

export async function buildDesktopPackage(repository: string, pin: ReleasePin, scratch: string) {
  const repo = pin.sourceFiles[0]?.repoId,
    scope = pin.coverage?.[repo];
  if (
    !scope ||
    pin.sourceFiles.length !== 1 ||
    pin.deliveryRequirement !== 'installed_desktop' ||
    scope.head !== pin.context.sourceIds[repo]
  )
    throw new Error('Desktop build needs one fixed repository and a received scope.');
  const { buildReceivedMacPackage } = await import('../scripts/package.mjs');
  const dmg = await buildReceivedMacPackage(repository, scope, { outDir: scratch, format: 'dmg' });
  const manifestPath = dmg.path + '.manifest.json';
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (
    manifest.source?.head !== scope.head ||
    manifest.source.dirty !== false ||
    canonical(manifest.coverage) !== canonical(scope)
  )
    throw new Error('DMG contents differ from the frozen source or scope.');
  return { dmgPath: dmg.path, guidePath: dmg.guidePath, manifestPath };
}

type Asset = { path: string; sha256: string };
interface Installation {
  releaseId: string;
  releaseDigest: string;
  matrixId: string;
  revision: number;
  label: string;
  sources: FrozenRelease['sources'];
  coverage: ReleasePin['coverage'];
  dmgSha256: string;
  dmgPath: string;
  applicationPath: string;
  manifestSha256: string;
  service: { pid: number; origin: string; fingerprint: string; assets: Asset[] };
  observedAt: string;
}
export async function readDesktopInstallation(rt: LocalRuntime, releaseId: string) {
  if (!safeId(releaseId)) throw new Error('Invalid release identity.');
  const dir = join(rt.home, 'releases', 'records', releaseId);
  let id: string;
  try {
    id = await readFile(join(dir, 'installed.ref'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid installation evidence identity.');
  const path = join(dir, id + '.json'),
    bytes = await readFile(path);
  if (digestBytes(bytes) !== id) throw new Error('Installation evidence has changed.');
  const proof: Installation = JSON.parse(bytes.toString());
  if (proof.releaseId !== releaseId) throw new Error('Installation evidence belongs to another release.');
  return { ...proof, id, path };
}
async function checkService(
  app: string,
  manifestDigest: string,
  manifest: { files: { file: string; sha256: string }[] },
) {
  const record = await activeRecord();
  if (!record || record.app !== app || record.build !== manifestDigest)
    throw new Error('Open the selected installed application before verifying its dashboard.');
  const origin = new URL(record.url).origin;
  const assets: Asset[] = [];
  for (const file of manifest.files.filter(
    (f) => f.file === html + 'index.html' || f.file.startsWith(html + 'assets/'),
  )) {
    const path = file.file === html + 'index.html' ? '/' : '/' + file.file.slice(html.length).split('/').map(encodeURIComponent).join('/');
    const response = await fetch(new URL(path, origin), {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok || digestBytes(Buffer.from(await response.arrayBuffer())) !== file.sha256)
      throw new Error('Running service differs from the installed asset ' + path);
    assets.push({ path, sha256: file.sha256 });
  }
  if (
    !assets.some((f) => f.path === '/') ||
    !assets.some((f) => f.path.endsWith('.js')) ||
    !assets.some((f) => f.path.endsWith('.css'))
  )
    throw new Error('Cannot verify running desktop assets.');
  const after = await activeRecord();
  if (
    !after ||
    after.pid !== record.pid ||
    after.fingerprint !== record.fingerprint ||
    after.build !== record.build ||
    (await hashFile(manifestFile(app))) !== manifestDigest
  )
    throw new Error('Running installation changed during verification.');
  return { pid: record.pid, origin, fingerprint: record.fingerprint, assets };
}

export function desktopVersionDifference(
  rt: LocalRuntime,
  repoId: string,
  scope: ReleaseCoverage,
  latest: string | null,
  matrices: Matrix[],
): Pick<UseObservation, 'missing' | 'unknown'> {
  const missing: UseObservation['missing'] = [];
  const unknown: NonNullable<UseObservation['unknown']> = [];
  const receivedAtLatest = latest === scope.head
    ? new Map(scope.received.map(member => [member.matrixId, member]))
    : null;
  for (const matrix of matrices) {
    const source = matrix.acceptedSources[repoId];
    if (!source) continue;
    const member = receivedAtLatest?.get(matrix.id);
    // A verified installation of this exact baseline establishes the recorded
    // receipt's inclusion even if later accepted work changed the same files.
    if (member?.revision === matrix.revision && member.source === source) continue;
    const relation = memberRelation(rt, matrix, repoId, scope.head, latest);
    const identity = { matrixId: matrix.id, revision: matrix.revision };
    if (relation === 'not_included') missing.push(identity);
    else if (relation !== 'included') unknown.push(identity);
  }
  return { missing, unknown };
}

export async function verifyDesktopInstallation(
  rt: LocalRuntime,
  request: { releaseId: string; applicationPath: string },
) {
  const pin = await readReleasePin(rt.home, request.releaseId);
  if (pin.deliveryRequirement !== 'installed_desktop' || !pin.coverage || pin.sourceFiles.length !== 1)
    throw new Error('Release was not pinned for a local desktop installation.');
  const gate = operationGate(rt, 'desktop-installation');
  try {
    const frozen = await readFrozenRelease(rt.home, pin.id);
    const repoId = pin.sourceFiles[0].repoId,
      scope = pin.coverage[repoId];
    const matrix = rt.store.getMatrix(pin.matrixId);
    if (matrix.digest !== pin.context.matrixRevision || matrix.stage === 'cancelled')
      throw new Error('Release Matrix changed.');
    const dmg = frozen.outputs.find((f) => f.checkId === 'desktop.dmg' && f.name.endsWith('.dmg'));
    const inventory = frozen.outputs.find((f) => f.checkId === 'desktop.manifest');
    if (!dmg || !inventory) throw new Error('Missing frozen installer or manifest.');
    const app = await realpath(request.applicationPath);
    if (![resolve('/Applications', appName), resolve(installedBundle())].includes(app))
      throw new Error('Select the installed Pararepo.app in Applications.');
    const manifest = await verifyBundle(app);
    if (
      manifest.source?.head !== scope.head ||
      manifest.source.dirty !== false ||
      canonical(manifest.coverage) !== canonical(scope) ||
      (await hashFile(manifestFile(app))) !== inventory.sha256
    )
      throw new Error('The installed application differs from this frozen disk image.');
    const service = await checkService(app, inventory.sha256, manifest);
    const observedAt = new Date().toISOString();
    const proof: Installation = {
      releaseId: pin.id,
      releaseDigest: frozen.id,
      matrixId: matrix.id,
      revision: matrix.revision,
      label: frozen.label,
      sources: frozen.sources,
      coverage: pin.coverage,
      dmgSha256: dmg.sha256,
      dmgPath: join(rt.home, 'releases', 'objects', dmg.name),
      manifestSha256: inventory.sha256,
      applicationPath: app,
      service,
      observedAt,
    };
    const dir = dirname(frozen.manifestPath),
      data = canonical(proof),
      id = digestBytes(data);
    await putImmutable(dir, id + '.json', data);
    const previous = await readDesktopInstallation(rt, pin.id);
    if (!previous) await putImmutable(dir, 'installed.ref', id);
    const first = previous ?? { ...proof, id, path: join(dir, id + '.json') };
    if (first.releaseDigest !== frozen.id)
      throw new Error('Recorded install belongs to another frozen build.');

    const overview = rt.store.getOverview();
    const latest = overview.repos.find((r) => r.id === repoId)?.trustedHead ?? null;
    rt.store.recordUse({
      repoId,
      artifactId: digestBytes(canonical([frozen.id, repoId])),
      expectedArtifactId: overview.artifacts.find((a) => a.repoId === repoId && a.inUse)?.id ?? null,
      expectedSource: latest,
      observedAt,
      evidenceId: id,
      ...desktopVersionDifference(rt, repoId, scope, latest, overview.matrices),
    });
    if (!matrix.delivery)
      rt.store.closeMatrix({
        matrixId: matrix.id,
        revision: matrix.revision,
        delivery: {
          evidenceId: first.id,
          sources: frozen.sources,
          summary: frozen.label + ' · 已验证本机安装',
          outputs: [
            { kind: 'file', label: '本机安装回执（含本批与在途需求）', reference: first.path },
            ...frozen.links,
          ],
        },
      });
    return first;
  } finally {
    gate.close();
  }
}
