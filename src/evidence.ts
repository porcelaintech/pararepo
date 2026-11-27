import {containerInvocation,localContainer,type ContainerRuntime} from './container-verification.ts';
import { materializePnpm, preparePnpm } from './pnpm.ts';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { arch, homedir, platform, release, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { git, gitEnvironment, resolveCommit } from './git.ts';
import { withVerificationCapacity } from './verification-capacity.ts';
import { canonical, digestBytes, loadApprovedProfile, putImmutable, safeId } from './profile.ts';
import type { CheckSpec, OutputKind, Stage } from './profile.ts';

export interface VerificationContext {
  matrixRevision: string;
  sourceIds: Record<string, string>;
  environmentId: string;
  inputDigest: string;
}
export interface ExpectedVerification {
  context: VerificationContext;
  stage: Stage;
  profileDigest: string;
}
export interface VerificationOptions extends ExpectedVerification {
  stateRoot: string;
  workspace: string;
  sources?: Record<string, string>;
  /** Optional dashboard observation for the exact demands using this verifier. */
  demandDigests?: string[];
  onStart?: () => void;
  /** Optional immutable fixture made available as PARAREPO_INPUT_FILE. */
  inputFile?: string;
}
interface Artifact {
  type: OutputKind;
  label: string;
  path: string;
  sha256: string;
}
export interface CheckResult {
  id: string;
  label: string;
  status: 'passed' | 'failed' | 'blocked';
  exitCode: number | null;
  durationMs: number;
  logDigests: string[];
  cacheKey: string;
  failure?: string;
  reusedFrom?: string;
  container?: { image: string; platform: string; engineVersion: string };
  output?: Artifact;
  outputNote?: string;
  metric?: {
    name: string;
    value: number;
    unit: 'ms';
    scope: 'command' | 'application';
    evidenceSha256?: string;
  };
}
export interface VerificationReceipt extends ExpectedVerification {
  id: string;
  status: 'passed' | 'failed' | 'blocked';
  startedAt: string;
  finishedAt: string;
  runnerId: string;
  fixtureVerified: boolean;
  checks: CheckResult[];
  failure?: string;
}
const zero = digestBytes('');
const safeObject = (id: string) => /^[a-f0-9]{64}$/.test(id);
function inside(root: string, name: string): boolean {
  const diff = relative(root, name);
  return diff === '' || (!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep));
}
function verifyContext(expected: ExpectedVerification): void {
  const c = expected.context;
  if (
    !['fork', 'integration', 'artifact'].includes(expected.stage) ||
    !c.matrixRevision ||
    !c.environmentId ||
    !c.inputDigest
  ) {
    throw new Error('Verification needs the stage, requirement revision, environment and input identity.');
  }
  const entries = Object.entries(c.sourceIds);
  if (
    !entries.length ||
    entries.some(([id, commit]) => !safeId(id) || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
  ) {
    throw new Error('Each source must name a repository and a full commit.');
  }
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Read the exact Git tree from raw blobs. This does not execute project checkout filters
// or hooks, copy .git, expose uncommitted work or rely on the caller's current HEAD.
function sourceListing(repo: string, oid: string, paths?: string[]) {
  resolveCommit(repo, oid);
  return git(repo, ['--no-replace-objects', '--literal-pathspecs', 'ls-tree', '-rlz', '--full-tree', oid,
    ...(paths ? ['--', ...paths] : [])]);
}
export async function materializeSource(
  repo: string,
  oid: string,
  target: string,
  scratch: string,
  paths?: string[],
): Promise<void> {
  const raw = sourceListing(repo, oid, paths);
  const entries = raw
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode, type, hash, size] = line.slice(0, tab).trim().split(/\s+/);
      const name = line.slice(tab + 1);
      if (
        tab < 0 ||
        type !== 'blob' ||
        !['100644', '100755', '120000'].includes(mode) ||
        !Number.isSafeInteger(Number(size)) ||
        Number(size) < 0 ||
        !inside(target, resolve(target, name)) ||
        name.includes('\uFFFD') ||
        name.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')
      ) {
        throw new Error('Source needs an additional materializer for ' + name);
      }
      return { mode, name, hash, size: Number(size) };
    });
  await mkdir(target, { recursive: true, mode: 0o700 });
  const batch = join(scratch, 'objects-' + randomUUID());
  const file = await open(batch, 'wx+', 0o600);
  try {
    const proc = spawn('git', ['--no-replace-objects', 'cat-file', '--batch'], {
      cwd: repo,
      env: gitEnvironment(),
      stdio: ['pipe', file.fd, 'pipe'],
    });
    proc.stderr?.resume();
    const done = new Promise<void>((ok, fail) => {
      proc.once('error', fail);
      proc.once('close', (code) =>
        code === 0 ? ok() : fail(new Error('Cannot read the fixed Git objects.')),
      );
    });
    proc.stdin!.on('error', () => {});
    proc.stdin!.end(entries.map((e) => e.hash).join('\n') + (entries.length ? '\n' : ''));
    await done;
    let offset = 0;
    const buffer = Buffer.allocUnsafe(128 * 1024);
    async function take(length: number): Promise<Buffer> {
      const part = await file.read(buffer, 0, length, offset);
      if (part.bytesRead !== length) throw new Error('Incomplete source object.');
      offset += length;
      return buffer.subarray(0, length);
    }
    for (const entry of entries) {
      const header = entry.hash + ' blob ' + entry.size + '\n';
      if ((await take(Buffer.byteLength(header))).toString() !== header)
        throw new Error('Git object identity mismatch.');
      const dest = join(target, entry.name);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1').update('blob ' + entry.size + '\0');
      if (entry.mode === '120000') {
        if (entry.size > 4096) throw new Error('Invalid symlink in source.');
        const bytes = await take(entry.size);
        hash.update(bytes);
        const link = bytes.toString();
        if (isAbsolute(link) || !inside(target, resolve(dirname(dest), link)))
          throw new Error('Source symlink escapes the fixed snapshot: ' + entry.name);
        await symlink(link, dest);
      } else {
        const out = await open(dest, 'wx', entry.mode === '100755' ? 0o700 : 0o600);
        try {
          for (let remaining = entry.size; remaining > 0; ) {
            const bytes = await take(Math.min(remaining, buffer.length));
            if (
              remaining === entry.size &&
              entry.size < 1024 &&
              bytes.toString().startsWith('version https://git-lfs.github.com/spec/v1\n')
            ) {
              throw new Error('Git LFS content must be pinned and materialized: ' + entry.name);
            }
            hash.update(bytes);
            await out.writeFile(bytes);
            remaining -= bytes.length;
          }
        } finally {
          await out.close();
        }
      }
      if (hash.digest('hex') !== entry.hash || (await take(1))[0] !== 10)
        throw new Error('Source bytes differ from their Git identity.');
    }
  } finally {
    await file.close();
    await rm(batch, { force: true });
  }
}
// npm's cache is content-addressed. Only lockfile-selected, hash-verified tarballs enter
// the disposable cache. Neither the user's npmrc, registry credentials nor the rest of
// the host cache is readable by project scripts.
const npmLockfiles = ['npm-shrinkwrap.json', 'package-lock.json'];

export async function seedOfflinePackages(cwd: string, cache: string): Promise<void> {
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const file = npmLockfiles.map((name) => join(cwd, name)).find(existsSync);
  if (!file) {
    const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
    if (
      [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies].some(
        (group) => group && Object.keys(group).length,
      )
    ) {
      throw new Error('Offline npm verification requires a pinned dependency lockfile.');
    }
    return;
  }
  await seedNpmLockfile(file, cache, true);
}

async function seedNpmLockfile(file: string, cache: string, requireAll: boolean): Promise<void> {
  const source = await readFile(file, 'utf8');
  let lock;
  try {
    lock = JSON.parse(source);
  } catch (error) {
    // A repository can contain malformed fixtures unrelated to the selected check.
    if (!requireAll && error instanceof SyntaxError) return;
    throw error;
  }
  const objects = new Map<string, boolean>();
  function collect(entry: unknown) {
    if (!entry || typeof entry !== 'object') return;
    const record = entry as {
      integrity?: string;
      dependencies?: Record<string, unknown>;
      optional?: boolean;
      inBundle?: boolean;
      resolved?: string;
    };
    if (typeof record.integrity === 'string') {
      const required = !record.optional && !record.inBundle && !record.resolved?.startsWith('file:');
      objects.set(record.integrity, Boolean(objects.get(record.integrity)) || required);
    }
    if (record.dependencies) for (const dep of Object.values(record.dependencies)) collect(dep);
  }
  if (lock?.packages) for (const dep of Object.values(lock.packages)) collect(dep);
  else collect(lock);
  const hostCache =
    process.env.PARAREPO_OFFLINE_NPM_CACHE || process.env.npm_config_cache || join(homedir(), '.npm');
  for (const [integrity, required] of objects) {
    let available = false;
    for (const token of integrity.trim().split(/\s+/)) {
      const match = /^(sha512|sha384|sha256|sha1)-([a-zA-Z0-9+/]+=*)$/.exec(token);
      if (!match) continue;
      const bytes = Buffer.from(match[2], 'base64'),
        algorithm = match[1];
      const sizes: Record<string, number> = { sha512: 64, sha384: 48, sha256: 32, sha1: 20 };
      if (bytes.length !== sizes[algorithm]) continue;
      const hex = bytes.toString('hex');
      const suffix = join(
        '_cacache',
        'content-v2',
        algorithm,
        hex.slice(0, 2),
        hex.slice(2, 4),
        hex.slice(4),
      );
      const host = join(hostCache, suffix),
        destination = join(cache, suffix);
      if (existsSync(destination)) {
        available = true;
        continue;
      }
      if (!existsSync(host)) continue;
      const stat = await lstat(host);
      if (!stat.isFile()) continue;
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(host, destination, constants.COPYFILE_FICLONE);
      const hash = createHash(algorithm);
      for await (const chunk of createReadStream(destination)) hash.update(chunk);
      if (hash.digest('hex') !== hex) {
        await rm(destination);
        if (requireAll) throw new Error('A cached npm object does not match the fixed lockfile.');
        continue;
      }
      available = true;
    }
    if (requireAll && !available && required)
      throw new Error(
        'A required dependency from the pinned npm lockfile is not available in the offline cache.',
      );
  }
}

// Scan only the freshly materialized active source, before any project code can run.
export async function verificationNpmEnvironment(
  check: Pick<CheckSpec, 'id' | 'offlineNpmDependencies'>,
  cwd: string,
  home: string,
): Promise<NodeJS.ProcessEnv> {
  if (!check.offlineNpmDependencies && !check.id.startsWith('req.')) return {};
  const cache = join(home, 'npm-cache');
  if (check.offlineNpmDependencies) await seedOfflinePackages(cwd, cache);

  const pending = [cwd];
  while (pending.length) {
    const directory = pending.pop()!;
    const entries = await readdir(directory, { withFileTypes: true });
    if (directory !== cwd || !check.offlineNpmDependencies) {
      const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
      const lock = npmLockfiles.find((name) => files.has(name));
      if (lock && files.has('package.json')) await seedNpmLockfile(join(directory, lock), cache, false);
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
        pending.push(join(directory, entry.name));
      }
    }
  }
  // npm inherits these even if the check copies a subproject to its temporary directory.
  return { PARAREPO_NPM_CACHE: cache, npm_config_cache: cache, npm_config_offline: 'true' };
}

function realpathSyncSafeNpm(executable: string): string[] {
  if (executable !== process.execPath) return [];
  const npm = join(dirname(dirname(executable)), 'lib', 'node_modules', 'npm');
  return existsSync(join(npm, 'bin', 'npm-cli.js')) ? [npm] : [];
}
const isolatedGitDirectories = [
  '/opt/homebrew/opt/git/bin',
  '/usr/local/opt/git/bin',
  '/Library/Developer/CommandLineTools/usr/bin',
];
function macGitDirectory() {
  return platform() === 'darwin'
    ? isolatedGitDirectories.find((dir) => existsSync(join(dir, 'git')))
    : undefined;
}
export function verificationCommand(check: CheckSpec, work: string, state: string, bin: string, packageTool?: string): string[] {
  if (platform() === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const q = (s: string) => JSON.stringify(s);
    const npmTools = realpathSyncSafeNpm(bin);
    // The app ships regular shell launchers alongside Node, outside the npm package directory.
    const executables = npmTools.length ? [bin, join(dirname(bin), 'npm'), join(dirname(bin), 'npx')] : [bin];
    const writable = ['sources', 'temp', 'home', 'output'].map((name) => join(work, name));
    const read = [
      '/usr',
      '/System',
      '/Library/Apple',
      '/opt/homebrew/Cellar',
      '/opt/homebrew/opt',
      '/opt/homebrew/lib',
      '/usr/local/Cellar',
      '/usr/local/opt',
      '/usr/local/lib',
      '/Library/Developer/CommandLineTools/usr/bin',
      '/bin',
      '/sbin',
      work,
      ...npmTools,
      ...(packageTool ? [packageTool] : []),
    ];
    const sb = [
      '(version 1)',
      '(deny default)',
      '(allow process-exec)',
      '(allow process-fork)',
      '(allow signal (target self) (target children))',
      '(allow sysctl-read)',
      '(allow file-read-metadata)',
      '(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom")' +
        ' ' + executables.map((p) => '(literal ' + q(p) + ')').join(' ') + ' ' +
        read.map((p) => '(subpath ' + q(p) + ')').join(' ') +
        ')',
      '(allow file-write* ' +
        writable
          .map((p) => '(require-all (subpath ' + q(p) + ') (require-not (literal ' + q(p) + ')))')
          .join(' ') +
        ' (literal "/dev/null"))',
      '(deny file-read* file-write* (subpath ' + q(state) + '))',
    ].join('\n');
    return ['/usr/bin/sandbox-exec', '-p', sb, bin, ...check.argv.slice(1)];
  }
  const bwrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(existsSync);
  if (platform() === 'linux' && bwrap) {
    const args = [bwrap, '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL'];
    for (const path of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ld.so.cache']) {
      if (existsSync(path)) args.push('--ro-bind', path, path);
    }
    if (!inside('/usr', bin) && !inside('/bin', bin)) args.push('--ro-bind', bin, bin);
    for (const tool of realpathSyncSafeNpm(bin))
      if (!inside('/usr', tool)) args.push('--ro-bind', tool, tool);
    if (packageTool && !inside('/usr', packageTool)) args.push('--ro-bind', packageTool, packageTool);
    args.push('--proc', '/proc', '--dev', '/dev', '--ro-bind', work, work);
    for (const name of ['sources', 'temp', 'home', 'output']) {
      const dir = join(work, name);
      args.push('--bind', dir, dir);
    }
    return [...args, '--chdir', work, '--', bin, ...check.argv.slice(1)];
  }
  throw new Error('A supported isolated runner (macOS sandbox-exec or Linux bubblewrap) is required.');
}
async function command(check: CheckSpec, work: string, state: string, env: NodeJS.ProcessEnv, cwd: string, packageTool?: string, runtime?:ContainerRuntime) {
  const container = runtime ? await containerInvocation(runtime,check,work,cwd,!!env.PARAREPO_INPUT_FILE) : undefined;
  const bin = container ? check.argv[0] : await realpath(check.argv[0]);
  const args = container?.argv ?? verificationCommand(check, work, state, bin, packageTool);
  if (!container && platform() === 'linux') args[args.indexOf('--chdir') + 1] = cwd;
  const start = performance.now();
  const proc = spawn(args[0], args.slice(1), { env:container ? process.env : env, cwd:container ? work : cwd, detached:true, stdio:[container ? 'pipe' : 'ignore','pipe','pipe'] });
  const limit = 1024 * 1024;
  async function capture(stream: NodeJS.ReadableStream) {
    const head: Buffer[] = [], tail: Buffer[] = [];
    let size=0, headSize=0, tailSize=0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size+=chunk.length;
      const take=Math.min(limit/2-headSize,chunk.length);
      if(take){head.push(chunk.subarray(0,take));headSize+=take;}
      if(take<chunk.length){tail.push(chunk.subarray(take));tailSize+=chunk.length-take;}
      while(tailSize>limit/2){
        const excess=tailSize-limit/2, first=tail[0];
        if(first.length<=excess){tail.shift();tailSize-=first.length;}
        else {tail[0]=first.subarray(excess);tailSize-=excess;}
      }
    }
    return Buffer.concat([...head,...(size>limit?[Buffer.from('\n[intermediate output truncated]\n')]:[]),...tail]);
  }
  const stopGroup = () => {
    if (proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {}
    }
  };
  let timedOut = false;
  const timer =
    check.timeoutMs &&
    setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, check.timeoutMs);
  try {
    const close = new Promise<number | null>((ok, fail) => {
      proc.once('error', fail);
      proc.once('exit', stopGroup);
      proc.once('close', ok);
    });
    const [exitCode, stdout, stderr] = await Promise.all([close, capture(proc.stdout), capture(proc.stderr),container?.feed(proc.stdin!)]);
    return { exitCode, timedOut, stdout, stderr, durationMs: performance.now() - start };
  } finally {
    if (timer) clearTimeout(timer);
    stopGroup();
    await container?.cleanup();
  }
}
function bodyOf(receipt: VerificationReceipt) {
  const { id: _id, ...body } = receipt;
  return body;
}
async function saveBlob(state: string, bytes: Buffer, extension = '') {
  const sha256 = digestBytes(bytes);
  const path = await putImmutable(join(state, 'verification', 'blobs'), sha256 + extension, bytes);
  return { path, sha256 };
}
async function verifiedBytes(state: string, digest: string, path?: string) {
  const root = join(state, 'verification', 'blobs');
  const target = path ?? join(root, digest);
  if (!safeObject(digest) || dirname(target) !== root || !basename(target).startsWith(digest))
    throw new Error('Invalid evidence reference.');
  if (digestBytes(await readFile(target)) !== digest)
    throw new Error('Evidence content fingerprint mismatch.');
}
export async function readReceipt(stateRoot: string, id: string): Promise<VerificationReceipt> {
  if (!safeObject(id)) throw new Error('Invalid receipt identifier.');
  const state = await realpath(stateRoot);
  const bytes = await readFile(join(state, 'verification', 'receipts', id + '.json'));
  if (digestBytes(bytes) !== id) throw new Error('Receipt content fingerprint mismatch.');
  return { ...JSON.parse(bytes.toString()), id };
}
async function verifyCheck(state: string, result: CheckResult, check: CheckSpec) {
  if (
    result.id !== check.id ||
    result.status !== 'passed' ||
    result.exitCode !== 0 ||
    result.logDigests.length !== 2
  )
    throw new Error('Check lacks a successful actual exit.');
  for (const digest of result.logDigests) await verifiedBytes(state, digest);
  if (
    check.output &&
    ((!result.output && !check.output.optional) ||
      (result.output && result.output.type !== check.output.type))
  )
    throw new Error('Required deliverable is missing.');
  if (result.output) await verifiedBytes(state, result.output.sha256, result.output.path);
  if (check.metric) {
    const metric = result.metric;
    if (!metric || metric.name !== check.metric.name || !Number.isFinite(metric.value) || metric.value < 0)
      throw new Error('Invalid required measurement.');
    if (check.metric.path) {
      if (metric.scope !== 'application' || !metric.evidenceSha256)
        throw new Error('Missing raw application measurement.');
      await verifiedBytes(state, metric.evidenceSha256);
      const report = JSON.parse(
        await readFile(join(state, 'verification', 'blobs', metric.evidenceSha256), 'utf8'),
      );
      if (report.name !== metric.name || report.unit !== metric.unit || report.value !== metric.value)
        throw new Error('Application timing disagrees with its raw evidence.');
    } else if (metric.scope !== 'command' || metric.value !== result.durationMs)
      throw new Error('Command timing disagrees with the execution.');
  }
}
export async function verifyReceipt(
  stateRoot: string,
  id: string,
  expected: ExpectedVerification,
): Promise<VerificationReceipt> {
  verifyContext(expected);
  const state = await realpath(stateRoot);
  const receipt = await readReceipt(state, id);
  if (
    receipt.profileDigest !== expected.profileDigest ||
    receipt.stage !== expected.stage ||
    canonical(receipt.context) !== canonical(expected.context) ||
    receipt.status !== 'passed'
  ) {
    throw new Error(
      'No passing receipt for the exact requirement, stage, sources, inputs, environment and profile.',
    );
  }
  const profile = await loadApprovedProfile(state, expected.profileDigest);
  const checks = profile.checks.filter((c) => c.stages.includes(expected.stage));
  if (!checks.length || checks.length !== receipt.checks.length)
    throw new Error('Incomplete check coverage.');
  for (let i = 0; i < checks.length; i++) await verifyCheck(state, receipt.checks[i], checks[i]);
  return receipt;
}

async function cached(state: string, key: string, check: CheckSpec) {
  const dir = join(state, 'verification', 'reuse', key);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const id of files.sort()) {
    const prior = await readReceipt(state, id);
    const found = prior.checks.find(
      (c) => c.id === check.id && c.cacheKey === key && !c.reusedFrom && c.status === 'passed',
    );
    if (!found) throw new Error('Reuse index points to a mismatched check.');
    await verifyCheck(state, found, check);
    return { ...found, reusedFrom: id };
  }
}
async function collectFile(directory: Awaited<ReturnType<typeof open>>, out: string, name: string) {
  // The runner can write children, but cannot move or replace the output mount itself.
  const original = await directory.stat(),
    current = await lstat(out);
  if (!current.isDirectory() || original.dev !== current.dev || original.ino !== current.ino)
    throw new Error('Output directory changed.');
  const file = await open(join(out, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0)
      throw new Error('Missing regular output: ' + name);
    return await file.readFile();
  } finally {
    await file.close();
  }
}
function extensionFor(name: string) {
  return /\.(?:[a-z0-9]{1,9})$/i.exec(name)?.[0].toLowerCase() ?? '';
}

export async function runVerification(options: VerificationOptions): Promise<VerificationReceipt> {
  verifyContext(options);
  const profile = await loadApprovedProfile(options.stateRoot, options.profileDigest);
  const state = await realpath(options.stateRoot);
  const workspace = await realpath(options.workspace);
  const context = structuredClone(options.context);
  const stages = profile.checks.filter((c) => c.stages.includes(options.stage));
  const startedAt = new Date().toISOString();
  const gitDirectory = macGitDirectory();
  const gitExecutable = [gitDirectory, '/usr/bin', '/bin'].filter(Boolean)
    .map(dir => join(dir!, 'git')).find(existsSync);
  const gitDigest = gitExecutable ? digestBytes(await readFile(gitExecutable)) : null;
  const runnerId = digestBytes(
    canonical({ policy: 6, host: platform(), arch: arch(), release: release(), runtime: process.version, gitDigest }),
  );
  const results: CheckResult[] = new Array(stages.length);
  let fixtureVerified = false;
  let failure: string | undefined;
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-check-')));
  try {
    if (!stages.length) throw new Error('The approved profile has no checks for this stage.');
    if (inside(workspace, state) || inside(state, scratch))
      throw new Error('Verification evidence and source/work directories must be isolated.');
    const ids = Object.keys(context.sourceIds).sort();
    const sourceMap = options.sources ?? (ids.length === 1 ? { [ids[0]]: workspace } : {});
    if (canonical(Object.keys(sourceMap).sort()) !== canonical(ids))
      throw new Error('Every pinned repository needs its own source location.');
    const sourcePaths: Record<string, string> = {};
    for (const id of ids) sourcePaths[id] = await realpath(sourceMap[id]);
    const active = ids.find((id) => sourcePaths[id] === workspace);
    if (!active) throw new Error('Working directory must be the selected pinned source.');
    const fixture = options.inputFile ? await readFile(options.inputFile) : undefined;
    if (fixture && digestBytes(fixture) !== context.inputDigest)
      throw new Error('Input bytes differ from the declared digest.');
    fixtureVerified = fixture !== undefined || context.inputDigest === zero;
    const pristine = new Map<string, Promise<string>>();
    const npmCaches = new Map<boolean, Promise<NodeJS.ProcessEnv>>();
    const pnpmPlans = new Map<string, ReturnType<typeof preparePnpm>>();
    const pnpmCaches = new Map<string, ReturnType<typeof materializePnpm>>();
    const executableDigests = new Map<string, Promise<string>>();
    const source = (id: string, paths?: string[]) => {
      const key = canonical([id, paths ?? null]);
      let prepared = pristine.get(key);
      if (!prepared) {
        prepared = (async () => {
          const path = join(scratch, 'pristine', digestBytes(key));
          await materializeSource(sourcePaths[id], context.sourceIds[id], path, scratch, paths);
          return path;
        })();
        pristine.set(key, prepared);
      }
      return prepared;
    };
    const prepared = await Promise.all(stages.map(async (check, index) => {
      const base = {
        id: check.id,
        label: check.label,
        durationMs: 0,
        exitCode: null,
        logDigests: [] as string[],
      };
      let cacheKey = '';
      try {
        const runtime = check.containerImage ? await localContainer(check.containerImage) : undefined;
        const executable = check.argv[0];
        let executableDigest = executableDigests.get(executable);
        if (!runtime && !executableDigest) {
          executableDigest = realpath(executable).then(path => readFile(path)).then(digestBytes);
          executableDigests.set(executable, executableDigest);
        }
        const exeDigest = runtime
          ? digestBytes(canonical(['container-v1', runtime.image, runtime.platform, runtime.version, executable]))
          : await executableDigest!;
        let pnpm: Awaited<ReturnType<typeof preparePnpm>> | undefined;
        if (check.pnpmInput) {
          const key = canonical([check.pnpmInput, Boolean(runtime)]);
          let plan = pnpmPlans.get(key);
          if (!plan) {
            const lock = git(workspace, ['show', context.sourceIds[active] + ':pnpm-lock.yaml']) + '\n';
            plan = preparePnpm(check.pnpmInput, lock, Boolean(runtime));
            pnpmPlans.set(key, plan);
          }
          pnpm = await plan;
        }
        if (check.sourceReuse) {
          const { stages: _stages, ...definition } = check;
          const commit = context.sourceIds[active];
          const tree = check.sourceInputs
            ? digestBytes(sourceListing(workspace, commit, check.sourceInputs))
            : git(workspace, ['--no-replace-objects', 'rev-parse', commit + '^{tree}']);
          const sourceExecution = {
            format: 'repository-source-v1',
            active,
            tree,
            inputDigest: context.inputDigest,
            fixturePresent: fixture !== undefined,
            definition,
            runnerId,
            exeDigest,
          };
          cacheKey = digestBytes(canonical(sourceExecution));
        } else {
          cacheKey = digestBytes(canonical({
            context, active, checkId: check.id, profile: options.profileDigest, runnerId, exeDigest,
            pnpmInput: pnpm?.digest,
          }));
        }
        const reused = fixtureVerified && !check.metric ? await cached(state, cacheKey, check) : undefined;
        if (reused) {
          results[index] = reused;
          return null;
        }
        return { check, index, base, cacheKey, runtime, pnpm };
      } catch (error) {
        results[index] = { ...base, status: 'blocked', cacheKey, failure: message(error) };
        return null;
      }
    }));
    const misses = prepared.filter(item => item !== null);
    const npmEnvironment = async (check: CheckSpec, home: string) => {
      if (!check.offlineNpmDependencies && !check.id.startsWith('req.')) return {};
      const locked = Boolean(check.offlineNpmDependencies);
      const template = join(scratch, locked ? 'npm-locked' : 'npm-fixtures');
      let seeded = npmCaches.get(locked);
      if (!seeded) {
        seeded = source(active).then(path => verificationNpmEnvironment(check, path, template));
        npmCaches.set(locked, seeded);
      }
      const prior = await seeded;
      const cache = join(home, 'npm-cache');
      if (prior.PARAREPO_NPM_CACHE && existsSync(prior.PARAREPO_NPM_CACHE)) {
        await cp(prior.PARAREPO_NPM_CACHE, cache, { recursive: true, mode: constants.COPYFILE_FICLONE });
      }
      return { ...prior, PARAREPO_NPM_CACHE: cache, npm_config_cache: cache };
    };
    const pnpmEnvironment = async (plan: Awaited<ReturnType<typeof preparePnpm>>, home: string) => {
      const template = join(scratch, 'pnpm-' + plan.digest);
      let seeded = pnpmCaches.get(plan.digest);
      if (!seeded) {
        seeded = mkdir(template).then(() => materializePnpm(plan, template, process.execPath));
        pnpmCaches.set(plan.digest, seeded);
      }
      const tool = await seeded;
      const store = join(home, 'pnpm-store');
      const preparedStore = join(template, 'pnpm-store');
      if (existsSync(preparedStore)) {
        await cp(preparedStore, store, { recursive: true, mode: constants.COPYFILE_FICLONE });
      }
      if (!tool) return;
      const bin = join(home, 'tools');
      await cp(tool.bin, bin, { recursive: true, verbatimSymlinks: true });
      return { ...tool, bin, store };
    };
    const execute = async ({ check, index, base, cacheKey, runtime, pnpm }: NonNullable<typeof prepared[number]>) => {
      let activeWork: string | undefined;
      try {
        const reused = fixtureVerified && !check.metric ? await cached(state, cacheKey, check) : undefined;
        if (reused) {
          results[index] = reused;
          return;
        }
        const work = await realpath(await mkdtemp(join(scratch, 'run-')));
        activeWork = work;
        const sourcesDir = join(work, 'sources');
        const cwd = join(sourcesDir, active);
        for (const id of check.sourceReuse ? [active] : ids) {
          await cp(await source(id, check.sourceInputs), join(sourcesDir, id), {
            recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
          });
        }
        const out = join(work, 'output'),
          temp = join(work, 'temp'),
          home = join(work, 'home');
        for (const path of [out, temp, home]) await mkdir(path, { mode: 0o700 });
        const tool = pnpm ? await pnpmEnvironment(pnpm, home) : undefined;
        const env: NodeJS.ProcessEnv = {
          // Apple's /usr/bin/git shim may need an Xcode tree outside the isolation policy.
          PATH: [tool?.bin, gitDirectory, '/usr/bin', '/bin', dirname(check.argv[0])].filter(Boolean).join(':'),
          HOME: home,
          TMPDIR: temp,
          OPENSSL_CONF: '/dev/null',
          LANG: 'C',
          LC_ALL: 'C',
          TZ: 'UTC',
          GIT_CONFIG_NOSYSTEM: '1',
          PARAREPO_OUTPUT_DIR: out,
          PARAREPO_SOURCES_DIR: sourcesDir,
          ...(tool && { PARAREPO_PNPM_STORE:tool.store, CI:'true', npm_config_offline:'true', npm_config_manage_package_manager_versions:'false' }),
          ...(await npmEnvironment(check, home)),
        };
        if (fixture) {
          const input = join(work, 'input');
          await writeFile(input, fixture, { mode: 0o400 });
          env.PARAREPO_INPUT_FILE = input;
        }
        const outputDir = await open(out, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const execution = await command(check, work, state, env, cwd, tool?.root, runtime);
          const logs = [];
          for (const bytes of [execution.stdout, execution.stderr])
            logs.push((await saveBlob(state, bytes)).sha256);
          const result: CheckResult = {
            ...base,
            cacheKey,
            logDigests: logs,
            ...(runtime && {container:{image:runtime.image,platform:runtime.platform,engineVersion:runtime.version}}),
            exitCode: execution.exitCode,
            durationMs: execution.durationMs,
            status: execution.timedOut || (runtime && execution.exitCode === 125) ? 'blocked' : execution.exitCode === 0 ? 'passed' : 'failed',
          };
          if (execution.timedOut)
            result.failure = 'The approved execution time limit was reached; no quality conclusion.';
          else if (runtime && execution.exitCode === 125) result.failure = 'Check the pinned verification image and runtime prerequisites in the captured diagnostic.';
          else if (execution.exitCode !== 0) result.failure = 'Check did not exit successfully.';
          if (result.status === 'passed') {
            try {
              if (check.output) {
                try {
                  const bytes = await collectFile(outputDir, out, check.output.path);
                  const blob = await saveBlob(state, bytes, extensionFor(check.output.path));
                  result.output = { ...blob, type: check.output.type, label: check.output.label };
                } catch (error) {
                  if (!check.output.optional || (error as NodeJS.ErrnoException).code !== 'ENOENT')
                    throw error;
                  result.outputNote =
                    'No standalone result from this build; the Matrix needs a project-specific delivery and behavior check.';
                }
              }
              if (check.metric) {
                let value = execution.durationMs;
                let evidenceSha256: string | undefined;
                if (check.metric.path) {
                  const bytes = await collectFile(outputDir, out, check.metric.path);
                  evidenceSha256 = (await saveBlob(state, bytes)).sha256;
                  const report = JSON.parse(bytes.toString());
                  if (
                    report.name !== check.metric.name ||
                    report.unit !== 'ms' ||
                    !Number.isFinite(report.value) ||
                    report.value < 0
                  )
                    throw new Error('Application measurement does not match the profile.');
                  value = report.value;
                }
                result.metric = {
                  name: check.metric.name,
                  unit: 'ms',
                  value,
                  scope: check.metric.path ? 'application' : 'command',
                  ...(evidenceSha256 && { evidenceSha256 }),
                };
              }
            } catch (error) {
              result.status = 'failed';
              result.failure = message(error);
            }
          }
          results[index] = result;
        } finally {
          await outputDir.close();
        }
      } catch (error) {
        results[index] = { ...base, status: 'blocked', cacheKey, failure: message(error) };
      } finally {
        if (activeWork) await rm(activeWork,{recursive:true,force:true});
      }
    };
    const executeMisses = async () => {
      options.onStart?.();
      // Only explicitly independent checks share a slot. Keep arbitrary and timed checks isolated.
      let group: Promise<void>[] = [];
      const drain = async () => {
        const settled = await Promise.allSettled(group);
        group = [];
        const failed = settled.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      };
      for (const item of misses) {
        if (!item.check.sourceReuse || group.length === 2) await drain();
        if (item.check.sourceReuse) group.push(execute(item));
        else await execute(item);
      }
      await drain();
      return seal();
    };
    if (misses.length) {
      const resources = misses.every(item => item.check.sourceReuse) ? [active] : ids;
      return await withVerificationCapacity(state, resources, executeMisses, options.demandDigests);
    }
  } catch (error) {
    failure = message(error);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return seal();

  async function seal(): Promise<VerificationReceipt> {
    const checks = results.filter(Boolean);
    const status =
      failure || checks.some((c) => c.status === 'blocked')
        ? 'blocked'
        : checks.some((c) => c.status === 'failed')
          ? 'failed'
          : 'passed';
    const receipt: VerificationReceipt = {
      id: '',
      status,
      startedAt,
      finishedAt: new Date().toISOString(),
      runnerId,
      fixtureVerified,
      context,
      profileDigest: options.profileDigest,
      stage: options.stage,
      checks,
      ...(failure && { failure }),
    };
    const bytes = canonical(bodyOf(receipt));
    receipt.id = digestBytes(bytes);
    await putImmutable(join(state, 'verification', 'receipts'), receipt.id + '.json', bytes);
    if (fixtureVerified) {
      for (const c of checks.filter((c) => c.status === 'passed' && !c.reusedFrom &&
          !stages.find(check => check.id === c.id)?.metric)) {
        await putImmutable(join(state, 'verification', 'reuse', c.cacheKey), receipt.id, '');
      }
    }
    return receipt;
  }
}

export function comparePerformance(before: VerificationReceipt, after: VerificationReceipt, checkId: string) {
  const a = before.checks.find((c) => c.id === checkId),
    b = after.checks.find((c) => c.id === checkId);
  if (
    before.status !== 'passed' ||
    after.status !== 'passed' ||
    !before.fixtureVerified ||
    !after.fixtureVerified ||
    before.context.inputDigest === zero ||
    before.context.inputDigest !== after.context.inputDigest ||
    before.context.environmentId !== after.context.environmentId ||
    before.stage !== after.stage ||
    before.profileDigest !== after.profileDigest ||
    before.runnerId !== after.runnerId ||
    !a?.metric ||
    !b?.metric ||
    a.metric.scope !== b.metric.scope ||
    a.metric.name !== b.metric.name ||
    a.metric.value <= 0
  ) {
    throw new Error(
      'Performance comparison requires the same verified input, environment, runner, profile and timing boundary.',
    );
  }
  return {
    beforeMs: a.metric.value,
    afterMs: b.metric.value,
    changePercent: (100 * (a.metric.value - b.metric.value)) / a.metric.value,
    environmentId: after.context.environmentId,
    inputDigest: after.context.inputDigest,
  };
}
export function renderDelivery(receipt: VerificationReceipt): string {
  const lines = [`验证环境：${receipt.context.environmentId}。`];
  if (receipt.status === 'passed') lines.push('约定的检查已通过。');
  else lines.push(receipt.status === 'blocked' ? '验证尚待完成。' : '本次验证未通过。');
  if (receipt.failure) lines.push(receipt.failure);
  for (const check of receipt.checks) {
    if (check.output) {
      const label = check.output.label.replace(/[\[\]\\]/g, '');
      lines.push(`[${label}](<${check.output.path.replace(/[<>]/g, (s) => encodeURIComponent(s))}>)`);
    }
    if (check.metric) lines.push(`${check.metric.name}：${check.metric.value.toFixed(1)} ms。`);
    if (check.outputNote) lines.push(check.outputNote);
    if (check.failure) lines.push(check.label + '：' + check.failure);
  }
  return lines.join('\n');
}
