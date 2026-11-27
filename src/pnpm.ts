import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { canonical, digestBytes } from './profile.ts';

export interface PnpmInput {
  version: string;
  nodeVersion?: string;
}

// Only import the version-10 registry index format. pnpm itself interprets the
// workspace, patches and dependency graph during the frozen offline install.
function packages(lock: string) {
  if (!/^lockfileVersion: ['"]?9\.0['"]?\s*$/m.test(lock))
    throw Error('Prepare an approved profile for this pnpm lockfile version.');
  const section = /^packages:\s*$\n([\s\S]*?)(?=^[^\s#]|(?![\s\S]))/m.exec(lock);
  if (!section) {
    if (/^packages:\s*\{\}\s*$/m.test(lock) || !/^packages:/m.test(lock)) return [];
    throw Error('Prepare an approved dependency input for this pnpm lockfile.');
  }
  const rows = section[1].split(/^  (?=\S)/m).slice(1);
  return rows.map((row) => {
    const first = row
      .slice(0, row.indexOf('\n'))
      .replace(/:\s*$/, '')
      .replace(/^'(.+)'$/, '$1');
    if (!/^(?:@[\w.-]+\/)?[\w.-]+@[\w.+-]+$/.test(first))
      throw Error('The pnpm lock contains a package that requires a dedicated dependency input.');
    const integrity = /^    resolution:\s*\{[^}\n]*\bintegrity:\s*(sha512-[A-Za-z\d+/]{86}==)[,}]/m.exec(
      row,
    )?.[1];
    if (!integrity) throw Error('A pinned registry integrity is required for ' + first);
    const hex = Buffer.from(integrity.slice(7), 'base64').toString('hex').slice(0, 64);
    return {
      id: first,
      index: join('index', hex.slice(0, 2), hex.slice(2) + '-' + first.replace('/', '+') + '.json'),
    };
  });
}

function installedPnpm() {
  const paths = [
    ...(process.env.PATH ?? '').split(delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
  for (const path of paths.filter(isAbsolute)) {
    const executable = join(path, 'pnpm');
    if (!existsSync(executable)) continue;
    const cli = realpathSync(executable);
    const root = dirname(dirname(cli));
    if (basename(cli) !== 'pnpm.cjs' || !existsSync(join(root, 'dist/pnpm.cjs'))) continue;
    return { cli, root };
  }
  throw Error('Install an offline-capable pnpm CLI for this repository.');
}

export function installedPnpmVersion() {
  try {
    return JSON.parse(readFileSync(join(installedPnpm().root, 'package.json'), 'utf8')).version as string;
  } catch {
    return '';
  }
}

async function regular(path: string) {
  if (!(await lstat(path)).isFile() || (await realpath(path)) !== path)
    throw Error('Dependency input must resolve to a regular file in the approved store.');
  return readFile(path);
}

export async function preparePnpm(input: PnpmInput, lock: string, inContainer = false) {
  if (!inContainer && input.nodeVersion && input.nodeVersion !== process.versions.node)
    throw Error(
      'This repository requires Node ' + input.nodeVersion + '. Select the matching verification runtime.',
    );
  if (!/^10\.\d+\.\d+$/.test(input.version))
    throw Error('This offline pnpm store adapter supports version 10.');
  const tool = inContainer ? undefined : installedPnpm();
  if (tool && JSON.parse(await readFile(join(tool.root, 'package.json'), 'utf8')).version !== input.version)
    throw Error('Install the locked package manager pnpm ' + input.version + '.');
  const defaultRoot =
    platform() === 'darwin'
      ? join(homedir(), 'Library/pnpm')
      : join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'pnpm');
  const store = process.env.PARAREPO_OFFLINE_PNPM_STORE || join(defaultRoot, 'store/v10');
  const indexes = [];
  const missing: string[] = [];
  for (const item of packages(lock)) {
    const file = join(store, item.index);
    if (!existsSync(file)) {
      missing.push(item.id);
      continue; // The frozen install decides platform-specific optional packages.
    }
    const raw = JSON.parse((await regular(file)).toString('utf8'));
    if (raw.name + '@' + raw.version !== item.id || !raw.files || typeof raw.files !== 'object')
      throw Error('Invalid offline pnpm index for ' + item.id);
    const files: Record<string, { integrity: string; mode: number; size: number }> = Object.create(null);
    for (const [name, entry] of Object.entries(raw.files) as [
      string,
      { integrity: string; mode: number; size: number },
    ][]) {
      if (
        name.includes('\\') ||
        name.split('/').some((x) => !x || x === '.' || x === '..') ||
        !/^sha512-[A-Za-z\d+/]{86}==$/.test(entry.integrity) ||
        !Number.isSafeInteger(entry.mode) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      )
        throw Error('Invalid pnpm package file for ' + item.id);
      files[name] = { integrity: entry.integrity, mode: entry.mode, size: entry.size };
    }
    indexes.push({
      path: item.index,
      data: { name: raw.name, version: raw.version, requiresBuild: raw.requiresBuild === true, files },
    });
  }
  const toolHash = tool ? digestBytes(await readFile(join(tool.root, 'dist/pnpm.cjs'))) : 'image';
  return {
    store,
    tool,
    indexes,
    missing,
    digest: digestBytes(canonical([digestBytes(lock), toolHash, indexes])),
  };
}

export async function materializePnpm(
  plan: Awaited<ReturnType<typeof preparePnpm>>,
  home: string,
  node: string,
) {
  const store = join(home, 'pnpm-store/v10');
  const seen = new Set<string>();
  for (const index of plan.indexes) {
    for (const entry of Object.values(index.data.files)) {
      const hex = Buffer.from(entry.integrity.slice(7), 'base64').toString('hex');
      const key = join('files', hex.slice(0, 2), hex.slice(2) + (entry.mode & 0o111 ? '-exec' : ''));
      if (seen.has(key)) continue;
      seen.add(key);
      const dst = join(store, key);
      await mkdir(dirname(dst), { recursive: true });
      const file = await regular(join(plan.store, key));
      if (entry.size !== file.length || createHash('sha512').update(file).digest('hex') !== hex)
        throw Error('A cached pnpm file differs from its index in ' + index.data.name);
      await writeFile(dst, file, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    }
    const path = join(store, index.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(index.data));
  }
  if (!plan.tool) return undefined;
  const bin = join(home, 'tools');
  await mkdir(bin);
  await symlink(node, join(bin, 'node'));
  await symlink(plan.tool.cli, join(bin, 'pnpm'));
  return { bin, root: plan.tool.root, store: dirname(store) };
}
