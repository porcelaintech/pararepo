import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from './git.ts';
import { materializeSource } from './evidence.ts';
import type { VerificationReceipt } from './evidence.ts';
import { canonical, digestBytes } from './profile.ts';
import { declaredPublication, observedPublication } from './project-workspace.ts';
import type { AcceptanceReceipt } from './workspaces.ts';

type Target = NonNullable<ReturnType<typeof declaredPublication>>;
type Entry = { path: string; bytes: number; sha256: string };

function inventory(bytes: Buffer) {
  const value = JSON.parse(bytes.toString('utf8'));
  if (typeof value.version !== 'string' || !Array.isArray(value.files) || !value.files.length)
    throw Error('The stable inventory needs a version and a nonempty file list.');
  const entries: Entry[] = [];
  for (const file of value.files) {
    if (
      typeof file.path !== 'string' ||
      /[\\\x00-\x1f]/u.test(file.path) ||
      file.path.split('/').some((s: string) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git') ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    )
      throw Error('Invalid file in the verified stable inventory.');
    entries.push({ path: file.path, bytes: file.bytes, sha256: file.sha256 });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (new Set(entries.map((e) => e.path)).size !== entries.length)
    throw Error('Duplicate stable source file.');
  return { entries, version: value.version, sourceId: digestBytes(canonical(entries)) };
}

async function checkFile(root: string, file: Entry) {
  const path = join(root, file.path);
  if ((await realpath(path)) !== path || !(await lstat(path)).isFile())
    throw Error('Stable source must contain regular files: ' + file.path);
  const bytes = await readFile(path);
  if (bytes.length !== file.bytes || digestBytes(bytes) !== file.sha256)
    throw Error('Stable inventory differs from the fixed source: ' + file.path);
  return path;
}

async function protect(path: string) {
  for (const child of await readdir(path, { withFileTypes: true })) {
    if (child.isDirectory()) await protect(join(path, child.name));
    else await chmod(join(path, child.name), 0o444);
  }
  await chmod(path, 0o555);
}

export async function verifyExternalSnapshot(target: Target, repo: string, commit: string, proof: VerificationReceipt) {
  const source = await prepareSnapshot(target, repo, commit, proof, true);
  const observed = observedPublication(target);
  if (observed.commit !== commit || observed.path !== source)
    throw Error('The declared stable source moved during external verification.');
}

async function prepareSnapshot(target: Target, repo: string, commit: string, proof: VerificationReceipt, existingOnly = false) {
  const output = proof.checks.find(
    (c) => c.id === 'req.stable-source-inventory' && c.status === 'passed',
  )?.output;
  if (!output)
    throw Error(
      'Bind the integration check req.stable-source-inventory returning the project’s version and source files before accepting this snapshot.',
    );
  const bytes = await readFile(output.path);
  if (digestBytes(bytes) !== output.sha256) throw Error('The verified stable inventory changed.');
  const { entries, version, sourceId } = inventory(bytes);
  const bundle = join(target.snapshots, commit),
    source = join(bundle, 'source');
  async function verifyBundle() {
    if ((await realpath(bundle)) !== bundle || (await realpath(source)) !== source)
      throw Error('Invalid immutable snapshot location.');
    const manifest = await readFile(join(bundle, 'SOURCE_MANIFEST.json'));
    const metadata = JSON.parse(await readFile(join(bundle, 'STABLE.json'), 'utf8'));
    const data = JSON.parse(manifest.toString('utf8'));
    if (
      metadata.commit !== commit ||
      metadata.source_root !== source ||
      data.git?.commit !== commit ||
      metadata.source_manifest_sha256 !== digestBytes(manifest) ||
      data.source_id !== sourceId ||
      metadata.source_id !== sourceId ||
      canonical(data.source_files) !== canonical(entries)
    )
      throw Error('The existing immutable snapshot differs from the verified candidate.');
    const expectedPaths = new Set(entries.map((entry) => entry.path));
    async function verifyDirectory(directory: string, prefix: string) {
      for (const child of await readdir(directory, { withFileTypes: true })) {
        const name = prefix + child.name;
        if (child.isDirectory()) await verifyDirectory(join(directory, child.name), name + '/');
        else if (!child.isFile() || !expectedPaths.delete(name))
          throw Error('Unexpected snapshot content: ' + name);
      }
    }
    await verifyDirectory(source, '');
    if (expectedPaths.size) throw Error('Missing files in the existing stable snapshot.');
    const tree = new Map(
      git(repo, ['--no-replace-objects', 'ls-tree', '-rz', commit])
        .split('\0')
        .filter(Boolean)
        .map((row) => {
          const tab = row.indexOf('\t');
          return [row.slice(tab + 1), row.slice(0, tab)] as const;
        }),
    );
    for (const entry of entries) {
      const file = await checkFile(source, entry);
      const object = createHash(commit.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + entry.bytes + '\0')
        .update(await readFile(file))
        .digest('hex');
      const identity = tree.get(entry.path);
      if (identity !== '100644 blob ' + object && identity !== '100755 blob ' + object)
        throw Error('The stable file does not match the fixed Git tree: ' + entry.path);
    }
  }
  if (
    await lstat(bundle).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    })
  ) {
    await verifyBundle();
    return source;
  }
  if (existingOnly) throw Error('The external stable snapshot is missing.');
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-snapshot-')));
  const staging = await mkdtemp(join(target.snapshots, '.pararepo-preparing-'));
  try {
    const fixed = join(scratch, 'fixed');
    await materializeSource(repo, commit, fixed, scratch);
    for (const entry of entries) {
      const path = await checkFile(fixed, entry);
      const destination = join(staging, 'source', entry.path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(path, destination);
    }
    const previous = dirname(observedPublication(target).path);
    const priorManifest = JSON.parse(await readFile(join(previous, 'SOURCE_MANIFEST.json'), 'utf8'));
    const priorStable = JSON.parse(await readFile(join(previous, 'STABLE.json'), 'utf8'));
    const common = { schema_version: 1, version, source_id: sourceId, created_at: new Date().toISOString() };
    const manifest =
      JSON.stringify(
        { ...common, kind: priorManifest.kind, git: { commit, dirty: false }, source_files: entries },
        null,
        2,
      ) + '\n';
    await writeFile(join(staging, 'SOURCE_MANIFEST.json'), manifest);
    await writeFile(
      join(staging, 'STABLE.json'),
      JSON.stringify(
        {
          ...common,
          kind: priorStable.kind,
          commit,
          source_root: source,
          source_manifest_sha256: digestBytes(manifest),
          acceptance: {
            kind: 'pararepo_integration',
            evidence_id: proof.id,
            matrix_sha256: proof.context.matrixRevision,
          },
          formal_release_accepted: false,
          product_version_assignment: 'not_performed',
        },
        null,
        2,
      ) + '\n',
    );
    await protect(staging);
    try {
      await rename(staging, bundle);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    await verifyBundle();
    return source;
  } finally {
    await rm(scratch, { recursive: true, force: true });
    // A staging directory surviving an interrupted freeze is retained for reconciliation.
  }
}

// Execution is serialized by the repository operation gate. The declared
// publication lock also excludes existing publishers that use the registry.
export async function withSnapshotPublication(
  repo: string,
  targetRef: string,
  base: string | null,
  head: string,
  receiptId: string,
  proof: VerificationReceipt,
  publish: (switchSnapshot?: () => Promise<void>) => Promise<AcceptanceReceipt>,
) {
  const target = declaredPublication(repo, targetRef);
  if (!target) return publish();
  const before = observedPublication(target);
  if (before.commit !== base && before.commit !== head)
    throw Error('The declared stable source moved. Reconcile its actual commit.');
  const source = await prepareSnapshot(target, repo, head, proof);
  const path = join(target.governance, 'locks', 'publication.lock');
  if ((await realpath(dirname(path))) !== dirname(path)) throw Error('Invalid publication lock directory.');
  const token = randomUUID();
  const owner = {
    schema_version: 2,
    name: 'publication',
    path,
    token,
    registry_id: target.registryId,
    hostname: hostname(),
    pid: process.pid,
    owner: 'pararepo:' + receiptId,
    adapter: 'pararepo-snapshot-v1',
  };
  function lock(operation: 'acquire' | 'release') {
    execFileSync(
      '/usr/bin/perl',
      [fileURLToPath(new URL('./snapshot-lock.pl', import.meta.url)), operation],
      { input: JSON.stringify(owner), env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}, stdio: ['pipe', 'pipe', 'pipe'] },
    );
  }
  lock('acquire');
  try {
    const observed = observedPublication(target);
    if (observed.commit !== base && observed.commit !== head)
      throw Error('The declared stable source moved. Reconcile its actual commit.');
    if (observed.commit === base && observed.path !== before.path)
      throw Error('The stable snapshot changed while preparing the candidate.');
    return await publish(async () => {
      const now = observedPublication(target);
      if (now.commit === head && now.path === source) return;
      if (now.commit !== base || JSON.parse(await readFile(join(path, 'owner.json'), 'utf8')).token !== token)
        throw Error('The stable source or its publication owner changed.');
      const next = join(dirname(target.entry), '.pararepo-current-' + randomUUID());
      await symlink(source, next);
      try {
        await rename(next, target.entry);
      } finally {
        await rm(next, { force: true });
      }
      if (observedPublication(target).commit !== head) throw Error('Stable snapshot readback did not match.');
    });
  } finally {
    lock('release');
  }
}
