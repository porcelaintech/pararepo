import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function mainModule(url) {
  if (!process.argv[1]) return false;
  try { return pathToFileURL(realpathSync(process.argv[1])).href === url; } catch { return false; }
}
export const productId = 'local.pararepo.dashboard';
export const appName = 'Pararepo.app';
export const resourcesPath = app => join(app, 'Contents', 'Resources');
export const runtimePath = app => join(resourcesPath(app), 'runtime', 'bin', 'node');
export const appEntry = app => join(resourcesPath(app), 'app', 'src', 'cli.ts');
export const installedBundle = () => join(homedir(), 'Applications', appName);
export const launcherState = () => join(homedir(), 'Library', 'Application Support', 'Pararepo', 'launcher');
export const thisBundle = () => fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
export const manifestFile = app => join(resourcesPath(app), 'MANIFEST.json');

export async function exists(path) {
  try { await lstat(path); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

export async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function fileIdentity(path, file) {
  const stat = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Missing package file: ' + file);
    throw error;
  });
  if (!stat.isFile()) throw new Error('Expected a regular package file: ' + file);
  return { file, bytes: stat.size, sha256: await hashFile(path), executable: Boolean(stat.mode & 0o111) };
}

export async function inventory(app) {
  const files = [];
  async function walk(directory) {
    const entries = await readdir(directory, {withFileTypes:true});
    for (const item of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(directory, item.name);
      if (item.name === '.DS_Store') continue;
      if (item.isDirectory()) await walk(path);
      else if (!item.isFile()) throw new Error('Unexpected file type in app: ' + relative(app,path));
      else if (path !== manifestFile(app)) files.push(await fileIdentity(path, relative(app, path)));
    }
  }
  await walk(app);
  return files;
}

export async function inspectBundle(app) {
  if (!(await lstat(app)).isDirectory()) throw new Error('Existing application path is not a directory.');
  const manifest = JSON.parse(await readFile(manifestFile(app), 'utf8'));
  if (manifest.product !== productId || manifest.format !== 1 || !Array.isArray(manifest.files)) {
    throw new Error('This location does not contain a managed Pararepo bundle.');
  }
  return manifest;
}

export async function verifyBundle(app) {
  const manifest = await inspectBundle(app);
  const actual = await inventory(app);
  if (actual.length !== manifest.files.length || actual.some((file, i) => {
    const expected = manifest.files[i];
    return !expected || file.file !== expected.file || file.bytes !== expected.bytes || file.sha256 !== expected.sha256 || file.executable !== expected.executable;
  })) throw new Error('Application integrity check failed. Obtain a complete package before installing.');
  return manifest;
}

export async function writeState(path, value) {
  await mkdir(dirname(path), {recursive:true, mode:0o700});
  const staging = path + '.' + randomUUID() + '.tmp';
  await writeFile(staging, JSON.stringify(value) + '\n', {mode:0o600,flag:'wx'});
  await rename(staging,path);
}
