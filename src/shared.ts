import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { GovernanceError, git, gitEnvironment, gitResult, resolveCommit, validateTargetRef } from './git.ts';

/**
 * Credentials stay in Git's normal authenticated transport. The receiver supplies this
 * binding from its local registry; a network caller may only request work by repoId.
 */
export interface SharedBinding {
  repoId: string;
  authorityId: string;
  remote: string;
  targetRef: string;
}

export interface SharedObservation {
  head: string | null;
  observedAt: string;
}

export interface SharedPublication {
  head: string;
  observedHead: string | null;
  receiptId: string;
  recovered: boolean;
}

const namespace = 'refs/pararepo/shared-v1';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

function reject(code: string, message: string): never {
  throw new GovernanceError(code, message);
}

function identity(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/u.test(value)) {
    reject('invalid_binding', 'A stable ' + label + ' is required.');
  }
  return value;
}

function checkedOid(cwd: string, value: string): string {
  const pattern =
    git(cwd, ['rev-parse', '--show-object-format']) === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;
  if (typeof value !== 'string' || !pattern.test(value) || /^0+$/.test(value))
    reject('invalid_commit', 'Expected a full Git object identity.');
  return value;
}

function targetTransport(cwd: string, binding: SharedBinding) {
  identity(binding.repoId, 'repo ID');
  identity(binding.authorityId, 'authority ID');
  validateTargetRef(cwd, binding.targetRef);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(binding.remote)) {
    reject('invalid_binding', 'Shared access needs a configured remote name.');
  }
  // Do not let implicit push mirrors, multiple push destinations or executable transport
  // helpers inherit authority from a verified fetch URL.
  function url(push: boolean): string {
    const result = gitResult(cwd, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', binding.remote]);
    if (result.status !== 0) reject('unknown_remote', 'The registered Git remote is unavailable locally.');
    const lines = result.stdout.replace(/\r?\n$/, '').split('\n');
    if (lines.length !== 1 || !lines[0] || /[\x00-\x1f\x7f]/u.test(lines[0]) || lines[0].startsWith('-')) {
      reject('invalid_binding', 'A shared receiver requires a single Git destination.');
    }
    return lines[0];
  }
  return { fetchUrl: url(false), pushUrl: url(true) };
}

const transportOptions = [
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.file.allow=always',
  '-c',
  'protocol.https.allow=always',
  '-c',
  'protocol.ssh.allow=always',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'push.followTags=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
];

function transfer(cwd: string, args: string[], timeout = 60_000): { ok: boolean; out: string } {
  const result = spawnSync('git', [...transportOptions, ...args], {
    cwd,
    env: gitEnvironment(),
    timeout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
  });
  // A Git error can echo credential-bearing URLs. Keep that data outside API/domain errors.
  return { ok: !result.error && result.status === 0, out: result.stdout?.trimEnd() ?? '' };
}

function listRefs(cwd: string, url: string, refs: string[]): Map<string, string> {
  const result = transfer(cwd, ['ls-remote', '--refs', '--', url, ...refs], 25_000);
  if (!result.ok)
    reject(
      'shared_unreachable',
      'Could not verify the authorised Git target. The last trusted baseline is unchanged.',
    );
  const map = new Map<string, string>();
  for (const line of result.out.split('\n')) {
    if (!line) continue;
    const [oid, name] = line.split('\t');
    if (refs.includes(name)) map.set(name, checkedOid(cwd, oid));
  }
  return map;
}

function marker(binding: SharedBinding) {
  const text =
    JSON.stringify({
      schema: 1,
      authority: binding.authorityId,
      repo: binding.repoId,
      target: binding.targetRef,
    }) + '\n';
  return { ref: namespace + '/authorities/' + digest(binding.targetRef), content: text, key: digest(text) };
}

/**
 * Called after pairing a machine to an authority. Read the public registration for
 * this exact branch; it cannot choose a different receiver or local filesystem path.
 */
export function discoverSharedBinding(
  cwd: string,
  input: { remote: string; targetRef: string; authorityId: string },
): SharedBinding | null {
  const probe: SharedBinding = {
    remote: input.remote,
    targetRef: input.targetRef,
    authorityId: input.authorityId,
    repoId: 'discovery',
  };
  const targets = targetTransport(cwd, probe);
  const locator = marker(probe).ref;
  const advertised = listRefs(cwd, targets.fetchUrl, [locator]).get(locator);
  if (!advertised) return null;
  const tmp = 'refs/pararepo/transfer-staging/' + randomUUID();
  try {
    const result = transfer(cwd, [
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--',
      targets.fetchUrl,
      locator + ':' + tmp,
    ]);
    if (!result.ok) reject('source_transfer_pending', 'Could not read the shared repo registration.');
    if (
      git(cwd, ['rev-parse', '--verify', tmp]) !== advertised ||
      git(cwd, ['cat-file', '-t', advertised]) !== 'blob' ||
      Number(git(cwd, ['cat-file', '-s', advertised])) > 8192
    ) {
      reject('shared_identity_mismatch', 'The remote registration is not a stable Pararepo repo identity.');
    }
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(git(cwd, ['cat-file', 'blob', advertised]));
    } catch {
      reject('shared_identity_mismatch', 'The remote registration data is not readable.');
    }
    if (
      !value ||
      value.schema !== 1 ||
      value.authority !== input.authorityId ||
      value.target !== input.targetRef ||
      typeof value.repo !== 'string'
    ) {
      reject(
        'shared_identity_mismatch',
        'This branch is registered with a different authority or identity format.',
      );
    }
    const binding = { ...probe, repoId: value.repo };
    verifiedTargets(cwd, binding);
    return binding;
  } finally {
    gitResult(cwd, ['update-ref', '-d', tmp]);
  }
}

function blobOid(cwd: string, content: string, write = false): string {
  return git(cwd, ['hash-object', ...(write ? ['-w'] : []), '--stdin'], content).trim();
}

function verifiedTargets(cwd: string, binding: SharedBinding) {
  const targets = targetTransport(cwd, binding);
  const m = marker(binding);
  const expected = blobOid(cwd, m.content);
  for (const url of new Set([targets.fetchUrl, targets.pushUrl])) {
    if (listRefs(cwd, url, [m.ref]).get(m.ref) !== expected) {
      reject(
        'shared_identity_mismatch',
        'The remote does not attest the registered repo, authority and target branch.',
      );
    }
  }
  return targets;
}

function installImmutable(cwd: string, url: string, ref: string, oid: string) {
  const existing = listRefs(cwd, url, [ref]).get(ref);
  if (existing === oid) return;
  if (existing)
    reject('shared_ref_conflict', 'The existing immutable Git reference belongs to different content.');
  const pushed = transfer(cwd, [
    'push',
    '--porcelain',
    '--force-with-lease=' + ref + ':',
    '--',
    url,
    oid + ':' + ref,
  ]);
  const actual = listRefs(cwd, url, [ref]).get(ref);
  if (actual === oid) return;
  if (actual) reject('shared_ref_conflict', 'A competing registration or different content owns this reference.');
  reject(
    'shared_write_rejected',
    pushed.ok
      ? 'The new reference could not be confirmed.'
      : 'The Git target did not authorise this registration or transfer.',
  );
}

/** Register once on the designated authority, without changing the user's branch. */
export function registerShared(cwd: string, binding: SharedBinding): SharedObservation {
  const { fetchUrl, pushUrl } = targetTransport(cwd, binding);
  const m = marker(binding);
  const expected = blobOid(cwd, m.content, true);
  // New registrations use a single destination. A deliberately split fetch/push URL is
  // safe once both endpoints attest the existing immutable marker.
  if (fetchUrl !== pushUrl) return joinShared(cwd, binding);
  installImmutable(cwd, pushUrl, m.ref, expected);
  return observeShared(cwd, binding);
}

export function joinShared(cwd: string, binding: SharedBinding): SharedObservation {
  return observeShared(cwd, binding);
}

/** Observation never marks the inspected head trusted. */
export function observeShared(cwd: string, binding: SharedBinding): SharedObservation {
  const { fetchUrl } = verifiedTargets(cwd, binding);
  return {
    head: listRefs(cwd, fetchUrl, [binding.targetRef]).get(binding.targetRef) ?? null,
    observedAt: new Date().toISOString(),
  };
}

function candidateRef(binding: SharedBinding, commit: string) {
  return namespace + '/candidates/' + marker(binding).key + '/' + commit;
}

/** The agent pushes only a content-addressed candidate, never the target branch. */
export function uploadCandidate(cwd: string, binding: SharedBinding, input: { commit: string }) {
  const commit = resolveCommit(cwd, input.commit);
  const { fetchUrl, pushUrl } = verifiedTargets(cwd, binding);
  const ref = candidateRef(binding, commit);
  installImmutable(cwd, pushUrl, ref, commit);
  if (fetchUrl !== pushUrl && listRefs(cwd, fetchUrl, [ref]).get(ref) !== commit) {
    reject('shared_visibility_pending', 'The uploaded source is not yet visible from the receiving endpoint.');
  }
  return { commit, ref };
}

function fetchExact(cwd: string, url: string, ref: string, expected: string, archiveRef: string) {
  // A unique temporary ref keeps fetched objects reachable even if the source moves.
  const tmp = 'refs/pararepo/transfer-staging/' + randomUUID();
  try {
    const fetched = transfer(cwd, [
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--',
      url,
      ref + ':' + tmp,
    ]);
    if (!fetched.ok)
      reject('source_transfer_pending', 'The fixed Git source could not be fetched from the receiving endpoint.');
    const actual = git(cwd, ['rev-parse', '--verify', tmp]).trim();
    if (actual !== expected)
      reject('source_changed', 'Fetched source differs from the fixed source. Reread the observed target.');
    resolveCommit(cwd, actual);
    const current = gitResult(cwd, ['show-ref', '--verify', '--hash', archiveRef]);
    if (current.status !== 0) {
      const write = gitResult(cwd, ['update-ref', archiveRef, actual, '0'.repeat(actual.length)]);
      if (write.status !== 0 && gitResult(cwd, ['rev-parse', '--verify', archiveRef]).stdout.trim() !== actual) {
        reject('source_pin_conflict', 'Could not preserve the fixed source for verification.');
      }
    } else if (current.stdout.trim() !== actual) {
      reject('source_pin_conflict', 'A local preserved reference contains different content.');
    }
    return { commit: actual, ref: archiveRef };
  } finally {
    gitResult(cwd, ['update-ref', '-d', tmp]);
  }
}

export function fetchCandidate(cwd: string, binding: SharedBinding, input: { commit: string }) {
  const commit = checkedOid(cwd, input.commit);
  const { fetchUrl } = verifiedTargets(cwd, binding);
  const ref = candidateRef(binding, commit);
  return fetchExact(
    cwd,
    fetchUrl,
    ref,
    commit,
    'refs/pararepo/shared-cache/' + marker(binding).key + '/candidates/' + commit,
  );
}

export function reviewExternal(cwd: string, binding: SharedBinding, input: { observed: string }) {
  const commit = checkedOid(cwd, input.observed);
  const { fetchUrl } = verifiedTargets(cwd, binding);
  return fetchExact(
    cwd,
    fetchUrl,
    binding.targetRef,
    commit,
    'refs/pararepo/shared-cache/' + marker(binding).key + '/external/' + commit,
  );
}

/** Only for a receiving authority after verification has passed on this exact source. */
export function publishShared(
  cwd: string,
  binding: SharedBinding,
  input: {
    expectedBase: string | null;
    candidate: string;
    receiptId: string;
  },
): SharedPublication {
  const receiptId = identity(input.receiptId, 'receipt ID');
  const head = resolveCommit(cwd, input.candidate);
  const base = input.expectedBase === null ? null : resolveCommit(cwd, input.expectedBase);
  if (base && gitResult(cwd, ['merge-base', '--is-ancestor', base, head]).status !== 0) {
    reject('non_fast_forward', 'The accepted candidate must preserve the expected target history.');
  }
  const { fetchUrl, pushUrl } = verifiedTargets(cwd, binding);
  const authority = marker(binding);
  const receiptRef = namespace + '/receipts/' + authority.key + '/' + digest(receiptId);
  const receipt = blobOid(
    cwd,
    JSON.stringify({ schema: 1, binding: authority.key, receipt: receiptId, base, head }) + '\n',
    true,
  );
  function inspect(url: string) {
    const refs = listRefs(cwd, url, [receiptRef, binding.targetRef]);
    const proof = refs.get(receiptRef);
    if (proof && proof !== receipt)
      reject('receipt_conflict', 'This operation ID was already bound to different inputs.');
    return { proof, observedHead: refs.get(binding.targetRef) ?? null };
  }
  const before = inspect(pushUrl);
  if (before.proof === receipt) {
    const readback = fetchUrl === pushUrl ? before : inspect(fetchUrl);
    if (!readback.proof)
      reject('shared_visibility_pending', 'Publication exists but the read endpoint has not yet confirmed it.');
    return { head, observedHead: readback.observedHead, receiptId, recovered: true };
  }
  if (before.observedHead !== base)
    reject('baseline_changed', 'The actual target advanced. Reconcile the new source before publishing.');
  if (base === head)
    reject(
      'no_source_change',
      'The target already contains this exact candidate without a matching publication record.',
    );
  const pushed = transfer(cwd, [
    'push',
    '--atomic',
    '--porcelain',
    '--force-with-lease=' + binding.targetRef + ':' + (base ?? ''),
    '--force-with-lease=' + receiptRef + ':',
    '--',
    pushUrl,
    head + ':' + binding.targetRef,
    receipt + ':' + receiptRef,
  ]);
  const after = inspect(pushUrl);
  if (!after.proof) {
    if (after.observedHead !== base)
      reject('baseline_changed', 'A different target change won; reconcile it before publishing.');
    reject(
      'shared_write_rejected',
      'The authorised Git operation could not be confirmed. Branch policy or atomic-push support may require attention.',
    );
  }
  const readback = fetchUrl === pushUrl ? after : inspect(fetchUrl);
  if (!readback.proof)
    reject('shared_visibility_pending', 'The read endpoint has not confirmed the publication yet.');
  return { head, observedHead: readback.observedHead, receiptId, recovered: !pushed.ok };
}
