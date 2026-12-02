import {declaredPublication, declaredPublicationEntry, observedPublication} from './project-workspace.ts';
import { verifyExternalSnapshot, withSnapshotPublication } from './snapshot-publication.ts';
import { isClosedStage } from './store.ts';
import {verifyConsumedInputs} from './input-contracts.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalRuntime } from './local.ts';
import { GovernanceError, assertFixedWorktree, git, gitResult, readRef } from './git.ts';
import {
  acceptExternal,
  acceptIntegration,
  assertPendingConflict,
  authorityState,
  getReceipt,
  IntegrationConflict,
  prepareIntegration,
  readConflictResolution,
  retireWorkspace,
} from './workspaces.ts';
import type { AcceptanceReceipt } from './workspaces.ts';
import { runVerification, verifyReceipt } from './evidence.ts';
import type { ExpectedVerification, VerificationOptions, VerificationReceipt } from './evidence.ts';
import { approveProfile, canonical, digestBytes, loadApprovedProfile, putImmutable } from './profile.ts';
import type { CheckSpec, SoftwareProfile } from './profile.ts';
import {
  repairRequirementCheck,
  requiresRequirementCheck,
  strengthenProjectProfile,
  type RequirementCheck,
} from './project-profile.ts';
import type { Claim, Matrix, QueueItem, ResultLink } from './store.ts';

const identity = [
  '-c',
  'user.name=Pararepo',
  '-c',
  'user.email=pararepo@localhost',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'core.hooksPath=/dev/null',
];
const hash = (...parts: unknown[]) => digestBytes(canonical(parts));
const zero = digestBytes('');
function reject(code: string, reason: string): never {
  throw new GovernanceError(code, reason);
}
function local(rt: LocalRuntime, id: string) {
  const root = rt.root(id);
  if (root.shared)
    reject(
      'shared_authority',
      'Use the paired authority for this repository. Local state cannot advance the shared target.',
    );
  return root;
}
function spec(
  profile: string,
  stage: 'fork' | 'integration',
  revision: string,
  sources: Record<string, string>,
  repo: string,
): ExpectedVerification {
  return {
    profileDigest: profile,
    stage,
    context: {
      matrixRevision: revision,
      sourceIds: sources,
      environmentId: 'isolated-local-' + repo,
      inputDigest: zero,
    },
  };
}
async function verify(
  rt: LocalRuntime,
  expected: ExpectedVerification,
  workspace: string,
  options: Pick<VerificationOptions, 'sources' | 'demandDigests' | 'onStart'> = {},
): Promise<VerificationReceipt> {
  const receipt = await runVerification({ ...expected, stateRoot: rt.home, workspace, ...options });
  if (receipt.status !== 'passed') {
    const detail =
      receipt.failure ||
      receipt.checks
        .filter((c) => c.status !== 'passed')
        .map((c) => c.label + ' ' + (c.failure || c.status))
        .join(', ');
    reject(
      receipt.status === 'failed' ? 'verification_failed' : 'verification_blocked',
      detail + ' [' + receipt.id + ']',
    );
  }
  return verifyReceipt(rt.home, receipt.id, expected);
}
async function requireDeliveryCheck(rt: LocalRuntime, matrixId: string, repoId: string, pinned: string) {
  const profile = await loadApprovedProfile(rt.home, pinned);
  if (rt.binding(matrixId, repoId).profile !== pinned)
    reject(
      'contract_changed',
      'The Matrix verification profile changed. Withdraw the previous queue request and submit the fixed inputs again.',
    );
  const repo = rt.root(repoId);
  const snapshot = declaredPublication(repo.cwd, repo.target);
  if (snapshot && !profile.checks.some(check => check.id === 'req.stable-source-inventory' &&
      check.stages.includes('integration') && check.output?.type === 'file')) {
    reject('snapshot_inventory_missing', 'Bind req.stable-source-inventory to return the project’s version and files from the fixed integration source, then resubmit the same candidate.');
  }
  if (requiresRequirementCheck(profile, 'integration'))
    reject(
      'requirement_check_missing',
      'The task commit is preserved. The detected project checks do not yet prove this requirement. ' +
        'The native Agent should call pararepo_add_check for this Matrix and repository with an isolated check ' +
        'of the requested behavior at the integration stage. Then resubmit the same worktree. ' +
        'Withdraw any unclaimed older request before changing its verification contract.',
    );
  if (
    profile.id.startsWith('auto-') &&
    !profile.checks.some((c) => c.id !== 'req.stable-source-inventory' && c.stages.includes('integration') && (c.output || c.metric))
  )
    reject(
      'requirement_output_missing',
      'The candidate is preserved. Use pararepo_add_check to return an actual result file or measurement ' +
        'for the requested behavior at the integration stage. Then resubmit; no repository-side test script is required.',
    );
}
function validatedPaths(root: string, paths: string[]): string[] {
  if (!Array.isArray(paths) || !paths.length)
    reject('invalid_paths', 'At least one changed file is required when using paths.');
  return paths.map((p) => {
    if (typeof p !== 'string' || !p || isAbsolute(p) || p.includes('\0'))
      reject('invalid_paths', 'Use filenames relative to the registered private worktree.');
    const rel = relative(root, resolve(root, p));
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith('..' + sep) ||
      rel.split(sep).some((s) => s.toLowerCase() === '.git')
    )
      reject('invalid_paths', 'A submission path must stay inside its private worktree.');
    return rel;
  });
}
export function operationGate(rt: LocalRuntime, scope: string): DatabaseSync {
  const dir = join(rt.home, 'operation-locks');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, hash(scope) + '.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (e) {
    db.close();
    reject('operation_busy', 'Another active operation owns this scope. Retry after its completion.');
  }
}
type CheckRepair = {
  matrixId: string;
  repoId: string;
  revision: number;
  expectedProfileDigest: string;
  checkId: string;
  reason: string;
  program: string;
  environmentFrom?: string;
};

export async function repairTaskCheck(rt: LocalRuntime, input: CheckRepair) {
  const { matrixId, repoId } = input;
  const root = local(rt, repoId);
  const gate = operationGate(rt, 'submit:' + repoId + ':' + matrixId);
  try {
    const current = () => {
      const matrix = rt.store.getMatrix(matrixId);
      const binding = rt.assertBound(matrixId, repoId);
      if (matrix.revision !== input.revision || binding.profile !== input.expectedProfileDigest)
        reject('contract_changed', 'The Matrix revision or verification profile changed. Reread the binding and retry.');
      if (matrix.activity?.state === 'awaiting_user' || matrix.activity?.state === 'paused')
        reject('matrix_inactive', 'Resume the Matrix in its original conversation before repairing the check.');
      return { matrix, binding };
    };
    const { matrix, binding } = current();
    if (queue(rt, matrixId, repoId))
      reject('request_active', 'Withdraw or reconcile outstanding requests before repairing the check.');
    const reason = input.reason.trim();
    if (!reason) reject('missing_reason', 'Explain why the original check needs repair.');
    const source = () => {
      const head = readRef(binding.path, 'HEAD');
      if (!head || git(binding.path, ['status', '--porcelain=v1', '--untracked-files=all']))
        reject('unsubmitted_changes', 'Commit the candidate in its registered worktree before trying the repaired check.');
      return head;
    };
    const candidate = source();
    const [profile, repositoryProfile] = await Promise.all([
      loadApprovedProfile(rt.home, binding.profile),
      loadApprovedProfile(rt.home, root.profile),
    ]);
    const repaired = repairRequirementCheck(profile, repositoryProfile, input);
    const stage = repaired.previous.stages.includes('fork') ? 'fork' : 'integration';
    if (!repaired.previous.stages.includes(stage))
      reject('unsupported_check_stage', 'Repair requires a check that runs against committed source in fork or integration.');
    const trialProfile = await approveProfile(rt.home, { ...profile, checks: [repaired.replacement] });
    const trial = await verify(rt, spec(trialProfile, stage, matrix.digest, { [repoId]: candidate }, repoId), binding.path);
    const digest = await approveProfile(rt.home, repaired.profile);
    const receipt = {
      id: randomUUID(),
      matrixId, repoId, revision: matrix.revision, sessionId: matrix.sessionId,
      checkId: input.checkId, reason, candidate,
      ...(input.environmentFrom && { environmentFrom: input.environmentFrom }),
      previousProfileDigest: binding.profile, profileDigest: digest, trialEvidenceId: trial.id,
      repairedAt: new Date().toISOString(),
    };
    rt.store.withUnsubmittedMatrix(matrixId, repoId, () => {
      current();
      if (source() !== candidate)
        reject('source_changed', 'The task source changed during the trial. Run the repair again on the current source.');
      rt.db.exec('BEGIN IMMEDIATE');
      try {
        if (rt.root(repoId).profile !== root.profile)
          reject('contract_changed', 'The repository policy changed during the trial. Reread the configuration and retry.');
        const changed = rt.db.prepare('UPDATE bindings SET profile=? WHERE matrixId=? AND repoId=? AND profile=?')
          .run(digest, matrixId, repoId, binding.profile);
        if (!changed.changes)
          reject('contract_changed', 'The Matrix verification profile changed. Reread the binding and retry.');
        rt.writeJournal('requirement-check-repair:' + receipt.id, receipt);
        rt.db.exec('COMMIT');
      } catch (error) {
        rt.db.exec('ROLLBACK');
        throw error;
      }
    });
    return receipt;
  } finally {
    gate.close();
  }
}

function queue(rt: LocalRuntime, id: string, repo: string) {
  return rt.store.getOverview().queue.find((q) => q.repoId === repo && q.matrixId === id);
}
function optionalQueue(rt: LocalRuntime, id: string | undefined) {
  if (!id) return null;
  return rt.store.getRequest(id);
}
function emptySubmissionReason(task: {path: string; root: string}) {
  return 'The task worktree ' + JSON.stringify(task.path) + ' still points to its original starting commit. ' +
    'Check the original checkout ' + JSON.stringify(task.root) + ' for misplaced edits. Bring only the intended changes into the task worktree and retry.';
}
function markFailure(rt: LocalRuntime, m: Matrix, e: unknown) {
  const actual = rt.store.getMatrix(m.id);
  if (['planned', 'developing', 'validating', 'blocked'].includes(actual.stage))
    rt.store.recordStage({
      matrixId: m.id,
      revision: m.revision,
      stage: 'blocked',
      reason: e instanceof Error ? e.message : 'Verification did not finish',
    });
}

export async function submitTask(
  rt: LocalRuntime,
  input: { matrixId: string; repoId: string; paths?: string[]; message?: string },
) {
  const { matrixId, repoId } = input,
    root = local(rt, repoId),
    m = rt.store.getMatrix(matrixId);
  const gate = operationGate(rt, 'submit:' + repoId + ':' + matrixId);
  try {
    const op = 'submission:' + hash(m.id, m.revision, repoId);
    const last = optionalQueue(rt, rt.readJournal<{ request: string }>(op)?.request);
    const accepted = rt.readJournal<AcceptedRecord>(acceptIndex(matrixId, m.revision, repoId));
    const received = accepted && m.acceptedSources[repoId] === accepted.head
      ? rt.store.getRequest(accepted.requestId)
      : last;
    if (received?.state === 'accepted') {
      // Retired worktrees can still return the original, already sealed request.
      if (!m.delivery || existsSync(rt.binding(matrixId, repoId).path))
        assertFixedWorktree(rt.assertWorkspaceIdentity(matrixId, repoId).path, received.candidate);
      return received;
    }
    if (m.target !== 'repo_accepted')
      reject('wrong_target', 'Use the research or fixed-release delivery operation for this requirement.');
    const b = rt.assertBound(matrixId, repoId);
    const delta = git(b.path, [
      '-c',
      'status.renames=false',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ])
      .split('\0')
      .filter(Boolean);
    const inQueue = queue(rt, matrixId, repoId);
    if (inQueue && !delta.length && inQueue.candidate === readRef(b.path, 'HEAD')) {
      if (inQueue.candidate === b.base) reject('empty_submission', emptySubmissionReason(b));
      await verifyConsumedInputs(rt, matrixId, b, inQueue.candidate);
      await requireDeliveryCheck(rt, matrixId, repoId, inQueue.profile);
      return rt.store.getRequest(inQueue.id);
    }
    if (inQueue?.state === 'claimed')
      reject('already_claimed', 'Reconcile the active claim before changing its submitted source.');
    if (inQueue)
      rt.store.withdraw({
        requestId: inQueue.id,
        reason: 'Submitted source changed; prior request preserved.',
      });
    if (delta.length) {
      const paths = input.paths ? validatedPaths(b.path, input.paths) : ['.'];
      if (
        input.paths &&
        delta.some((row) => !paths.some((p) => row.slice(3) === p || row.slice(3).startsWith(p + '/')))
      )
        reject(
          'unsubmitted_changes',
          'The selected paths omit changes in this private worktree. Submit all required paths or preserve the remaining work first.',
        );
      git(b.path, ['--literal-pathspecs', 'add', '-A', '--', ...paths]);
      if (gitResult(b.path, ['diff', '--cached', '--quiet']).status === 1)
        git(b.path, [...identity, 'commit', '-qm', input.message || m.title]);
    }
    const candidate =
      readRef(b.path, 'HEAD') ?? reject('empty_submission', 'The new product has no committed first version.');
    if (git(b.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))
      reject('unsubmitted_changes', 'The submitted worktree still has uncommitted changes.');
    if (candidate === b.base) reject('empty_submission', emptySubmissionReason(b));
    await verifyConsumedInputs(rt, matrixId, b, candidate);
    rt.store.reportSubmission(matrixId, m.revision, repoId, 'source_fixed', candidate);
    rt.writeJournal('submitted-source:' + m.digest + ':' + repoId, candidate);
    await requireDeliveryCheck(rt, matrixId, repoId, b.profile);
    if (['developing', 'planned', 'blocked', 'validating'].includes(m.stage))
      rt.store.recordStage({ matrixId: m.id, revision: m.revision, stage: 'validating' });
    const expected = spec(b.profile, 'fork', m.digest, { [repoId]: candidate }, repoId);
    const proof = await verify(rt, expected, b.path, {
      demandDigests: [m.digest],
      onStart: () => rt.store.reportSubmission(matrixId, m.revision, repoId, 'validating'),
    });
    await requireDeliveryCheck(rt, matrixId, repoId, b.profile);
    const actual = authorityState(root.cwd)!;
    if (actual.observedHead !== actual.base || actual.base !== rt.store.getRepo(repoId).trustedHead) {
      try {
        await reviewExternal(rt, { repoId });
      } catch (error) {
        if (error instanceof GovernanceError && ['operation_busy', 'publication_pending'].includes(error.code))
          reject('baseline_review_pending', 'Another operation is reconciling this repository baseline. Retry the fixed candidate after it completes.');
        throw error;
      }
    }
    const base = rt.store.getRepo(repoId).trustedHead;
    const result = rt.store.enqueue({
      id: randomUUID(),
      matrixId,
      revision: m.revision,
      repoId,
      base,
      candidate,
      profile: b.profile,
      evidenceId: proof.id,
    });
    rt.writeJournal(op, { request: result.id });
    return result;
  } catch (e) {
    if (!(e instanceof GovernanceError && e.code === 'baseline_review_pending')) markFailure(rt, m, e);
    throw e;
  } finally {
    gate.close();
  }
}

type Intent = {
  key: string;
  repo: string;
  owner: string;
  runId: string;
  limit: number;
  attempt: number;
  unwind?: { action: 'split' | 'release' | 'withdraw' | 'block'; code: string; reason: string; conflictPath?: string };
  claim?: Claim;
  expected?: ExpectedVerification;
  proof?: string;
  head?: string;
  path?: string;
  memberChecks?: Record<string, string[]>;
};
type ReceiveResult = {
  state: 'waiting' | 'accepted';
  repoId: string;
  commit?: string;
  claimId?: string;
  requestIds?: string[];
  evidenceId?: string;
};
function acceptIndex(matrix: string, revision: number, repo: string) {
  return 'accepted:' + hash(matrix, revision, repo);
}
function opIndex(repo: string, key: string, owner: string) {
  return 'receive:' + hash(repo, key, owner);
}
function activeIndex(repo: string) {
  return 'receive-active:' + repo;
}
function clear(rt: LocalRuntime, key: string) {
  rt.db.prepare('DELETE FROM journal WHERE id=?').run(key);
}
function save(rt: LocalRuntime, intent: Intent) {
  rt.writeJournal(activeIndex(intent.repo), intent);
}
function conflictFile(root: string, file: string) {
  const [relativePath] = validatedPaths(root, [file]);
  const target = join(root, relativePath);
  if (realpathSync(dirname(target)) !== dirname(target))
    reject('invalid_conflict_files', 'Select a file inside the registered integration worktree.');
  return { target, stat: lstatSync(target, { throwIfNoEntry: false }) };
}
export function resolveTaskConflict(rt: LocalRuntime, input: {
  matrixId: string;
  repoId: string;
  requestId: string;
  resolutions?: { path: string; content: string | null }[];
}) {
  const { matrixId, repoId, requestId, resolutions } = input;
  const root = local(rt, repoId);
  const gate = operationGate(rt, 'receive:' + repoId);
  try {
    const m = rt.store.getMatrix(matrixId);
    const q = rt.store.getRequest(requestId);
    if (q.matrixId !== matrixId || q.repoId !== repoId || q.revision !== m.revision)
      reject('conflict_request_mismatch', 'Select a reception request for this Matrix, repository and revision.');
    if (q.state !== 'blocked' || !q.conflictPath) {
      if (q.resolution && ['queued', 'claimed', 'accepted'].includes(q.state))
        return { requestId, resolution: q.resolution };
      reject('conflict_request_inactive', 'This request has no pending merge conflict.');
    }
    const b = rt.assertBound(matrixId, repoId);
    const path = q.conflictPath;
    const conflict = {
      path, base: q.base,
      member: { matrixId, workspace: b.path, commit: q.candidate, resolution: q.resolution },
    };
    if (!readRef(path, 'MERGE_HEAD')) {
      const resolution = readConflictResolution(root.cwd, conflict);
      if (resolution) return { requestId, resolution };
    }
    assertPendingConflict(root.cwd, conflict);
    const outstanding = git(path, ['ls-files', '--unmerged', '-z']).split('\0').filter(Boolean)
      .map(row => row.slice(row.indexOf('\t') + 1));
    const operation = 'conflict-edit:' + hash(requestId, q.base, path);
    // Staging clears Git's unmerged entries. Preserve their scope for a retry after a failed commit.
    const files = rt.readJournal<string[]>(operation) ?? [...new Set(outstanding)];
    if (!resolutions) {
      const previews: { path: string; content: string }[] = [];
      let remainingBytes = 128 * 1024;
      for (const file of files) {
        const { target, stat } = conflictFile(path, file);
        if (!stat?.isFile() || stat.size > Math.min(65536, remainingBytes)) continue;
        const content = readFileSync(target, 'utf8');
        if (content.includes('\0') || content.includes('\uFFFD')) continue;
        previews.push({ path: file, content });
        remainingBytes -= stat.size;
      }
      return { requestId, files, previews };
    }
    if (!files.length || resolutions.length !== files.length ||
        new Set(resolutions.map(file => file.path)).size !== files.length ||
        resolutions.some(file => !files.includes(file.path))) {
      reject('invalid_conflict_files', 'Provide a resolution for each listed file in this merge conflict.');
    }
    const autoMerge = readRef(path, 'AUTO_MERGE');
    if (!autoMerge) reject('missing_merge_snapshot', 'This merge needs Git’s automatic merge snapshot for scoped resolution.');
    const outsideConflict = [
      git(path, ['diff', '--cached', '--no-renames', '--name-only', '-z', autoMerge]),
      git(path, ['diff', '--no-renames', '--name-only', '-z']),
      git(path, ['ls-files', '--others', '--exclude-standard', '-z']),
    ].flatMap(out => out.split('\0').filter(Boolean)).some(file => !files.includes(file));
    if (outsideConflict)
      reject('unrelated_integration_edits', 'There are edits outside this conflict. Preserve them separately before using scoped resolution.');
    const edits = resolutions.map(({path: file, content}) => {
      const { target, stat } = conflictFile(path, file);
      if (stat && !stat.isFile() && !stat.isSymbolicLink())
        reject('invalid_conflict_files', 'Select a regular file inside the registered integration worktree.');
      return { target, mode: stat?.isFile() ? stat.mode & 0o777 : 0o644, content };
    });
    rt.writeJournal(operation, files);
    for (const { target, mode, content } of edits) {
      if (content === null) {
        rmSync(target, { force: true });
        continue;
      }
      const temporary = join(dirname(target), '.pararepo-resolution-' + randomUUID());
      try {
        writeFileSync(temporary, content, { flag: 'wx', mode });
        renameSync(temporary, target);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    git(path, ['--literal-pathspecs', 'add', '-A', '--', ...files]);
    git(path, [...identity, 'commit', '--no-edit']);
    const resolution = readConflictResolution(root.cwd, conflict);
    if (!resolution) reject('incomplete_candidate', 'The resolution is not yet a clean, fixed merge candidate.');
    return { requestId, resolution };
  } finally {
    gate.close();
  }
}

async function refreshQueue(rt: LocalRuntime, repo: string, cwd: string, base: string | null) {
  for (const q of rt.store.receptionQueue(repo)) {
    let resolved: { path: string; commit: string } | undefined;
    if (q.state === 'blocked' && q.conflictPath) {
      const b = rt.binding(q.matrixId, repo);
      const commit = readConflictResolution(cwd, {
        path: q.conflictPath,
        base: q.base,
        member: { matrixId: q.matrixId, workspace: b.path, commit: q.candidate, resolution: q.resolution },
      });
      if (!commit) continue;
      resolved = { path: q.conflictPath, commit };
    } else if (q.state !== 'queued' || q.base === base) {
      continue;
    }
    const m = rt.store.getMatrix(q.matrixId);
    await verifyReceipt(
      rt.home,
      q.evidenceId,
      spec(q.profile, 'fork', m.digest, { [repo]: q.candidate }, repo),
    );
    rt.store.refreshLocalRequest({
      requestId: q.id,
      expectedBase: q.base,
      newBase: base,
      resolved,
    });
  }
}

function basePolicy(profile: SoftwareProfile) {
  return hash(profile.id, profile.checks.filter(check => !check.id.startsWith('req.')));
}

async function batchProfile(rt: LocalRuntime, requests: QueueItem[]) {
  const profiles = new Map(await Promise.all([...new Set(requests.map(q => q.profile))]
    .map(async digest => [digest, await loadApprovedProfile(rt.home, digest)] as const)));
  if (profiles.size === 1) return { digest: requests[0].profile, checkIds: undefined };
  const shared = profiles.get(requests[0].profile)!;
  const checks = new Map<string, CheckSpec>();
  const checkIds: Record<string, string[]> = Object.create(null);
  for (const request of requests) {
    const policy = profiles.get(request.profile)!;
    if (basePolicy(policy) !== basePolicy(shared))
      reject('contract_changed', 'The claimed checks no longer share a repository policy.');
    checkIds[request.id] = policy.checks.filter(check => check.stages.includes('integration')).map(check => {
      const prior = checks.get(check.id);
      // Keep member-specific output and measurements tied to the member's definition.
      const id = prior && canonical(prior) !== canonical(check)
        ? 'req.batch.' + hash(check)
        : check.id;
      const next = { ...check, id };
      const existing = checks.get(id);
      if (existing && canonical(existing) !== canonical(next))
        reject('check_identity_conflict', 'The integration batch contains conflicting check identities.');
      checks.set(id, next);
      return id;
    });
  }
  return { digest: await approveProfile(rt.home, { id: shared.id, checks: [...checks.values()] }), checkIds };
}
type ExternalReview = { repoId: string; observed?: string; checks?: RequirementCheck[] };
export async function approveExternalReviewProfile(
  rt: LocalRuntime,
  input: { repoId: string; observed: string; profile: SoftwareProfile; reason: string },
) {
  const { repoId, observed } = input;
  const root = local(rt, repoId);
  const gate = operationGate(rt, 'receive:' + repoId);
  try {
    const before = rt.store.getRepo(repoId).trustedHead;
    const authority = authorityState(root.cwd);
    if (authority?.observedHead !== observed || observed === before)
      reject('external_source_changed', 'Select the current, independently advanced Git head.');
    const id = hash('external', repoId, before, observed);
    if (getReceipt(root.cwd, id) || rt.readJournal<Intent>(activeIndex(repoId))?.claim)
      reject('publication_pending', 'Complete the existing reception before changing the external verification policy.');
    const reason = input.reason.trim();
    if (!reason) reject('missing_reason', 'Record why a dedicated external verification profile applies.');
    const profile = await approveProfile(rt.home, input.profile);
    const checks = input.profile.checks.filter(check => check.stages.includes('integration'));
    if (!checks.some(check => !['source-present', 'req.stable-source-inventory'].includes(check.id) && (check.output || check.metric)))
      reject('external_check_missing', 'A dedicated external profile needs an independent integration check with evidence for this source.');
    if (declaredPublication(root.cwd, root.target) &&
        !checks.some(check => check.id === 'req.stable-source-inventory' && check.output?.type === 'file' && !check.output.optional))
      reject('snapshot_inventory_missing', 'An external snapshot needs a verified stable source inventory.');
    if (authorityState(root.cwd)?.observedHead !== observed || rt.store.getRepo(repoId).trustedHead !== before)
      reject('external_source_changed', 'The observed head moved while approving the policy.');
    const key = 'external-profile:' + id;
    const previous = rt.readJournal<{ profile: string }>(key);
    const record = { repoId, before, observed, profile, previousProfile: previous?.profile ?? root.profile, reason };
    rt.db.exec('BEGIN IMMEDIATE');
    try {
      rt.writeJournal('external-profile-approval:' + randomUUID(), record);
      rt.writeJournal(key, { profile, ownerApproved: true });
      rt.db.exec('COMMIT');
    } catch (error) {
      rt.db.exec('ROLLBACK');
      throw error;
    }
    return record;
  } finally {
    gate.close();
  }
}

async function review(rt: LocalRuntime, repoId: string, options?: ExternalReview) {
  const root = local(rt, repoId),
    a = authorityState(root.cwd)!;
  const db = rt.store.getRepo(repoId),
    observed = a.observedHead;
  if (db.observedHead !== observed)
    rt.store.observeHead({ repoId, head: observed, expectedObserved: db.observedHead });
  if (
    (options?.observed !== undefined && options.observed !== observed) ||
    (options?.checks && (!options.observed || options.observed !== observed))
  )
    reject(
      'external_source_changed',
      'Bind each supplied check to the current observed commit before running it.',
    );
  if (!observed) {
    if (db.trustedHead)
      reject('authority_missing', 'The registered branch was removed. Its last verified source is preserved.');
    return { repoId, head: null, state: 'unchanged' as const };
  }
  if (observed === db.trustedHead && a.base === observed)
    return { repoId, head: observed, state: 'unchanged' as const };
  const id = hash('external', repoId, db.trustedHead, observed),
    contractKey = 'external-profile:' + id;
  let receipt = getReceipt(root.cwd, id);
  const contract = rt.readJournal<{ profile: string; ownerApproved?: boolean }>(contractKey);
  let profile = contract?.profile ?? root.profile;
  if (options?.checks && !receipt) {
    if (contract?.ownerApproved)
      reject('external_profile_approved', 'The repository owner already approved the external policy for this source. Run it as approved.');
    if (!options.checks.some((c) => c.stages.includes('integration')))
      reject('external_check_missing', 'Include an integration-stage check for the observed change.');
    profile = await strengthenProjectProfile(rt.home, profile, options.checks);
  }
  const approved = await loadApprovedProfile(rt.home, profile);
  if (!approved.checks.some((c) => c.stages.includes('integration') && c.id !== 'source-present'))
    reject(
      'external_check_missing',
      'Observed external commit ' +
        observed +
        ' is preserved. Merely locating its files does not qualify it as a new baseline. ' +
        'The native Agent can call pararepo_external again with this observed commit and an isolated integration check for the change. ' +
        'The last verified baseline is unchanged.',
    );
  const expected = spec(profile, 'integration', id, { [repoId]: observed }, repoId);
  if (!receipt) {
    if (!contract?.ownerApproved) rt.writeJournal(contractKey, { profile });
    const proof = await verify(rt, expected, root.cwd);
    const target = declaredPublication(root.cwd, root.target);
    if (target && observedPublication(target).commit !== observed)
      reject('needs_baseline', 'The project snapshot has not synchronized with the externally advanced branch.');
    if (target && contract?.ownerApproved) await verifyExternalSnapshot(target, root.cwd, observed, proof);
    receipt = acceptExternal(root.cwd, { base: db.trustedHead, observed, receiptId: id, evidence: proof.id });
  }
  await verifyReceipt(rt.home, receipt.evidence, expected);
  if (authorityState(root.cwd)?.observedHead !== observed)
    reject('base_moved', 'Another external update arrived during verification.');
  rt.store.trustObserved({
    repoId,
    head: observed,
    expectedTrusted: db.trustedHead,
    evidence: receipt.evidence,
  });
  return { repoId, head: observed, state: 'verified' as const, evidenceId: receipt.evidence };
}
export async function reviewExternal(rt: LocalRuntime, input: ExternalReview) {
  const gate = operationGate(rt, 'receive:' + input.repoId);
  try {
    const outstanding = rt.readJournal<Intent>(activeIndex(input.repoId));
    if (outstanding?.claim)
      reject('publication_pending', 'Recover the active receipt before admitting an external source.');
    return await review(rt, input.repoId, input);
  } finally {
    gate.close();
  }
}

export async function receiveNext(
  rt: LocalRuntime,
  input: { repoId: string; key: string; owner?: string; batchLimit?: number },
) {
  const { repoId, key } = input,
    owner = input.owner ?? 'native-agent',
    limit = input.batchLimit ?? 8;
  if (!key?.trim() || !owner.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 128)
    reject('invalid_claim', 'Specify a stable claim key and a valid maximum batch size.');
  const root = local(rt, repoId),
    index = opIndex(repoId, key, owner);
  const gate = operationGate(rt, 'receive:' + repoId);
  try {
    const pinnedEntry = rt.readJournal<string>('publication-entry:' + repoId);
    const entry = declaredPublicationEntry(root.cwd,root.target);
    if (pinnedEntry && pinnedEntry !== entry)
      reject('needs_baseline','The registered snapshot entry has changed. Restore or reconcile the registered destination before receiving.');
    if (entry && !pinnedEntry) rt.writeJournal('publication-entry:' + repoId,entry);
    const previous = rt.readJournal<ReceiveResult>(index);
    if (previous) return previous;
    let plan = rt.readJournal<Intent>(activeIndex(repoId));
    if (!plan) {
      await review(rt, repoId);
      await refreshQueue(rt, repoId, root.cwd, rt.store.getRepo(repoId).trustedHead);
      plan = { repo: repoId, key, owner, limit, runId: randomUUID(), attempt: 0 };
      save(rt, plan);
    }
    while (true) {
      const resultIndex = opIndex(repoId, plan.key, plan.owner);
      const done = rt.readJournal<ReceiveResult>(resultIndex);
      if (done) {
        clear(rt, activeIndex(repoId));
        return done;
      }
      if (!plan.claim) {
        const policies = new Map(await Promise.all(
          [...new Set(rt.store.receptionQueue(repoId).filter(q => q.state === 'queued').map(q => q.profile))]
            .map(async digest => {
              try { return [digest, basePolicy(await loadApprovedProfile(rt.home, digest))] as const; }
              catch { return [digest, undefined] as const; }
            }),
        ));
        const claim = rt.store.claimNext({
          owner: plan.owner,
          key: hash(repoId, plan.key, plan.runId, plan.attempt),
          allowedRepoIds: [repoId],
          batchLimit: plan.attempt ? 1 : plan.limit,
          compatibleProfiles: (first, next) => !entry && policies.get(first) !== undefined &&
            policies.get(first) === policies.get(next),
        });
        if (!claim) {
          clear(rt, activeIndex(repoId));
          return { state: 'waiting', repoId } as ReceiveResult;
        }
        plan.claim = claim;
        save(rt, plan);
      }
      const claim = plan.claim,
        requests = claim.requests,
        base = requests[0].base;
      const receiptId = 'local-' + claim.claimId;
      if (plan.unwind) {
        const issue = plan.unwind;
        rt.store.releaseClaim({
          claimId: claim.claimId, token: claim.token, reason: issue.reason, conflictPath: issue.conflictPath,
        });
        if (issue.action === 'split' || issue.action === 'block') {
          plan = {
            repo: repoId,
            key: plan.key,
            owner: plan.owner,
            runId: plan.runId,
            limit: plan.limit,
            attempt: plan.attempt + 1,
          };
          save(rt, plan);
          continue;
        }
        if (issue.action === 'withdraw') {
          rt.store.withdraw({ requestId: requests[0].id, reason: issue.reason });
          markFailure(rt, rt.store.getMatrix(requests[0].matrixId), new Error(issue.reason));
        }
        clear(rt, activeIndex(repoId));
        reject(issue.code, issue.reason);
      }
      // Older versions could enqueue a task's untouched start after a sibling advanced the target.
      // Reconcile an already published or journaled Git update before applying the new admission rule.
      const empty = requests.find(q => q.candidate === rt.binding(q.matrixId, repoId).base);
      if (empty && !getReceipt(root.cwd, receiptId) && !readRef(root.cwd, 'refs/pararepo/pending')) {
        plan.unwind = {
          action: requests.length > 1 ? 'split' : 'withdraw', code: 'empty_submission',
          reason: emptySubmissionReason(rt.binding(empty.matrixId, repoId)),
        };
        save(rt, plan);
        continue;
      }
      if (!plan.proof) {
        try {
          const memberChecks = await Promise.allSettled(requests.map(async q => {
            const b = rt.binding(q.matrixId, repoId),
              m = rt.store.getMatrix(q.matrixId);
            if (m.revision !== q.revision || b.profile !== q.profile)
              reject('contract_changed', 'Reconcile the revised requirement before accepting.');
            await verifyConsumedInputs(rt, q.matrixId, b, q.candidate);
            await requireDeliveryCheck(rt, q.matrixId, repoId, q.profile);
            await verifyReceipt(
              rt.home,
              q.evidenceId,
              spec(q.profile, 'fork', m.digest, { [repoId]: q.candidate }, repoId),
            );
            return { matrixId: q.matrixId, workspace: b.path, commit: q.candidate, resolution: q.resolution };
          }));
          const members = memberChecks.map(result => {
            if (result.status === 'rejected') throw result.reason;
            return result.value;
          });
          const verification = await batchProfile(rt, requests);
          const candidate = prepareIntegration(root.cwd, {
            base,
            members,
            workspaceRoot: join(rt.home, 'workspaces', repoId),
          });
          const batchRevision =
            requests.length === 1
              ? rt.store.getMatrix(requests[0].matrixId).digest
              : hash(
                  'combined',
                  requests.map((q) => [q.matrixId, q.revision, rt.store.getMatrix(q.matrixId).digest]),
                );
          const expected = spec(
            verification.digest,
            'integration',
            batchRevision,
            { [repoId]: candidate.commit },
            repoId,
          );
          const evidence = await verify(rt, expected, candidate.path, {
            demandDigests: requests.map(q => rt.store.getMatrix(q.matrixId).digest),
          });
          Object.assign(plan, { expected, proof: evidence.id, head: candidate.commit, path: candidate.path });
          if (verification.checkIds) plan.memberChecks = verification.checkIds;
          save(rt, plan);
        } catch (e) {
          const code = e instanceof GovernanceError ? e.code : 'verification_blocked';
          let action: NonNullable<Intent['unwind']>['action'] = 'release';
          if (e instanceof IntegrationConflict) {
            action = requests.length > 1 ? 'split' : 'block';
          } else if (['verification_failed', 'input_contract_changed', 'stale_input'].includes(code)) {
            action = requests.length > 1 ? 'split' : 'withdraw';
          }
          plan.unwind = {
            action,
            code,
            reason: e instanceof Error ? e.message : 'Unable to prepare exact combination.',
            ...(action === 'block' && e instanceof IntegrationConflict && { conflictPath: e.path }),
          };
          save(rt, plan);
          continue;
        }
      }
      const head = plan.head!,
        proof = plan.proof!,
        expected = plan.expected!;
      for (const request of requests) await requireDeliveryCheck(rt, request.matrixId, repoId, request.profile);
      const verified = await verifyReceipt(rt.home, proof, expected);
      const inputScopes = rt.store.inputScopes(repoId);
      let qualificationError: unknown;
      try {
        await Promise.all(requests.map(request => verifyConsumedInputs(
          rt, request.matrixId, rt.binding(request.matrixId, repoId), request.candidate, inputScopes,
        )));
      } catch (error) {
        qualificationError = error;
      }
      let actual: AcceptanceReceipt;
      try {
        const existing = getReceipt(root.cwd, receiptId);
        if (!existing) {
          try {
            if (qualificationError) throw qualificationError;
            rt.store.reservePublication({ claimId: claim.claimId, token: claim.token, inputScopes });
          } catch (e) {
            if (readRef(root.cwd, 'refs/pararepo/pending')) throw e;
            plan.unwind = {
              action: 'release',
              code: 'qualification_changed',
              reason: e instanceof Error ? e.message : 'Recheck requirements before publication.',
            };
            save(rt, plan);
            continue;
          }
        }
        actual =
          existing ??
          (await withSnapshotPublication(root.cwd, root.target, base, head, receiptId, verified, switchSnapshot =>
            acceptIntegration(root.cwd, { base, candidate: head, receiptId, evidence: proof, switchSnapshot })));
      } catch (e) {
        const code = e instanceof GovernanceError ? e.code : '';
        if (
          ['base_moved', 'checkout_has_changes', 'non_fast_forward'].includes(code) &&
          !readRef(root.cwd, 'refs/pararepo/pending')
        ) {
          plan.unwind = { action: 'release', code, reason: e instanceof Error ? e.message : code };
          save(rt, plan);
          continue;
        }
        throw e;
      }
      if (actual.commit !== head || actual.base !== base || actual.evidence !== proof)
        reject('acceptance_mismatch', 'The actual authority receipt does not match the journal.');
      for (const q of requests)
        rt.writeJournal(acceptIndex(q.matrixId, q.revision, repoId), {
          receiptId,
          head,
          proof,
          expected,
          integration: plan.path,
          requestId: q.id,
          ...(plan.memberChecks && { memberProfile: q.profile, memberChecks: plan.memberChecks[q.id] }),
        });
      rt.store.recordBatchAcceptance({
        claimId: claim.claimId,
        token: claim.token,
        oldHead: base,
        newHead: head,
        receipts: requests.map((q) => ({
          requestId: q.id,
          candidate: q.candidate,
          acceptedHead: head,
          evidenceId: proof,
        })),
      });
      const result: ReceiveResult = {
        state: 'accepted',
        repoId,
        commit: head,
        claimId: claim.claimId,
        requestIds: requests.map((q) => q.id),
        evidenceId: proof,
      };
      rt.writeJournal(resultIndex, result);
      clear(rt, activeIndex(repoId));
      return result;
    }
  } finally {
    gate.close();
  }
}
type AcceptedRecord = {
  receiptId: string;
  head: string;
  proof: string;
  expected: ExpectedVerification;
  integration: string;
  requestId: string;
  memberProfile?: string;
  memberChecks?: string[];
};
function sealed(rt: LocalRuntime, m: Matrix, repo: string): AcceptedRecord {
  const accepted = rt.readJournal<AcceptedRecord>(acceptIndex(m.id, m.revision, repo));
  if (!accepted || m.acceptedSources[repo] !== accepted.head)
    reject('partial_acceptance', 'This requirement still needs acceptance in ' + repo + '.');
  const actual = getReceipt(rt.root(repo).cwd, accepted.receiptId);
  if (!actual || actual.commit !== accepted.head || actual.evidence !== accepted.proof)
    reject('acceptance_mismatch', 'The durable acceptance proof has moved.');
  return accepted;
}
function fulfilled(rt: LocalRuntime, m: Matrix) {
  if (!m.delivery) reject('missing_delivery', 'No delivery is sealed.');
  const audits = m.repoIds.map(repoId => rt.repositoryAudit(repoId));
  return {
    matrix: m,
    originalCheckoutChanges: audits.filter(audit => audit.originalCheckout?.dirty)
      .map(({repoId, originalCheckout}) => ({repoId, ...originalCheckout})),
    parallelWork: audits.flatMap(({repoId, tasks}) => tasks
      .filter(task => task.matrixId !== m.id && (task.dirty || (!task.accepted && !isClosedStage(task.stage))))
      .map(task => ({repoId,...task}))),
    delivery: m.delivery,
    reply:
      m.delivery.summary +
      '\n' +
      m.delivery.outputs
        .map(
          (o) =>
            '[' +
            o.label.replace(/[\[\]\\]/g, '') +
            '](<' +
            o.reference.replace(/[<>]/g, (c) => encodeURIComponent(c)) +
            '>)',
        )
        .join('\n'),
  };
}
export async function finishTask(
  rt: LocalRuntime,
  input: { matrixId: string; research?: { repoId: string; path: string; label?: string }; saveResearchReport?: boolean },
) {
  const gate = operationGate(rt, 'finish:' + input.matrixId);
  try {
    let m = rt.store.getMatrix(input.matrixId);
    if (m.delivery) {
      if (m.target === 'repo_accepted') {
        const closure = rt.readJournal<{ proofs: { id: string; expected: ExpectedVerification }[] }>(
          'closure:' + hash(m.id, m.revision),
        );
        if (!closure)
          reject('missing_receipt', 'The delivery is recorded but its verification references are missing.');
        for (const proof of closure.proofs) await verifyReceipt(rt.home, proof.id, proof.expected);
      } else if (m.target === 'release' && m.deliveryRequirement === 'installed_desktop') {
        const key = digestBytes(canonical([m.id, m.revision]));
        const releaseId = await readFile(join(rt.home, 'releases', 'matrices', key), 'utf8');
        const release = await (await import('./release-ops.ts')).getRelease(rt, {releaseId});
        if (!release.installation || release.installation.matrixId !== m.id || release.installation.id !== m.delivery.evidenceId)
          reject('missing_installation_receipt', 'The release delivery does not match its verified installation.');
      } else if (m.target === 'research') {
        const bytes = await readFile(m.delivery.outputs[0].reference);
        if (digestBytes(bytes) !== m.delivery.evidenceId)
          reject('result_changed', 'The delivered report no longer matches its preserved evidence.');
      }
      return fulfilled(rt, m);
    }
    if (m.target === 'release')
      reject(
        'pending_artifact',
        'Complete the frozen release and its actual package verification before closing this requirement.',
      );
    if (m.target === 'research') {
      const file =
        input.research ??
        reject(
          'missing_research_result',
          'The research endpoint requires a concrete report in its registered task copy.',
        );
      const b = rt.assertBound(m.id, file.repoId),
        [path] = validatedPaths(b.path, [file.path]);
      if (!/\.(md|txt|json|csv)$/i.test(path))
        reject('invalid_research_result', 'Provide a text report, CSV or JSON research result.');
      if (input.saveResearchReport) {
        for (const repoId of m.repoIds) {
          if (repoId !== file.repoId) assertFixedWorktree(rt.assertWorkspaceIdentity(m.id, repoId).path);
        }
        const pending = git(b.path, ['-c', 'status.renames=false', 'status', '--porcelain=v1', '-z',
          '--untracked-files=all', '--ignore-submodules=none']).split('\0').filter(Boolean);
        if (pending.some(row => row.slice(3) !== path))
          reject('unsubmitted_changes', 'The research worktree has pending changes besides the selected report. Preserve them before delivery.');
        if (pending.length) {
          const report = join(b.path, path);
          const stat = lstatSync(report, { throwIfNoEntry: false });
          if (!stat?.isFile() || realpathSync(report) !== report)
            reject('invalid_research_result', 'The report must be a regular file inside the registered worktree.');
          const contents = readFileSync(report, 'utf8');
          if (!contents.trim() || contents.includes('\uFFFD'))
            reject('invalid_research_result', 'The report must be nonempty UTF-8 text.');
          git(b.path, ['--literal-pathspecs', 'add', '--', path]);
          git(b.path, [...identity, '--literal-pathspecs', 'commit', '--only', '-qm', 'Preserve research report', '--', path]);
        }
      }
      const head =
        readRef(b.path, 'HEAD') ??
        reject('uncommitted_report', 'Commit the report to the task branch before returning it.');
      if (git(b.path, ['--literal-pathspecs', 'status', '--porcelain', '--', path]))
        reject('uncommitted_report', 'The report differs from its fixed source.');
      const entry = git(b.path, ['--literal-pathspecs', 'ls-tree', '-z', head, '--', path]);
      if (!/^100(?:644|755) blob [0-9a-f]{40,64}\t/.test(entry))
        reject('invalid_research_result', 'The result must be a regular file at that commit.');
      const sha = entry.slice(entry.indexOf('blob ') + 5, entry.indexOf('\t'));
      const bytes = gitResult(b.path, ['cat-file', 'blob', sha]);
      if (bytes.status || !bytes.stdout.trim() || bytes.stdout.includes('\uFFFD'))
        reject('invalid_research_result', 'The fixed report is missing or is not UTF-8 text.');
      const id = digestBytes(bytes.stdout),
        out = await putImmutable(join(rt.home, 'research'), id + '-' + basename(path), bytes.stdout);
      for (const repoId of m.repoIds) {
        const scope = rt.assertWorkspaceIdentity(m.id, repoId);
        assertFixedWorktree(scope.path, repoId === file.repoId ? head : undefined);
      }
      m = rt.store.closeMatrix({
        matrixId: m.id,
        revision: m.revision,
        delivery: {
          evidenceId: id,
          sources: { [file.repoId]: head },
          summary: '已交付这项研究的固定报告。',
          outputs: [{ label: file.label || '查看研究结果', reference: out, kind: 'file' }],
        },
      });
      return fulfilled(rt, m);
    }
    const sources = m.acceptedSources;
    const locations = Object.fromEntries(m.repoIds.map(id => [id, local(rt, id).cwd]));
    const results = await Promise.allSettled(m.repoIds.map(async id => {
      const record = sealed(rt, m, id);
      const profile = record.memberProfile ?? record.expected.profileDigest;
      await requireDeliveryCheck(rt, m.id, id, profile);
      const accepted = await verifyReceipt(rt.home, record.proof, record.expected);
      if (m.repoIds.length === 1) {
        return { receipt: accepted, checks: record.memberChecks
          ? accepted.checks.filter(check => record.memberChecks!.includes(check.id))
          : accepted.checks };
      }
      const receipt = await verify(rt, spec(profile, 'integration', m.digest, sources, id), locations[id], { sources: locations });
      return { receipt, checks: receipt.checks };
    }));
    const outputs: ResultLink[] = [],
      proofs: VerificationReceipt[] = [];
    const measurements: string[] = [];
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      const { receipt, checks } = result.value;
      proofs.push(receipt);
      for (const c of checks) {
        if (c.output && !outputs.some((o) => o.reference === c.output!.path))
          outputs.push({ kind: c.output.type, label: c.output.label, reference: c.output.path });
        if (c.metric) {
          measurements.push(c.metric.name + ' ' + c.metric.value.toFixed(1) + ' ms');
          const reference = c.metric.evidenceSha256
            ? join(rt.home, 'verification', 'blobs', c.metric.evidenceSha256)
            : join(rt.home, 'verification', 'receipts', receipt.id + '.json');
          if (!outputs.some((o) => o.reference === reference))
            outputs.push({ kind: 'measurement', label: c.metric.name + '（实际计时记录）', reference });
        }
      }
    }
    if (!proofs.length || !outputs.length)
      reject('missing_delivery_output', 'A source-matched user result is required by the software profile.');
    const summary =
      m.title +
      '已纳入约定的成果。' +
      (m.repoIds.length > 1 ? '已用全部 ' + m.repoIds.length + ' 个仓库的固定组合验证。' : '已完成组合验证。') +
      '验证环境为本机隔离环境。' +
      measurements.join('，');
    const delivery = { evidenceId: proofs[0].id, sources, outputs, summary };
    const closure = { matrix: m.id, revision: m.revision, sources, proofs: proofs.map((p) => p.id), outputs };
    await putImmutable(
      join(rt.home, 'closeouts'),
      hash(m.id, m.revision, closure) + '.json',
      canonical(closure),
    );
    for (const repoId of m.repoIds) {
      const record = sealed(rt, m, repoId);
      const task = rt.assertWorkspaceIdentity(m.id, repoId);
      assertFixedWorktree(task.path, rt.store.getRequest(record.requestId).candidate);
    }
    rt.writeJournal('closure:' + hash(m.id, m.revision), {
      proofs: proofs.map((p) => ({
        id: p.id,
        expected: { stage: p.stage, context: p.context, profileDigest: p.profileDigest },
      })),
    });
    m = rt.store.closeMatrix({ matrixId: m.id, revision: m.revision, delivery });
    return fulfilled(rt, m);
  } finally {
    gate.close();
  }
}

export async function retireTask(rt: LocalRuntime, input: { matrixId: string }) {
  const m = rt.store.getMatrix(input.matrixId);
  if (!m.delivery || m.target !== 'repo_accepted')
    reject('not_retireable', 'Only delivered, reconstructible development work may be retired.');
  const downstream = rt.store
    .getOverview()
    .matrices.find(
      (other) =>
        !isClosedStage(other.stage) &&
        other.dependencies.some((d) => d.producerId === m.id && d.revision === m.revision),
    );
  if (downstream)
    reject('retirement_in_use', 'Another active requirement still consumes this work: ' + downstream.title);
  const retired: string[] = [];
  for (const id of m.repoIds) {
    const gate = operationGate(rt, 'receive:' + id);
    try {
      const b = rt.binding(m.id, id),
        accepted = sealed(rt, m, id);
      await verifyReceipt(rt.home, accepted.proof, accepted.expected);
      const references = m.delivery.outputs.map((o) => o.reference);
      const remove = (path: string) => {
        const retainedRefs = references.filter((f) => f === path || f.startsWith(path + sep));
        retireWorkspace(b.root, { workspace: path, acceptedCommit: accepted.head, retainedRefs });
        retired.push(path);
      };
      remove(b.path);
      // The single integration worktree may serve several members. Each needs
      // a sealed user result before that shared execution location can retire.
      const depended = rt.store
        .getOverview()
        .matrices.filter((other) => other.acceptedSources[id] === accepted.head && !other.delivery);
      if (!depended.length) remove(accepted.integration);
    } finally {
      gate.close();
    }
  }
  return { matrixId: m.id, retired };
}
