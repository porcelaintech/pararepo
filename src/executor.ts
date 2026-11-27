import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

export type CommandResult = { exitCode: number; stdout: string; stderr: string; truncated: boolean };
const maxOutput = 200_000;

function literal(path: string): string {
  if (/[\x00-\x1f]/.test(path)) throw new Error('Invalid task path');
  return JSON.stringify(path);
}
function runtimeRoots() {
  return [
    '/bin',
    '/usr',
    '/lib',
    '/lib64',
    '/sbin',
    '/System',
    '/Library/Apple',
    '/opt/homebrew/bin',
    '/opt/homebrew/opt',
    '/opt/homebrew/Cellar',
    '/opt/homebrew/lib',
    dirname(realpathSync(process.execPath)),
    '/nix/store',
  ].filter(existsSync);
}

/** The caller must resolve a registered task worktree. The command cannot write the common Git database. */
export async function runTaskCommand(options: {
  workspace: string;
  argv: string[];
  timeoutMs?: number;
}): Promise<CommandResult> {
  const root = realpathSync(options.workspace),
    argv = options.argv;
  if (
    !Array.isArray(argv) ||
    !argv.length ||
    argv.length > 128 ||
    argv.some((x) => typeof x !== 'string' || x.includes('\0'))
  )
    throw new Error('Expected a command and its arguments');
  if (!existsSync(join(root, '.git'))) throw new Error('Task worktree is missing');
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-run-')));
  const env = {
    PATH: dirname(process.execPath) + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    TMPDIR: scratch,
    HOME: scratch,
    LANG: 'en_US.UTF-8',
  };
  const gitMarker = join(root, '.git');
  try {
    let launcher: string, args: string[];
    if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
      const read = runtimeRoots()
        .map((p) => '(subpath ' + literal(p) + ')')
        .join(' ');
      const profile =
        '(version 1)(deny default)(allow process-fork)(allow process-exec)(allow signal (target self))(allow sysctl-read)(allow file-read-metadata)(allow file-read* (literal "/") ' +
        read +
        ' (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (subpath ' +
        literal(root) +
        ') (subpath ' +
        literal(scratch) +
        '))(allow file-write* (subpath ' +
        literal(root) +
        ') (subpath ' +
        literal(scratch) +
        ') (literal "/dev/null"))(deny file-write* (subpath ' +
        literal(gitMarker) +
        ') (literal ' +
        literal(root) +
        '))';
      launcher = '/usr/bin/sandbox-exec';
      args = ['-p', profile, ...argv];
    } else if (process.platform === 'linux' && existsSync('/usr/bin/bwrap')) {
      launcher = '/usr/bin/bwrap';
      // The Git worktree marker and system tools are read-only. No inherited home or network.
      args = ['--unshare-all', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev'];
      for (const path of runtimeRoots()) args.push('--ro-bind', path, path);
      args.push(
        '--bind',
        root,
        root,
        '--ro-bind',
        gitMarker,
        gitMarker,
        '--bind',
        scratch,
        scratch,
        '--chdir',
        root,
        '--',
        ...argv,
      );
    } else throw new Error('This host has no supported isolated command executor');
    return await new Promise<CommandResult>((done, reject) => {
      const p = spawn(launcher, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let stdout = '',
        stderr = '',
        truncated = false;
      const collect = (old: string, chunk: Buffer) => {
        const next = old + chunk.toString();
        if (next.length > maxOutput) truncated = true;
        return next.slice(0, maxOutput);
      };
      p.stdout.on('data', (b) => {
        stdout = collect(stdout, b);
      });
      p.stderr.on('data', (b) => {
        stderr = collect(stderr, b);
      });
      const stop = () => {
        if (p.pid)
          try {
            process.kill(-p.pid, 'SIGKILL');
          } catch {}
      };
      const timer = setTimeout(stop, Math.min(600_000, Math.max(1, options.timeoutMs ?? 120_000)));
      p.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        stop();
        done({ exitCode: code ?? -1, stdout, stderr, truncated });
      });
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
