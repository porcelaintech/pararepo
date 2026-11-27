// Agent-facing release operations accept a Matrix identity, never a caller-selected source commit.
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { freezeRelease, pinRelease, readFrozenRelease, readReleasePin, releaseMatrixKey } from './archive.ts';
import type { FrozenRelease, ReleasePin } from './archive.ts';
import type { LocalRuntime } from './local.ts';
import { comparePerformance, readReceipt, runVerification, verifyReceipt } from './evidence.ts';
import type { VerificationReceipt } from './evidence.ts';
import { canonical, digestBytes, loadApprovedProfile, putImmutable, safeId } from './profile.ts';
import { observeShared } from './shared.ts';
import { authorityState } from './workspaces.ts';

export interface PinRequest {
  matrixId: string;
  releaseId: string;
  requiredMatrixIds?: string[];
  revision?: number;
  primaryRepoId?: string;
  runtimeProfileDigest?: string;
  inputDigest?: string;
}
export interface BuildRequest {
  releaseId: string;
  label: string;
  inputFile?: string;
  runtimeCheckId?: string;
}

function recordDir(rt: LocalRuntime, id: string) {
  if (!safeId(id)) throw new Error('Invalid release identity.');
  return join(rt.home, 'releases', 'records', id);
}
async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function repositories(rt: LocalRuntime, ids: string[]) {
  return Object.fromEntries(ids.map((id) => [id, rt.root(id).cwd]));
}
function syncObservedHead(rt: LocalRuntime, id: string) {
  const root = rt.root(id);
  const registered = rt.store.getRepo(id);
  const state = root.shared ? observeShared(root.cwd, JSON.parse(root.shared)) : authorityState(root.cwd);
  if (!state) throw new Error('Cannot confirm the authority of repository ' + id);
  const observed = 'observedHead' in state ? state.observedHead : state.head;
  if (registered.observedHead !== observed) {
    rt.store.observeHead({ repoId: id, expectedObserved: registered.observedHead, head: observed });
  }
  if (!registered.trustedHead || observed !== registered.trustedHead) {
    throw new Error('External source requires verification before this release can be pinned: ' + id);
  }
}

interface BuildContract {
  matrixId: string;
  revision: number;
  primaryRepoId: string;
  requiredMatrixIds?: string[];
  profileDigest: string;
  runtimeProfileDigest: string | null;
  inputDigest: string;
}

/** Trusted local configuration. This method must not be exposed as an agent or remote operation. */
export async function setReleaseRuntimeProfile(
  rt: LocalRuntime,
  options: { repoId: string; profileDigest: string | null },
) {
  rt.root(options.repoId);
  if (options.profileDigest) {
    const profile = await loadApprovedProfile(rt.home, options.profileDigest);
    if (!profile.checks.some((c) => c.stages.includes('artifact')))
      throw new Error('Runtime profile lacks an artifact check.');
  }
  rt.writeJournal('runtime-release-policy:' + options.repoId, { digest: options.profileDigest });
}

export async function pinReleaseForMatrix(rt: LocalRuntime, request: PinRequest): Promise<ReleasePin> {
  const folder = recordDir(rt, request.releaseId);
  const matrix = rt.store.getMatrix(request.matrixId);
  const revision = request.revision ?? matrix.revision;
  if (matrix.target !== 'release' || matrix.stage === 'cancelled' || revision !== matrix.revision) {
    throw new Error('Only an active, explicitly requested release Matrix revision can pin a release.');
  }
  const priorContract = (await present(join(folder, 'build-contract.json')))
    ? (JSON.parse(await readFile(join(folder, 'build-contract.json'), 'utf8')) as BuildContract)
    : undefined;
  const primaryRepoId =
    request.primaryRepoId ??
    priorContract?.primaryRepoId ??
    (matrix.repoIds.length === 1 ? matrix.repoIds[0] : undefined);
  if (!primaryRepoId || !matrix.repoIds.includes(primaryRepoId)) {
    throw new Error('Specify the repository whose approved profile builds this release.');
  }
  if (
    matrix.deliveryRequirement === 'installed_desktop' &&
    (matrix.repoIds.length !== 1 || rt.root(primaryRepoId).shared)
  )
    throw new Error('Local desktop installation requires a single local Pararepo repository.');
  const inputDigest = request.inputDigest ?? priorContract?.inputDigest ?? digestBytes('');
  if (!/^[a-f0-9]{64}$/.test(inputDigest)) throw new Error('Release input must be a SHA-256 digest.');
  const runtimeProfileDigest = request.runtimeProfileDigest ?? priorContract?.runtimeProfileDigest ?? null;
  const alreadyPinned = await present(join(folder, 'pin.ref'));
  if (!alreadyPinned) {
    for (const repoId of matrix.repoIds) syncObservedHead(rt, repoId);
  }
  const profileDigest = priorContract?.profileDigest ?? await rt.refreshRepositoryProfile(primaryRepoId);
  const profile = await loadApprovedProfile(rt.home, profileDigest);
  if (!profile.checks.some((c) => c.stages.includes('artifact'))) {
    throw new Error('The approved release profile must contain at least one artifact check.');
  }
  if (runtimeProfileDigest) {
    if (
      !alreadyPinned &&
      rt.readJournal<{ digest: string }>('runtime-release-policy:' + primaryRepoId)?.digest !==
        runtimeProfileDigest
    ) {
      throw new Error('Runtime validation profile has not been designated by the repository owner.');
    }
    const runtime = await loadApprovedProfile(rt.home, runtimeProfileDigest);
    if (!runtime.checks.some((c) => c.stages.includes('artifact')))
      throw new Error('Runtime profile lacks an artifact check.');
  }
  const requiredMatrixIds =
    request.requiredMatrixIds !== undefined
      ? [...new Set(request.requiredMatrixIds)].sort()
      : (priorContract?.requiredMatrixIds ?? []);
  if (priorContract && canonical(priorContract.requiredMatrixIds ?? []) !== canonical(requiredMatrixIds))
    throw new Error('Required changes differ from the fixed release contract.');
  if (!alreadyPinned && matrix.deliveryRequirement === 'installed_desktop' && !requiredMatrixIds.length)
    rt.assertDesktopReleaseReady(primaryRepoId);
  const contract: BuildContract = {
    matrixId: matrix.id,
    revision,
    primaryRepoId,
    ...(requiredMatrixIds.length && { requiredMatrixIds }),
    profileDigest,
    runtimeProfileDigest,
    inputDigest,
  };
  await putImmutable(folder, 'build-contract.json', canonical(contract));
  const matrixKey = releaseMatrixKey(matrix.id, revision);
  await putImmutable(join(rt.home, 'releases', 'matrices'), matrixKey, request.releaseId);
  return pinRelease({
    stateRoot: rt.home,
    store: rt.store,
    matrixId: matrix.id,
    revision,
    releaseId: request.releaseId,
    profileDigest,
    runtimeProfileDigest: runtimeProfileDigest ?? undefined,
    inputDigest,
    repositories: repositories(rt, matrix.repoIds),
    requiredMatrixIds,
  });
}

export async function getRelease(rt: LocalRuntime, request: { releaseId: string }) {
  const folder = recordDir(rt, request.releaseId);
  const pin = await readReleasePin(rt.home, request.releaseId);
  const frozen = (await present(join(folder, 'frozen.ref')))
    ? await readFrozenRelease(rt.home, request.releaseId)
    : null;
  const installation =
    pin.deliveryRequirement === 'installed_desktop'
      ? await (await import('./desktop-release.ts')).readDesktopInstallation(rt, pin.id)
      : null;
  if (installation && installation.releaseDigest !== frozen?.id)
    throw new Error('Installation receipt differs from the frozen release.');
  return { pin, frozen, installation };
}

async function checkedInput(rt: LocalRuntime, input: string | undefined, digest: string, roots: string[]) {
  if (!input) {
    if (digest !== digestBytes('')) throw new Error('This release requires its pinned fixture.');
    return undefined;
  }
  const path = await realpath(input);
  const safeRoots = await Promise.all(roots.map((root) => realpath(root)));
  // Native callers may supply a project fixture or an existing verified output, never an arbitrary host file.
  const blobRoot = join(rt.home, 'verification', 'blobs');
  const inRepo = safeRoots.some((root) => {
    const name = relative(root, path);
    return name && !name.startsWith('..') && !isAbsolute(name) && !name.split(/[\\/]/).includes('.git');
  });
  if (!inRepo && dirname(path) !== blobRoot)
    throw new Error('Release fixture is outside the registered project and evidence store.');
  if (digestBytes(await readFile(path)) !== digest)
    throw new Error('Release fixture differs from the pinned input.');
  return path;
}
async function checkedReceipt(rt: LocalRuntime, receipt: VerificationReceipt) {
  if (receipt.status !== 'passed') {
    const reason =
      receipt.failure ?? receipt.checks.find((c) => c.status !== 'passed')?.failure ?? 'Incomplete evidence';
    throw new Error('Release validation ' + receipt.status + ' (' + receipt.id + '): ' + reason);
  }
  return verifyReceipt(rt.home, receipt.id, receipt);
}

export async function buildFrozenRelease(rt: LocalRuntime, request: BuildRequest): Promise<FrozenRelease> {
  const { pin, frozen } = await getRelease(rt, request);
  if (typeof request.label !== 'string' || !request.label.trim())
    throw new Error('Release label is required.');
  const matrix = rt.store.getMatrix(pin.matrixId);
  if (
    matrix.target !== 'release' ||
    matrix.digest !== pin.context.matrixRevision ||
    matrix.revision !== pin.revision ||
    matrix.stage === 'cancelled'
  )
    throw new Error('Release Matrix changed since pinning.');
  if (frozen) {
    if (
      request.runtimeCheckId &&
      !frozen.outputs.some(
        (o) => o.checkId === request.runtimeCheckId && o.sha256 === frozen.runtimeOutputSha256,
      )
    ) {
      throw new Error('Another runtime output was used for this immutable release.');
    }
    // Complete any ledger publication interrupted after the manifest was sealed.
    return freezeRelease({
      stateRoot: rt.home,
      store: rt.store,
      releaseId: pin.id,
      label: request.label,
      receiptId: frozen.evidenceId,
      ...(frozen.runtimeEvidenceId &&
        frozen.runtimeOutputSha256 && {
          runtimeProof: { receiptId: frozen.runtimeEvidenceId, outputSha256: frozen.runtimeOutputSha256 },
        }),
    });
  }
  const folder = recordDir(rt, pin.id);
  const contract: BuildContract = JSON.parse(await readFile(join(folder, 'build-contract.json'), 'utf8'));
  if (
    !matrix.repoIds.includes(contract.primaryRepoId) ||
    contract.matrixId !== matrix.id ||
    contract.revision !== matrix.revision ||
    contract.profileDigest !== pin.profileDigest ||
    contract.runtimeProfileDigest !== pin.runtimeProfileDigest ||
    contract.inputDigest !== pin.context.inputDigest
  ) {
    throw new Error('Build contract does not match the fixed release.');
  }
  if (request.runtimeCheckId && !pin.runtimeProfileDigest)
    throw new Error('No runtime verification profile was pinned.');
  const sources = repositories(rt, matrix.repoIds);
  const inputFile = await checkedInput(
    rt,
    request.inputFile,
    pin.context.inputDigest,
    Object.values(sources),
  );
  const options = {
    stateRoot: rt.home,
    stage: 'artifact' as const,
    sources,
    workspace: sources[contract.primaryRepoId],
  };
  const verifyArtifact = async () => {
    const artifact = await checkedReceipt(
      rt,
      await runVerification({ ...options, context: pin.context, profileDigest: pin.profileDigest, inputFile }),
    );
    let runtimeProof: { receiptId: string; outputSha256: string } | undefined;
    if (pin.runtimeProfileDigest) {
      const outputs = artifact.checks.filter(
        (c) => c.output && (!request.runtimeCheckId || c.id === request.runtimeCheckId),
      );
      if (outputs.length !== 1)
        throw new Error(
          'Runtime validation requires one chosen verified output. Specify its check identifier.',
        );
      const output = outputs[0].output!;
      const runtime = await checkedReceipt(
        rt,
        await runVerification({
          ...options,
          profileDigest: pin.runtimeProfileDigest,
          context: { ...pin.context, inputDigest: output.sha256 },
          inputFile: output.path,
        }),
      );
      runtimeProof = { receiptId: runtime.id, outputSha256: output.sha256 };
    }
    return { artifact, runtimeProof };
  };
  if (pin.deliveryRequirement === 'installed_desktop') {
    const gate = (await import('./workflow.ts')).operationGate(rt, 'desktop-build:' + pin.id);
    try {
      if (await present(join(folder, 'frozen.ref'))) return buildFrozenRelease(rt, request);
      const scratch = await mkdtemp(join(tmpdir(), 'pararepo-release-'));
      try {
        const desktop = await import('./desktop-release.ts');
        const [checked, built] = await Promise.allSettled([
          verifyArtifact(),
          desktop.buildDesktopPackage(sources[contract.primaryRepoId], pin, scratch),
        ]);
        if (checked.status === 'rejected') throw checked.reason;
        if (built.status === 'rejected') throw built.reason;
        const { artifact, runtimeProof } = checked.value;
        const desktopPackage = built.value;
        return await freezeRelease({
          stateRoot: rt.home,
          store: rt.store,
          releaseId: pin.id,
          label: request.label,
          receiptId: artifact.id,
          desktopPackage,
          runtimeProof,
        });
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    } finally {
      gate.close();
    }
  }
  const { artifact, runtimeProof } = await verifyArtifact();
  try {
    return await freezeRelease({
      stateRoot: rt.home,
      store: rt.store,
      releaseId: pin.id,
      label: request.label,
      receiptId: artifact.id,
      runtimeProof,
    });
  } catch (error) {
    if (!(await present(join(folder, 'frozen.ref')))) throw error;
    const winner = await readFrozenRelease(rt.home, pin.id);
    const outputs = artifact.checks.filter((c) => c.output).map((c) => [c.id, c.output!.sha256]);
    if (
      winner.label !== request.label ||
      canonical(outputs) !== canonical(winner.outputs.map((o) => [o.checkId, o.sha256])) ||
      winner.runtimeOutputSha256 !== (runtimeProof?.outputSha256 ?? null)
    )
      throw error;
    return freezeRelease({
      stateRoot: rt.home,
      store: rt.store,
      releaseId: pin.id,
      label: winner.label,
      receiptId: winner.evidenceId,
      ...(winner.runtimeEvidenceId &&
        winner.runtimeOutputSha256 && {
          runtimeProof: { receiptId: winner.runtimeEvidenceId, outputSha256: winner.runtimeOutputSha256 },
        }),
    });
  }
}

export async function compareStoredPerformance(
  rt: LocalRuntime,
  request: { beforeId: string; afterId: string; checkId: string },
) {
  const [before, after] = await Promise.all(
    [request.beforeId, request.afterId].map(async (id) => {
      const receipt = await readReceipt(rt.home, id);
      return verifyReceipt(rt.home, id, receipt);
    }),
  );
  if (
    canonical(Object.keys(before.context.sourceIds).sort()) !==
    canonical(Object.keys(after.context.sourceIds).sort())
  ) {
    throw new Error('The measured repository scope changed.');
  }
  return comparePerformance(before, after, request.checkId);
}
