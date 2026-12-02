import { dependencies, outputScopes, productContract, taskDisplay, verifyConsumedInputs } from './input-contracts.ts';
import type { Dependency, MatrixDisplay, OutputScope, ProductContract } from './store.ts';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { GovernanceError, git, gitResult, resolveCommit } from './git.ts';
import { digestBytes, putImmutable, safeId } from './profile.ts';
import { readReceipt, runVerification, verifyReceipt, type ExpectedVerification } from './evidence.ts';
import { type GovernanceStore, type Claim, type Matrix } from './store.ts';
import {
  observeShared,
  publishShared,
  uploadCandidate,
  fetchCandidate,
  reviewExternal,
  type SharedBinding,
} from './shared.ts';
import {
  RpcError,
  validateInput,
  type Args,
  type RpcHandler,
  type RpcOperation,
  type JsonSchema,
} from './transport.ts';

export interface SharedLocalRepository {
  cwd: string;
  binding: SharedBinding;
  profileDigest: string;
  environmentId?: string;
  inputFile?: string;
  inputDigest?: string;
}
export interface SharedOperationsConfig {
  store: GovernanceStore;
  stateRoot: string;
  workRoot?: string;
  getLocalRepo: (repoId: string) => SharedLocalRepository | null | undefined;
}
type ResultPage = {
  label: string;
  type: string;
  suffix: string;
  sha256: string;
  source: string;
  offset: number;
  total: number;
  nextOffset: number | null;
  chunkSha256: string;
  data: string;
};
/** Native replies on a second machine receive a usable local file, not a receiver-side path. */
export async function materializeSharedResult(options: {
  call: (name: string, args: Args) => Promise<unknown>;
  repoId: string;
  requestId: string;
  checkId: string;
  directory: string;
}) {
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const temp = join(options.directory, '.receiving-' + randomUUID()),
    fd = await open(temp, 'wx', 0o600);
  const hash = createHash('sha256');
  let offset = 0,
    first: ResultPage | undefined,
    closed = false;
  try {
    for (;;) {
      const response = (await options.call('pararepo_shared_result', {
        repoId: options.repoId,
        requestId: options.requestId,
        checkId: options.checkId,
        offset,
      })) as ResultPage;
      if (
        !response ||
        typeof response.data !== 'string' ||
        !Number.isSafeInteger(response.total) ||
        response.total <= 0 ||
        !/^[0-9a-f]{64}$/.test(response.sha256) ||
        !/^\.[a-z0-9]{1,9}$/.test(response.suffix) ||
        response.offset !== offset
      )
        reject('result_invalid', 'The receiver returned an invalid result page.');
      first ??= response;
      if (
        response.sha256 !== first.sha256 ||
        response.total !== first.total ||
        response.source !== first.source ||
        response.suffix !== first.suffix
      )
        reject('result_changed', 'Result identity changed during transfer.');
      const bytes = Buffer.from(response.data, 'base64');
      if (!bytes.length || bytes.length > 1024 * 1024 || digestBytes(bytes) !== response.chunkSha256)
        reject('result_changed', 'The received result page failed its content check.');
      await fd.writeFile(bytes);
      hash.update(bytes);
      offset += bytes.length;
      if (offset > first.total || response.nextOffset !== (offset === first.total ? null : offset))
        reject('result_invalid', 'The receiver returned a discontinuous result page.');
      if (response.nextOffset === null) break;
    }
    if (hash.digest('hex') !== first.sha256)
      reject('result_changed', 'The complete result did not match its sealed evidence.');
    await fd.sync();
    await fd.close();
    closed = true;
    const path = join(options.directory, first.sha256 + first.suffix);
    try {
      await link(temp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const existing = createHash('sha256');
      for await (const part of createReadStream(path)) existing.update(part);
      if (existing.digest('hex') !== first.sha256)
        reject('result_changed', 'The existing local result has different content.');
    }
    return { path, label: first.label, type: first.type, sha256: first.sha256, source: first.source };
  } finally {
    if (!closed) await fd.close();
    await unlink(temp);
  }
}
interface ReceiptIntent {
  repoId: string;
  claim: Claim;
  base: string | null;
  head: string;
  expected: ExpectedVerification;
  evidenceId: string;
}
type ProofIndex = { evidenceId: string; expected: ExpectedVerification; matrixId?: string; revision?: number };
type RemoteResultLink = {
  repoId: string;
  requestId: string;
  checkId: string;
  kind: string;
  label: string;
  sha256: string;
};
type FinalReply = {
  matrixId: string;
  revision: number;
  sources: Record<string, string>;
  summary: string;
  proofs: string[];
  outputs: RemoteResultLink[];
};
const idSchema = { type: 'string', minLength: 1, maxLength: 220 };
const commitSchema = { type: 'string', minLength: 40, maxLength: 64 };
const revisionSchema = { type: 'integer', minimum: 1 };
function operation(
  name: string,
  description: string,
  properties: Record<string, JsonSchema>,
  required: string[],
): RpcOperation {
  return {
    name,
    description,
    access: 'write',
    exposure: 'remote',
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}
const operations: RpcOperation[] = [
  operation(
    'pararepo_shared_finish',
    'Verify the complete accepted repository combination and seal the one native-agent delivery.',
    {
      matrixId: idSchema,
      revision: revisionSchema,
      candidates: { type: 'object', additionalProperties: commitSchema },
    },
    ['matrixId', 'revision'],
  ),
  operation(
    'pararepo_shared_begin',
    'Register a requirement with paired repositories at the single authority.',
    {
      id: idSchema,
      title: { type: 'string', minLength: 1, maxLength: 200 },
      display: taskDisplay,
      goal: { type: 'string', maxLength: 5000 },
      contract: productContract,
      sessionId: idSchema,
      dependencies, outputScopes,
      repoIds: { type: 'array', items: idSchema, minItems: 1, maxItems: 32 },
    },
    ['id', 'title', 'repoIds', 'contract'],
  ),
  operation(
    'pararepo_shared_revise',
    'Revise an open requirement in its original conversation. Keep the registered source and ID.',
    {
      matrixId: idSchema, sessionId: idSchema, revision: {type:'integer',minimum:1},
      reason: {type:'string',minLength:1}, title: {type:'string',minLength:1,maxLength:200},
      display: taskDisplay,
      goal: {type:'string',minLength:1,maxLength:5000}, contract: productContract, dependencies, outputScopes,
    },
    ['matrixId','sessionId','revision','reason'],
  ),
  operation(
    'pararepo_shared_observe',
    'Read back the actual registered target and record an external change for examination.',
    { repoId: idSchema },
    ['repoId'],
  ),
  operation(
    'pararepo_shared_submit',
    'Fetch and independently verify a content-addressed submitted commit before queuing.',
    {
      repoId: idSchema,
      matrixId: idSchema,
      revision: revisionSchema,
      base: { type: ['string', 'null'] },
      candidate: commitSchema,
    },
    ['repoId', 'matrixId', 'revision', 'base', 'candidate'],
  ),
  operation(
    'pararepo_shared_receive',
    'Claim ready work, verify the combined fixed source and publish through the registered target.',
    {
      repoId: idSchema,
      key: idSchema,
    },
    ['repoId', 'key'],
  ),
  operation(
    'pararepo_shared_review_external',
    'Independently verify a currently observed external target before admitting it as a baseline.',
    {
      repoId: idSchema,
      observed: commitSchema,
    },
    ['repoId', 'observed'],
  ),
  {
    ...operation(
      'pararepo_shared_result',
      'Retrieve verified paged user-result bytes by fixed receipt identity.',
      {
        repoId: idSchema,
        requestId: idSchema,
        checkId: idSchema,
        offset: { type: 'integer', minimum: 0 },
      },
      ['repoId', 'requestId', 'checkId'],
    ),
    access: 'read',
  },
];

function reject(code: string, reason: string): never {
  throw new GovernanceError(code, reason);
}
function hash(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
export function sharedTaskOriginPath(stateRoot: string, repoId: string, matrixId: string) {
  return join(stateRoot, 'shared-journals', hash(repoId), hash('start', matrixId, 1) + '.json');
}
function repoIdOf(value: unknown): string {
  if (!safeId(value)) reject('unknown_repo', 'The receiving authority needs a registered repository ID.');
  return value as string;
}
function safeMatrix(m: Matrix) {
  return {
    id: m.id,
    title: m.title,
    ...(m.display && { display: m.display }),
    revision: m.revision,
    repoIds: m.repoIds,
    stage: m.stage,
    acceptedSources: m.acceptedSources,
  };
}
async function loadJson<T>(dir: string, name: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(join(dir, name), 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
function ancestor(cwd: string, a: string, b: string): boolean {
  return gitResult(cwd, ['merge-base', '--is-ancestor', a, b]).status === 0;
}

/** Integrate exact Git objects without writing any user checkout or running its code. */
function combine(cwd: string, base: string | null, claim: Claim): string {
  let result = base;
  for (const request of claim.requests) {
    const member = resolveCommit(cwd, request.candidate);
    if (!result || ancestor(cwd, result, member)) {
      result = member;
      continue;
    }
    if (ancestor(cwd, member, result)) continue;
    const tree = gitResult(cwd, [
      '-c',
      'core.hooksPath=/dev/null',
      'merge-tree',
      '--write-tree',
      ...(!base ? ['--allow-unrelated-histories'] : []),
      result,
      member,
    ]);
    if (tree.status !== 0)
      reject(
        'integration_conflict',
        'The fixed sources need reconciliation. Both submitted sources were preserved.',
      );
    const treeId = tree.stdout.split('\n')[0];
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeId))
      reject('merge_unverified', 'The merge did not produce an exact candidate tree.');
    result = git(cwd, [
      '-c',
      'user.name=Pararepo',
      '-c',
      'user.email=receipt@localhost',
      '-c',
      'commit.gpgSign=false',
      'commit-tree',
      treeId,
      '-p',
      result,
      '-p',
      member,
      '-m',
      'Pararepo integration ' + request.id,
    ]);
  }
  if (!result) reject('source_missing', 'There is no candidate to integrate.');
  return result;
}

export function makeSharedOperations(config: SharedOperationsConfig): {
  operations: RpcOperation[];
  handler: RpcHandler;
} {
  const { store, stateRoot } = config;
  const verifiedTransfers = new Map<string, string>();
  function local(id: string): SharedLocalRepository {
    const repo = config.getLocalRepo(repoIdOf(id));
    if (!repo || repo.binding.repoId !== id)
      reject('unknown_repo', 'The receiving authority has no local registration for this repository.');
    store.getRepo(id);
    return repo;
  }
  function journal(repo: string) {
    return join(stateRoot, 'shared-journals', hash(repo));
  }
  function expected(
    repo: SharedLocalRepository,
    source: string,
    revision: string,
    stage: 'fork' | 'integration',
  ): ExpectedVerification {
    return {
      profileDigest: repo.profileDigest,
      stage,
      context: {
        matrixRevision: revision,
        sourceIds: { [repo.binding.repoId]: source },
        inputDigest: repo.inputDigest ?? digestBytes(''),
        environmentId: repo.environmentId ?? 'shared-receiver-isolated',
      },
    };
  }
  async function verifyNew(repo: SharedLocalRepository, spec: ExpectedVerification, demandDigests?: string[], onStart?: () => void) {
    const result = await runVerification({ ...spec, workspace: repo.cwd, stateRoot, inputFile: repo.inputFile, demandDigests, onStart });
    if (result.status !== 'passed')
      reject(
        'verification_' + result.status,
        'The receiving authority could not verify this candidate. Evidence: ' + result.id,
      );
    return await verifyReceipt(stateRoot, result.id, spec);
  }
  function observed(id: string, record: boolean) {
    const repo = local(id),
      prior = store.getRepo(id);
    const next = observeShared(repo.cwd, repo.binding);
    // Keep an active publication recoverable until git and the authority ledger agree.
    const claimed = store.getOverview().queue.some((q) => q.repoId === id && q.state === 'claimed');
    if (record && !claimed)
      store.observeHead({ repoId: id, head: next.head, expectedObserved: prior.observedHead });
    return {
      repoId: id,
      observedHead: next.head,
      trustedHead: store.getRepo(id).trustedHead,
      observedAt: next.observedAt,
    };
  }
  async function latest(id: string) {
    const current = observed(id, true);
    if (current.observedHead === current.trustedHead) return current;
    if (current.observedHead === null)
      reject('baseline_missing', 'The registered target is missing; the last verified source was preserved.');
    await external({ repoId: id, observed: current.observedHead });
    return observed(id, true);
  }
  const emptySubmission = 'The task candidate is its original starting commit. Check the original checkout for misplaced edits, then submit the intended changes from the private worktree.';
  async function taskBase(repoId: string, matrixId: string): Promise<string | null> {
    const start = await loadJson<{ base: string | null }>(journal(repoId), basename(sharedTaskOriginPath(stateRoot, repoId, matrixId)));
    if (!start) return reject('baseline_changed', 'The original task baseline is unavailable. Reconcile this registration before receiving.');
    return start.base;
  }
  async function submit(a: Args) {
    const id = repoIdOf(a.repoId),
      repo = local(id),
      m = store.getMatrix(a.matrixId as string);
    const candidate = a.candidate as string,
      base = a.base as string | null;
    if (!m.repoIds.includes(id) || m.revision !== a.revision)
      reject('requirement_changed', 'The requirement revision or repository does not match.');
    const requestId = 'peer-' + hash(id, m.id, m.revision, base, candidate);
    let existing;
    try {
      existing = store.getRequest(requestId);
    } catch (e) {
      if ((e as Error).message !== 'unknown request') throw e;
    }
    if (existing?.state === 'accepted')
      return { requestId, state: existing.state, forkEvidence: existing.evidenceId };
    // A clarification changes the contract, while the original worktree keeps its base.
    if (await taskBase(id, m.id) !== base)
      reject('baseline_changed', 'The submitted start does not match the registered requirement baseline.');
    if (candidate === base) {
      // A baseline refresh may have replaced the original request ID before an old receipt was sealed.
      const receipt = store.acceptedRequest(m.id, m.revision, id)?.request;
      if (receipt?.candidate === candidate)
        return { requestId: receipt.id, state: receipt.state, forkEvidence: receipt.evidenceId };
      reject('empty_submission', emptySubmission);
    }
    if (existing) return { requestId, state: existing.state, forkEvidence: existing.evidenceId };
    const actual = await latest(id);
    if (actual.observedHead !== actual.trustedHead)
      reject('baseline_changed', 'The receiving target moved while checking the latest source.');
    fetchCandidate(repo.cwd, repo.binding, { commit: candidate });
    if (base && !ancestor(repo.cwd, base, candidate))
      reject('foreign_candidate', 'Submitted source does not include the registered starting point.');
    store.reportSubmission(m.id, m.revision, id, 'source_fixed', candidate);
    await verifyConsumedInputs({store,home:stateRoot},m.id,{root:repo.cwd,base,repoId:id},candidate);
    const proof = await verifyNew(repo, expected(repo, candidate, m.digest, 'fork'), [m.digest],
      () => store.reportSubmission(m.id, m.revision, id, 'validating'));
    const queue = store.enqueue({
      id: requestId,
      repoId: id,
      matrixId: m.id,
      revision: m.revision,
      base: actual.trustedHead,
      candidate,
      profile: repo.profileDigest,
      evidenceId: proof.id,
    });
    return { requestId: queue.id, state: queue.state, forkEvidence: proof.id };
  }
  function pin(cwd: string, id: string, head: string) {
    const ref = 'refs/pararepo/shared-accepted/' + hash(id) + '/' + head;
    git(cwd, ['update-ref', ref, head]);
  }
  async function finish(repo: SharedLocalRepository, intent: ReceiptIntent, key: string) {
    const { repoId, claim, base, head, evidenceId, expected: spec } = intent;
    if (repo.binding.repoId !== repoId) reject('invalid_journal', 'Inconsistent receiving authority identity.');
    const proof = await verifyReceipt(stateRoot, evidenceId, spec);
    const alreadySealed = claim.requests.every((q) => store.getRequest(q.id).state === 'accepted');
    if (!alreadySealed) {
      try {
        const scopes = store.inputScopes(repoId);
        for (const q of claim.requests) await verifyConsumedInputs({store,home:stateRoot},q.matrixId,{root:repo.cwd,base:q.base,repoId},q.candidate,scopes);
        store.reservePublication({ claimId: claim.claimId, token: claim.token, inputScopes:scopes });
      } catch {
        reject('publication_ineligible', 'Requirement, dependency or baseline changed before publication.');
      }
    }
    // An unrelated or external publication can already include a pending Matrix. Its
    // verification is still required; the real branch need not be written a second time.
    const actual = base === head ? observeShared(repo.cwd, repo.binding) : null;
    if (actual && !alreadySealed && actual.head !== base)
      reject('baseline_changed', 'The source moved before its existing inclusion was confirmed.');
    const result = actual
      ? { head, observedHead: actual.head }
      : publishShared(repo.cwd, repo.binding, { expectedBase: base, candidate: head, receiptId: claim.claimId });
    pin(repo.cwd, repoId, result.head);
    store.recordBatchAcceptance({
      claimId: claim.claimId,
      token: claim.token,
      oldHead: base,
      newHead: head,
      receipts: claim.requests.map((q) => ({
        requestId: q.id,
        candidate: q.candidate,
        acceptedHead: head,
        evidenceId,
      })),
    });
    // Another writer may legitimately advance the branch after this accepted operation.
    const current = store.getRepo(repoId);
    if (current.trustedHead === head && result.observedHead !== current.observedHead)
      store.observeHead({ repoId, head: result.observedHead, expectedObserved: current.observedHead });
    const answer = {
      repoId,
      source: head,
      receiptId: claim.claimId,
      integrationEvidence: proof.id,
      accepted: claim.requests.map((q) => ({ matrixId: q.matrixId, revision: q.revision, requestId: q.id })),
      outputs: proof.checks.flatMap((c) =>
        c.output ? [{ checkId: c.id, label: c.output.label, type: c.output.type, sha256: c.output.sha256 }] : [],
      ),
    };
    for (const q of claim.requests) {
      await putImmutable(
        journal(repoId),
        hash('accepted', q.matrixId, q.revision) + '.proof.json',
        JSON.stringify({ evidenceId, expected: spec }),
      );
      await putImmutable(
        journal(repoId),
        hash('result', q.id) + '.result.json',
        JSON.stringify({ evidenceId, expected: spec }),
      );
    }
    await putImmutable(journal(repoId), key + '.done.json', JSON.stringify(answer));
    return answer;
  }
  async function refreshQueued(repo: SharedLocalRepository, base: string | null) {
    if (!base) return;
    const id = repo.binding.repoId;
    const pending = store
      .getOverview()
      .queue.filter((q) => q.repoId === id && q.state === 'queued' && q.base !== base);
    for (const q of pending) {
      if (q.profile !== repo.profileDigest) continue;
      const m = store.getMatrix(q.matrixId);
      if (m.revision !== q.revision) continue;
      if (await taskBase(id, q.matrixId) === q.candidate) {
        store.withdraw({ requestId: q.id, reason: emptySubmission });
        continue;
      }
      // The fixed fork is unchanged. The combination will be built and checked afresh.
      await verifyReceipt(stateRoot, q.evidenceId, expected(repo, q.candidate, m.digest, 'fork'));
      store.rebaseQueued({
        requestId: q.id,
        expectedBase: q.base,
        newBase: base,
        newId: 'peer-' + hash(q.id, base),
        evidenceId: q.evidenceId,
        profile: q.profile,
      });
    }
  }
  async function receive(a: Args) {
    const id = repoIdOf(a.repoId),
      repo = local(id),
      key = hash(id, a.key),
      dir = journal(id);
    const done = await loadJson(dir, key + '.done.json');
    if (done) return done;
    const aborted = await loadJson<{ reason: string }>(dir, key + '.stopped.json');
    if (aborted) reject('attempt_stopped', aborted.reason);
    let intent = await loadJson<ReceiptIntent>(dir, key + '.intent.json');
    if (!intent) {
      const r = await latest(id);
      if (r.observedHead !== r.trustedHead)
        reject('external_review_required', 'External source awaits verification.');
      await refreshQueued(repo, r.trustedHead);
      const split = await loadJson<{ claimId: string; token: string }>(dir, key + '.split.json');
      if (split)
        store.releaseClaim({
          ...split,
          reason: 'Split the failed batch into independently verifiable requirements.',
        });
      const claim = store.claimNext({
        owner: 'shared:' + id,
        key: split ? key + '-one' : key,
        allowedRepoIds: [id],
        batchLimit: split ? 1 : 8,
      });
      if (!claim) return { repoId: id, state: 'waiting' };
      try {
        const batch = claim.requests;
        if (batch.some((q) => q.base !== r.trustedHead || q.profile !== repo.profileDigest))
          reject('stale_claim', 'The receiver configuration or baseline changed.');
        const revision = batch.length === 1 ? store.getMatrix(batch[0].matrixId).digest
          : hash(batch.map((q) => [q.matrixId, q.revision, store.getMatrix(q.matrixId).digest]));
        for (const q of batch) {
          if (await taskBase(id, q.matrixId) === q.candidate)
            reject('empty_submission', emptySubmission);
          await verifyReceipt(
            stateRoot,
            q.evidenceId,
            expected(repo, q.candidate, store.getMatrix(q.matrixId).digest, 'fork'),
          );
        }
        for (const q of batch) await verifyConsumedInputs({store,home:stateRoot},q.matrixId,{root:repo.cwd,base:q.base,repoId:id},q.candidate);
        const head = combine(repo.cwd, r.trustedHead, claim);
        const spec = expected(repo, head, revision, 'integration'),
          proof = await verifyNew(repo, spec, batch.map(q => store.getMatrix(q.matrixId).digest));
        intent = { repoId: id, claim, base: r.trustedHead, head, expected: spec, evidenceId: proof.id };
        await putImmutable(dir, key + '.intent.json', JSON.stringify(intent));
      } catch (e) {
        if (await loadJson(dir, key + '.intent.json')) throw e;
        const actualFailure =
          e instanceof GovernanceError && ['verification_failed', 'integration_conflict', 'input_contract_changed', 'stale_input', 'empty_submission'].includes(e.code);
        const independent = claim.requests.every((q) =>
          store
            .getMatrix(q.matrixId)
            .dependencies.every((d) => !claim.requests.some((other) => other.matrixId === d.producerId)),
        );
        if (actualFailure && claim.requests.length > 1 && independent) {
          await putImmutable(
            dir,
            key + '.split.json',
            JSON.stringify({ claimId: claim.claimId, token: claim.token }),
          );
          store.releaseClaim({
            claimId: claim.claimId,
            token: claim.token,
            reason: 'Split the failed batch into independently verifiable requirements.',
          });
          return await receive(a);
        }
        store.releaseClaim({
          claimId: claim.claimId,
          token: claim.token,
          reason: 'Reconcile fixed candidate before retry',
        });
        if (actualFailure && claim.requests.length === 1) {
          store.withdraw({
            requestId: claim.requests[0].id,
            reason: e instanceof Error ? e.message : 'Integration requires correction.',
          });
        }
        throw e;
      }
    }
    try {
      return await finish(repo, intent, key);
    } catch (e) {
      // These errors are produced only after reading a remote with no matching proof.
      if (
        e instanceof GovernanceError &&
        [
          'baseline_changed',
          'shared_write_rejected',
          'non_fast_forward',
          'no_source_change',
          'publication_ineligible',
        ].includes(e.code)
      ) {
        store.releaseClaim({ claimId: intent.claim.claimId, token: intent.claim.token, reason: e.code });
        await putImmutable(dir, key + '.stopped.json', JSON.stringify({ reason: e.code }));
      }
      throw e;
    }
  }
  async function external(a: Args) {
    const id = repoIdOf(a.repoId),
      repo = local(id),
      head = a.observed as string;
    if (store.getOverview().queue.some((q) => q.repoId === id && q.state === 'claimed'))
      reject('publication_pending', 'Finish the in-flight publication before validating the external change.');
    const actual = observed(id, true);
    if (actual.observedHead !== head) reject('baseline_changed', 'Remote target changed since it was observed.');
    if (actual.trustedHead === head) return { repoId: id, head, state: 'already_verified' };
    reviewExternal(repo.cwd, repo.binding, { observed: head });
    const spec = expected(repo, head, hash('external', id, actual.trustedHead, head), 'integration');
    const proof = await verifyNew(repo, spec);
    if (observed(id, true).observedHead !== head)
      reject('baseline_changed', 'Remote target changed during external verification.');
    pin(repo.cwd, id, head);
    store.trustObserved({ repoId: id, head, expectedTrusted: actual.trustedHead, evidence: proof.id });
    return { repoId: id, head, state: 'verified', evidenceId: proof.id };
  }
  async function resultBytes(a: Args) {
    const id = repoIdOf(a.repoId),
      requestId = a.requestId as string;
    local(id);
    const index = await loadJson<ProofIndex>(journal(id), hash('result', requestId) + '.result.json');
    if (!index) reject('result_unavailable', 'The result receipt has not finished sealing.');
    if (index.matrixId) {
      const m = store.getMatrix(index.matrixId);
      if (
        !m.delivery ||
        m.revision !== index.revision ||
        !m.delivery.outputs.some((o) => o.reference.startsWith('pararepo-result:' + requestId + '/'))
      )
        reject('result_unavailable', 'The full requirement has not yet sealed this result.');
    } else {
      const request = store.getRequest(requestId);
      if (request.repoId !== id || request.state !== 'accepted')
        reject('result_unavailable', 'No verified result for this request and repository.');
    }
    const receipt = await readReceipt(stateRoot, index.evidenceId);
    const output = receipt.checks.find((c) => c.id === a.checkId)?.output;
    if (!output) reject('result_unavailable', 'The selected check did not deliver a user result.');
    const offset = (a.offset ?? 0) as number;
    const key = hash(index.evidenceId, index.expected, a.checkId);
    const file = await open(output.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      const identity = (value: typeof stat) =>
        [value.dev, value.ino, value.mode, value.size, value.mtimeNs, value.ctimeNs].join(':');
      const stamp = identity(stat);
      const total = Number(stat.size);
      if (!stat.isFile() || !Number.isSafeInteger(total))
        reject('result_changed', 'The verified result is no longer a regular readable file.');
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total)
        reject('invalid_offset', 'Select a valid offset within the verified result.');
      if (offset === 0 || verifiedTransfers.get(key) !== stamp) {
        await verifyReceipt(stateRoot, index.evidenceId, index.expected);
        const hash = createHash('sha256');
        for await (const bytes of file.createReadStream({ start: 0, autoClose: false })) hash.update(bytes);
        if (hash.digest('hex') !== output.sha256)
          reject('result_changed', 'The result bytes no longer match its sealed evidence.');
        verifiedTransfers.delete(key);
        verifiedTransfers.set(key, stamp);
        if (verifiedTransfers.size > 64) verifiedTransfers.delete(verifiedTransfers.keys().next().value!);
      }
      const chunk = Buffer.allocUnsafe(Math.min(total - offset, 1024 * 1024));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      if (bytesRead !== chunk.length || stamp !== identity(await file.stat({ bigint: true })))
        reject('result_changed', 'The result changed during transfer.');
      const next = offset + chunk.length;
      const suffix = extname(output.path).toLowerCase();
      return {
        type: output.type,
        label: output.label,
        sha256: output.sha256,
        source: receipt.context.sourceIds[id],
        suffix: /^\.[a-z0-9]{1,9}$/.test(suffix) ? suffix : '.bin',
        offset,
        total,
        nextOffset: next < total ? next : null,
        chunkSha256: digestBytes(chunk),
        data: chunk.toString('base64'),
      };
    } finally {
      await file.close();
    }
  }
  async function closeRemote(a: Args) {
    const m = store.getMatrix(a.matrixId as string);
    if (m.revision !== a.revision) reject('requirement_changed', 'The requested revision has changed.');
    if (m.target !== 'repo_accepted')
      reject(
        'different_endpoint',
        'This endpoint delivers accepted software, using the fixed scope of each repository.',
      );
    const ids = m.repoIds,
      sources = m.acceptedSources,
      locations: Record<string, string> = Object.create(null);
    if (!ids.length || ids.some((id) => !Object.hasOwn(sources, id)))
      reject('partial_delivery', 'At least one repository still owes its accepted result.');
    const candidates = a.candidates as Record<string, string> | undefined;
    if (candidates && (Object.keys(candidates).length !== ids.length || ids.some(id =>
      !Object.hasOwn(candidates, id) || candidates[id] !== store.acceptedRequest(m.id, m.revision, id)?.request.candidate)))
      reject('unsubmitted_changes', 'A private worktree differs from its accepted candidate. Preserve later commits in a follow-up requirement and reconcile the original worktree before delivery.');
    const dir = join(stateRoot, 'shared-deliveries'),
      name = hash(m.id, m.revision) + '.json';
    let reply = await loadJson<FinalReply>(dir, name);
    if (!reply) {
      for (const id of ids) locations[id] = local(id).cwd;
      const proofs: string[] = [],
        outputs: RemoteResultLink[] = [];
      for (const id of ids) {
        const repo = local(id);
        const accepted = await loadJson<ProofIndex>(
          journal(id),
          hash('accepted', m.id, m.revision) + '.proof.json',
        );
        if (!accepted || accepted.expected.context.sourceIds[id] !== sources[id])
          reject('missing_acceptance', 'A repository has not sealed its accepted source evidence.');
        let receipt = await verifyReceipt(stateRoot, accepted.evidenceId, accepted.expected);
        let spec = accepted.expected;
        if (ids.length > 1) {
          spec = {
            ...expected(repo, sources[id], m.digest, 'integration'),
            profileDigest: accepted.expected.profileDigest,
          };
          spec.context.sourceIds = sources;
          const combined = await runVerification({
            ...spec,
            stateRoot,
            workspace: repo.cwd,
            sources: locations,
            inputFile: repo.inputFile,
          });
          if (combined.status !== 'passed')
            reject(
              'cross_repository_verification_' + combined.status,
              'The exact cross-repository product behaviour did not pass. Evidence: ' + combined.id,
            );
          receipt = await verifyReceipt(stateRoot, combined.id, spec);
        }
        proofs.push(receipt.id);
        const requestId = 'delivery-' + hash(m.id, m.revision, id, receipt.id);
        for (const check of receipt.checks) {
          if (check.output)
            outputs.push({
              repoId: id,
              requestId,
              checkId: check.id,
              kind: check.output.type,
              label: check.output.label,
              sha256: check.output.sha256,
            });
        }
        await putImmutable(
          journal(id),
          hash('result', requestId) + '.result.json',
          JSON.stringify({ evidenceId: receipt.id, expected: spec, matrixId: m.id, revision: m.revision }),
        );
      }
      if (!outputs.length)
        reject('missing_delivery_output', 'The approved profiles have not supplied a directly usable result.');
      reply = {
        matrixId: m.id,
        revision: m.revision,
        sources,
        proofs,
        outputs,
        summary: m.title + '：已在隔离环境验证全部 ' + ids.length + ' 个仓库的固定来源，并生成可领取的成果。',
      };
      try {
        await putImmutable(dir, name, JSON.stringify(reply));
      } catch (e) {
        const winner = await loadJson<FinalReply>(dir, name);
        if (!winner) throw e;
        reply = winner;
      }
    }
    store.closeMatrix({
      matrixId: m.id,
      revision: m.revision,
      delivery: {
        evidenceId: hash(reply.proofs),
        sources: reply.sources,
        summary: reply.summary,
        outputs: reply.outputs.map((o) => ({
          kind: o.kind,
          label: o.label,
          reference: 'pararepo-result:' + o.requestId + '/' + o.checkId,
        })),
      },
    });
    return reply;
  }
  const inFlight = new Map<string, Promise<unknown>>();
  const handler: RpcHandler = async (name, a, ctx) => {
    const op = operations.find((o) => o.name === name);
    if (!op) reject('unknown_operation', 'Unknown shared operation.');
    if (op.access === 'write' && ctx.access !== 'write')
      reject('unauthorised', 'This operation requires an authenticated authority writer.');
    validateInput(op.inputSchema, a);
    if (name === 'pararepo_shared_result') return await resultBytes(a);
    if (name === 'pararepo_shared_revise') {
      const original = store.getMatrix(String(a.matrixId));
      if (!original.sessionId || original.sessionId !== a.sessionId)
        reject('session_mismatch', 'Revise in the original conversation.');
      for (const id of original.repoIds) local(id);
      return store.reviseMatrix({
        id: original.id, expectedRevision: Number(a.revision), reason: String(a.reason),
        ...(a.title !== undefined && { title: String(a.title) }),
        ...(a.display !== undefined && { display: a.display as MatrixDisplay }),
        ...(a.goal !== undefined && { goal: String(a.goal) }),
        ...(a.contract !== undefined && { contract: a.contract as ProductContract }),
        ...(a.dependencies !== undefined && { dependencies: a.dependencies as Dependency[] }),
        ...(a.outputScopes !== undefined && { outputScopes: a.outputScopes as OutputScope[] }),
      });
    }
    if (name === 'pararepo_shared_begin') {
      const ids = [...new Set((a.repoIds as string[]).map(repoIdOf))];
      for (const id of ids) local(id);
      const matrix = store.createMatrix({
        id: a.id as string,
        title: a.title as string,
        display: a.display as MatrixDisplay | undefined,
        contract: a.contract as ProductContract,
        goal: a.goal as string | undefined,
        sessionId: a.sessionId as string | undefined,
        repoIds: ids,
        dependencies: a.dependencies as Dependency[] | undefined,
        outputScopes: a.outputScopes as OutputScope[] | undefined,
      });
      const repositories: { repoId: string; base: string | null }[] = [];
      for (const id of ids) {
        const dir = journal(id),
          filename = basename(sharedTaskOriginPath(stateRoot, id, matrix.id));
        let start = await loadJson<{ base: string | null }>(dir, filename);
        if (!start) {
          const current = await latest(id),
            repo = local(id);
          if (current.observedHead !== current.trustedHead)
            reject('baseline_changed', 'The target changed during discovery.');
          start = { base: current.trustedHead };
          if (start.base) uploadCandidate(repo.cwd, repo.binding, { commit: start.base });
          try {
            await putImmutable(dir, filename, JSON.stringify(start));
          } catch (e) {
            const winner = await loadJson<{ base: string | null }>(dir, filename);
            if (!winner) throw e;
            start = winner;
          }
          store.recordSourceBound(matrix.id,matrix.revision,id,start.base);
        }
        repositories.push({ repoId: id, base: start.base });
      }
      return { matrix: safeMatrix(matrix), repositories };
    }
    if (name === 'pararepo_shared_observe') {
      const id = repoIdOf(a.repoId);
      try {
        return await latest(id);
      } catch (e) {
        if (
          e instanceof GovernanceError &&
          ['verification_failed', 'verification_blocked', 'publication_pending', 'baseline_missing'].includes(
            e.code,
          )
        )
          return { ...observed(id, true), verification: e.code, reason: e.message };
        throw e;
      }
    }
    const key = hash(name, a.repoId, a.key, a.matrixId, a.revision, a.candidate, a.base, a.observed, a.candidates);
    const prior = inFlight.get(key);
    if (prior) return prior;
    const run =
      name === 'pararepo_shared_finish'
        ? closeRemote(a)
        : name === 'pararepo_shared_submit'
          ? submit(a)
          : name === 'pararepo_shared_receive'
            ? receive(a)
            : external(a);
    inFlight.set(key, run);
    try {
      return await run;
    } finally {
      inFlight.delete(key);
    }
  };
  // All messages created by this module and the shared Git adapter are portable;
  // raw git/filesystem errors may include credential-bearing locations or local paths.
  const publicHandler: RpcHandler = async (name, args, context) => {
    try {
      return await handler(name, args, context);
    } catch (error) {
      if (
        error instanceof GovernanceError &&
        !['git_failed', 'git_unavailable', 'invalid_reference', 'concurrent_change'].includes(error.code)
      ) {
        const status = error.code === 'shared_unreachable' ? 503 : error.code === 'unauthorised' ? 403 : 409;
        throw new RpcError(error.code, error.message, status);
      }
      if (
        error instanceof Error &&
        ['unknown request', 'unknown Matrix', 'unknown repository'].includes(error.message)
      ) {
        throw new RpcError(
          'unknown_identity',
          'This identity has not been registered on the receiving authority.',
          404,
        );
      }
      throw error;
    }
  };
  return { operations: [...operations], handler: publicHandler };
}
