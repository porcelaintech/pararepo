import { execFileSync } from 'node:child_process';
import { copyFile, chmod, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { appName, fileIdentity } from '../packaging/bundle.mjs';

const resources = join(appName, 'Contents', 'Resources');
const product = join(resources, 'app');
const runtimeFiles = join(resources, 'runtime');
const firstOpenGuide = 'packaging/first-open.pdf';
const commands = ['install.command', 'uninstall.command', 'rollback.command'];

export function installerFiles(language = 'zh') {
  if (!['zh', 'en'].includes(language)) throw new Error('Expected installer language en or zh.');
  const english = language === 'en';
  const guideTitle = english ? '00 Installation Guide - Pararepo' : '00 安装指南 - Pararepo';
  return {
    guideName: guideTitle + '.pdf',
    publishedGuideName: version => guideTitle + ' ' + version + '.pdf',
    commandNames: english
      ? ['Install Pararepo.command', 'Uninstall Pararepo.command', 'Restore Previous Version.command']
      : ['安装 Pararepo.command', '移除 Pararepo.command', '恢复上一版.command'],
  };
}

const buildOnly = new Set([
  'packaging/Info.plist', 'packaging/Pararepo.swift', 'packaging/UpdateTestDriver.swift', 'packaging/cli-launch.sh',
  'packaging/smoke.mjs', 'packaging/dmg-smoke.mjs', firstOpenGuide,
  ...commands.map(name => 'packaging/' + name),
]);
const developerOnly = [
  'src/hosts/deepseek/fixtures', 'scripts/dev.mjs', 'ui/AGENTS.md',
  'ui/node_modules', 'ui/test', 'ui/dist',
];
const sourceRoots = ['src', 'ui', 'scripts', 'packaging'];
const runtimeRequired = [
  'src/cli.ts', 'src/snapshot-lock.pl', 'scripts/package.mjs', 'scripts/package-payload.mjs', 'scripts/localize-edition.mjs',
  'packaging/bundle.mjs', 'packaging/open.mjs', 'packaging/manage.mjs',
  'ui/index.html', 'ui/package.json', 'ui/package-lock.json', 'ui/tsconfig.json', 'ui/vite.config.ts',
  'ui/scripts/copy-notices.mjs', 'ui/dist/index.html',
  'src/hosts/deepseek/bundle/index.js', 'src/hosts/deepseek/bundle/package.json',
  'src/hosts/deepseek/bundle/cordis.patch.yml',
  'src/hosts/deepseek/bundle/locale/en.json', 'src/hosts/deepseek/bundle/locale/zh.json',
];

function metadata(name) {
  return name === '.DS_Store' || name === '.git';
}

function isRuntimeSource(file) {
  return !buildOnly.has(file) && !file.split('/').some(metadata) &&
    !developerOnly.some(path => file === path || file.startsWith(path + '/'));
}

async function filesUnder(root, path, include = () => true) {
  if (!include(path)) return [];
  const current = join(root, path);
  const stat = await lstat(current);
  if (stat.isFile()) return [path];
  if (!stat.isDirectory()) throw new Error('Unsupported package input type: ' + path);
  const files = [];
  for (const name of (await readdir(current)).sort()) {
    if (!metadata(name)) files.push(...await filesUnder(root, join(path, name), include));
  }
  return files;
}

async function productSourceFiles(sourceRoot, fromCommit) {
  if (!fromCommit) {
    // Use index paths for a checkout and its actual working bytes for candidate builds.
    // The fallback also supports a standalone exported source directory.
    if (await readdir(sourceRoot).then(entries => entries.includes('.git'))) {
      const gitFiles = (...args) =>
        execFileSync('git', ['-C', sourceRoot, 'ls-files', ...args, '-z', '--', ...sourceRoots],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
          .split('\0').filter(Boolean).filter(isRuntimeSource);
      const untracked = gitFiles('--others', '--exclude-standard');
      if (untracked.length) throw new Error('Add the new package input to Git: ' + untracked[0]);
      return [...new Set(gitFiles('--cached'))];
    }
  }
  const files = [];
  for (const path of sourceRoots) files.push(...await filesUnder(sourceRoot, path, isRuntimeSource));
  return files;
}

export async function planPayload(sourceRoot, runtime, format, fromCommit, language = 'zh') {
  const {guideName, commandNames} = installerFiles(language);
  const sources = await productSourceFiles(sourceRoot, fromCommit);
  sources.push(...await filesUnder(sourceRoot, 'ui/dist'));
  for (const path of runtimeRequired) {
    if (!sources.includes(path)) throw new Error('Required package input is missing: ' + path);
  }
  const plan = new Map();
  async function add(source, file, forceExecutable = false) {
    if (plan.has(file)) throw new Error('Duplicate package path: ' + file);
    const expected = await fileIdentity(source, file);
    if (forceExecutable) expected.executable = true;
    plan.set(file, { source, expected, forceExecutable });
  }
  await add(runtime.node, join(runtimeFiles, 'bin', 'node'), true);
  await add(join(runtime.distribution, 'LICENSE'), join(runtimeFiles, 'LICENSE'));
  const screenshotLicense = 'design/first-open/NOTICE.txt';
  await add(join(sourceRoot, screenshotLicense), join(product, screenshotLicense));
  const npmTarget = join(runtimeFiles, 'lib', 'node_modules', 'npm');
  const npmFiles = await filesUnder(runtime.npmRoot, '', path =>
    !['.npmrc', '.yarnrc', '.env'].includes(path.split('/').at(-1)));
  for (const file of npmFiles) await add(join(runtime.npmRoot, file), join(npmTarget, file));
  for (const file of ['README.md', 'LICENSE', 'package.json', ...sources]) {
    const source = join(sourceRoot, file);
    await add(source, join(product, file));
    if (await realpath(source) !== source) throw new Error('Unsupported package input path: ' + file);
    if (file.startsWith('packaging/')) {
      await add(join(sourceRoot, file), join(resources, 'launcher', file.slice('packaging/'.length)));
    }
  }
  await add(join(sourceRoot, 'packaging', 'cli-launch.sh'), join(product, 'bin', 'pararepo'), true);
  await add(join(sourceRoot, firstOpenGuide), guideName);
  if (format === 'zip') {
    await add(join(sourceRoot, 'README.md'), 'README.md');
    for (const [index, name] of commands.entries()) {
      await add(join(sourceRoot, 'packaging', name), commandNames[index], true);
    }
  }
  return plan;
}

export async function copyPayload(wrapped, plan) {
  for (const [file, { source, forceExecutable }] of plan) {
    const target = join(wrapped, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    if (forceExecutable) await chmod(target, 0o755);
  }
}

export async function verifyInstallerFiles(wrapped, plan) {
  for (const [file, { expected }] of plan) {
    if (file.startsWith(appName + '/')) continue;
    const actual = await fileIdentity(join(wrapped, file), file);
    if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256 || actual.executable !== expected.executable)
      throw new Error('Package file differs from its input: ' + file);
  }
}

export function verifyAppPayload(files, plan) {
  const expected = new Map();
  for (const [file, entry] of plan) {
    if (file.startsWith(appName + '/')) expected.set(file.slice(appName.length + 1), entry.expected);
  }
  for (const actual of files) {
    const input = expected.get(actual.file);
    if (!input) throw new Error('Unexpected package file: ' + actual.file);
    if (actual.bytes !== input.bytes || actual.sha256 !== input.sha256 || actual.executable !== input.executable)
      throw new Error('Package file differs from its input: ' + actual.file);
    expected.delete(actual.file);
  }
  if (expected.size) throw new Error('Missing package file: ' + expected.keys().next().value);
}
