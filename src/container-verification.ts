// The controller talks only to a local engine. The check receives a private copy
// of the fixed inputs and a single writable output directory.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { CheckSpec } from './profile.ts';

const exec = promisify(execFile);
export interface ContainerRuntime {
  image: string;
  platform: string;
  engine: string;
  host: string;
  version: string;
}
export async function localContainer(image: string): Promise<ContainerRuntime> {
  if (!/^sha256:[0-9a-f]{64}$/.test(image))
    throw Error('Pin the verification image by its full SHA-256 identity.');
  const engine = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker'].find(existsSync);
  if (!engine) throw Error('Install a local Docker engine for the approved verification image.');
  const host =
    process.env.DOCKER_HOST ||
    (
      await exec(engine, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { timeout: 10000 })
    ).stdout.trim();
  if (!host.startsWith('unix:///')) throw Error('The offline verifier requires a local engine socket.');
  const inspect = async (args: string[]) =>
    (await exec(engine, ['--host', host, ...args], { timeout: 15000 })).stdout.trim();
  const version = await inspect(['version', '--format', '{{.Server.Version}}']);
  const [meta] = JSON.parse(await inspect(['image', 'inspect', image]));
  if (
    meta.Id !== image ||
    meta.Os !== 'linux' ||
    !meta.Architecture ||
    Object.keys(meta.Config?.Volumes ?? {}).length
  )
    throw Error('Use a pinned local Linux verification image without implicit volumes.');
  return { image, platform: 'linux/' + meta.Architecture, engine, host, version };
}

export function containerCommand(
  runtime: ContainerRuntime,
  check: CheckSpec,
  work: string,
  cwd: string,
  fixture: boolean,
  name: string,
) {
  const control = ['--host', runtime.host];
  const out = join(work, 'output');
  if (out.includes(',')) throw Error('The verification scratch path cannot contain a comma.');
  const root = '/work/sources/' + basename(cwd);
  const bootstrap = ['umask 077', 'cd /work', 'tar --no-same-owner -xf -'];
  if (check.pnpmInput) {
    if (check.pnpmInput.nodeVersion)
      bootstrap.push(
        '[ "$(node -p process.versions.node)" = "$PARAREPO_NODE_VERSION" ] || { echo "Wrong verification image Node version" >&2; exit 125; }',
      );
    bootstrap.push(
      '[ "$(pnpm --version)" = "$PARAREPO_PNPM_VERSION" ] || { echo "Wrong verification image pnpm version" >&2; exit 125; }',
    );
  }
  bootstrap.push('cd "$1"', 'shift', 'exec "$@"');
  const entry = check.argv[0] === process.execPath ? '/usr/local/bin/node' : check.argv[0];
  const env = {
    HOME: '/work/home',
    TMPDIR: '/tmp',
    LANG: 'C',
    LC_ALL: 'C',
    TZ: 'UTC',
    CI: 'true',
    PARAREPO_OUTPUT_DIR: '/result',
    PARAREPO_SOURCES_DIR: '/work/sources',
    ...(fixture && { PARAREPO_INPUT_FILE: '/work/input' }),
    ...(check.pnpmInput && {
      PARAREPO_PNPM_VERSION: check.pnpmInput.version,
      PARAREPO_NODE_VERSION: check.pnpmInput.nodeVersion ?? '',
      PARAREPO_PNPM_STORE: '/work/home/pnpm-store',
      npm_config_offline: 'true',
      npm_config_manage_package_manager_versions: 'false',
    }),
    ...(check.offlineNpmDependencies && {
      PARAREPO_NPM_CACHE: '/work/home/npm-cache',
      npm_config_cache: '/work/home/npm-cache',
      npm_config_offline: 'true',
    }),
  };
  const args = [
    ...control,
    'run',
    '--rm',
    '--interactive',
    '--pull=never',
    '--name',
    name,
    '--platform',
    runtime.platform,
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    process.platform === 'linux' && process.getuid?.()
      ? process.getuid() + ':' + process.getgid!()
      : '1000:1000',
    '--pids-limit',
    '768',
    '--cpus',
    '4',
    '--memory',
    '5g',
    '--tmpfs',
    '/work:rw,exec,nosuid,nodev,size=3500m,mode=1777',
    '--tmpfs',
    '/tmp:rw,exec,nosuid,nodev,size=1200m,mode=1777',
    '--mount',
    'type=bind,src=' + out + ',dst=/result',
    ...Object.entries(env).flatMap(([key, value]) => ['--env', key + '=' + value]),
    '--entrypoint',
    '/bin/sh',
    runtime.image,
    '-ec',
    bootstrap.join('; '),
    'verify',
    root,
    entry,
    ...check.argv.slice(1),
  ];
  return [runtime.engine, ...args];
}

export async function containerInvocation(
  runtime: ContainerRuntime,
  check: CheckSpec,
  work: string,
  cwd: string,
  fixture: boolean,
) {
  const name = 'pararepo-check-' + randomUUID();
  const argv = containerCommand(runtime, check, work, cwd, fixture, name);
  const out = join(work, 'output');
  // Parent permissions protect this directory on the host. The isolated
  // workload runs as a non-root UID which may differ from the desktop user's.
  await chmod(out, 0o777);
  const members = ['sources', 'home', ...(fixture ? ['input'] : [])];
  const tarOptions =
    process.platform === 'darwin' ? ['--no-mac-metadata', '--no-xattrs', '--no-acls', '--no-fflags'] : [];
  async function feed(destination: Writable) {
    const tar = spawn('/usr/bin/tar', [...tarOptions, '-cf', '-', '-C', work, ...members], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let diagnostic = '';
    tar.stderr.on('data', (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-2048);
    });
    const completed = new Promise<void>((resolve, reject) => {
      tar.once('error', reject);
      tar.once('close', (code) =>
        code === 0 ? resolve() : reject(Error('Cannot stream fixed inputs: ' + diagnostic)),
      );
    });
    try {
      await Promise.all([completed, pipeline(tar.stdout, destination)]);
    } finally {
      if (tar.exitCode === null && tar.signalCode === null) tar.kill();
    }
  }
  async function cleanup() {
    try {
      await exec(runtime.engine, ['--host', runtime.host, 'rm', '-f', name], { timeout: 15000 });
    } catch (error) {
      if (!String((error as { stderr?: string }).stderr).includes('No such container')) throw error;
    }
  }
  return { argv, feed, cleanup };
}
