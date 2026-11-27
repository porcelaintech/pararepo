import {installedPnpmVersion} from './pnpm.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, gitEnvironment, resolveCommit } from './git.ts';
import {
  approveProfile,
  canonical,
  loadApprovedProfile,
  portableWebProfile,
  safeId,
  validateProfile,
} from './profile.ts';
import type { CheckSpec, SoftwareProfile, Stage } from './profile.ts';
import { probeStaticPage, staticPageProgram } from './static-web.ts';

export type ProjectKind = 'portable' | 'static-web' | 'npm' | 'pnpm' | 'needs-requirement-check';
export interface ProjectProfileSelection {
  kind: ProjectKind;
  profile: SoftwareProfile;
  needsRequirementCheck: boolean;
  coverage: string[];
}
export interface RequirementCheck {
  id: string;
  label: string;
  stages: Stage[];
  /** Runs only in the fixed-source offline verifier. Its cwd is the selected pinned repository. */
  program: string;
  /** Reuse the offline dependency and container settings of a check in the pinned profile. */
  environmentFrom?: string;
  output?: CheckSpec['output'];
  metric?: CheckSpec['metric'];
}
const all: Stage[] = ['fork', 'integration', 'artifact'];
const legacyPararepoProfile = (node: string): SoftwareProfile => ({
  id: 'auto-pararepo-offline-v1',
  checks: [
    { id: 'fork-workbench', label: 'Validate dashboard and session state without network',
      stages: ['fork'], argv: [node, '--test', 'test/dashboard-ui.test.ts', 'test/discovery.test.ts'] },
    { id: 'integration-authority', label: 'Verify integrated Git workspaces, serialized acceptance and dashboard state',
      stages: ['integration', 'artifact'], argv: [node, '--test', 'test/store.test.ts', 'test/workspaces.test.ts', 'test/dashboard-ui.test.ts'] },
  ],
});

function sourcePararepoProfile(node: string, version: 2 | 3): SoftwareProfile {
  const source = (id: string, label: string, stages: Stage[], ...files: string[]): CheckSpec => ({
    id, label, stages, argv: [node, '--test', ...files], sourceReuse: true,
  });
  return {
    id: 'auto-pararepo-offline-v' + version,
    checks: [
      source('dashboard-model', 'Validate dashboard state', all, 'test/dashboard-ui.test.ts'),
      source('session-discovery', 'Validate session discovery', ['fork'], 'test/discovery.test.ts'),
      {
        ...source('repository-authority', 'Verify integrated Git workspaces and serialized acceptance',
          ['integration', 'artifact'], 'test/store.test.ts', 'test/workspaces.test.ts'),
        sourceInputs: ['package.json', 'src/git.ts', 'src/store.ts', 'src/workspaces.ts',
          ...(version === 3 ? ['src/publication-protection.ts'] : []), 'test/store.test.ts', 'test/workspaces.test.ts'],
      },
    ],
  };
}
export function optimizedPararepoProfile(previous?: SoftwareProfile): SoftwareProfile | undefined {
  const node = previous ? previous.checks[0]?.argv[0] : process.execPath;
  if (!node) return;
  if (previous) {
    const stock = previous.id === 'auto-pararepo-offline-v1' ? legacyPararepoProfile(node) :
      previous.id === 'auto-pararepo-offline-v2' ? sourcePararepoProfile(node, 2) : undefined;
    if (!stock || canonical(stock) !== canonical(previous)) return;
  }
  return sourcePararepoProfile(node, 3);
}

const nodeCheck = (program: string) => [process.execPath, '--input-type=module', '-e', program];
const sourceCheck: CheckSpec = {
  id: 'source-present',
  label: 'Fixed software source materialized',
  stages: all,
  argv: nodeCheck(
    "import {readdirSync} from 'node:fs'; if (!readdirSync('.').length) throw Error('No source files are present in the pinned snapshot.');",
  ),
};

function selected(kind: ProjectKind, checks: CheckSpec[], coverage: string[]): ProjectProfileSelection {
  const profile = { id: 'auto-' + kind + '-v1', checks };
  validateProfile(profile);
  return { kind, profile, needsRequirementCheck: true, coverage };
}

function npmCli() {
  // Package managers are treated as installed development tools, never loaded from a candidate repository.
  for (const file of [
    join(dirname(realpathSync(process.execPath)), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/share/nodejs/npm/bin/npm-cli.js',
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
  ]) {
    if (existsSync(file)) {
      const path = realpathSync(file);
      const version = JSON.parse(readFileSync(join(dirname(path), '..', 'package.json'), 'utf8')).version;
      return { path, version };
    }
  }
  return undefined;
}

function npmProgram(script: 'test' | 'build', scripts: Record<string, unknown>, packWeb: boolean) {
  const cli = npmCli();
  const expected = Object.fromEntries(
    [script, 'pre' + script, 'post' + script].map((name) => [name, scripts[name] ?? null]),
  );
  const body = `
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const npm = ${JSON.stringify(cli ?? null)};
if (!npm) throw new Error('Install an offline-compatible npm CLI for this development machine.');
const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(npm.path),'..','package.json'),'utf8'));
if (meta.version !== npm.version) throw new Error('The configured npm tool version changed; verify the current profile.');
const manifest=JSON.parse(fs.readFileSync('package.json','utf8'));
for(const [key,value] of Object.entries(${JSON.stringify(expected)})) {
  if ((manifest.scripts?.[key]??null)!==value) throw new Error('Pinned npm lifecycle contract changed: '+key);
}
const npmArgs=['--offline','--cache',process.env.PARAREPO_NPM_CACHE,'--no-audit','--no-fund','--no-update-notifier'];
const env={...process.env,npm_config_userconfig:path.join(process.env.HOME,'empty-user.npmrc'),npm_config_globalconfig:path.join(process.env.HOME,'empty-global.npmrc'),npm_config_registry:'https://registry.npmjs.org',NO_UPDATE_NOTIFIER:'1'};
function invoke(args) {
  const run=spawnSync(process.execPath,[npm.path,...npmArgs,...args],{stdio:'inherit',env});
  if(run.error) throw run.error;
  if(run.status!==0) process.exit(run.status??1);
}
if([manifest.dependencies,manifest.devDependencies,manifest.optionalDependencies].some(group=>group && Object.keys(group).length)) {
  if(!fs.existsSync('package-lock.json') && !fs.existsSync('npm-shrinkwrap.json')) throw new Error('Offline dependency installation requires a committed npm lockfile.');
  invoke(['ci','--include=dev']);
}
invoke(['run',${JSON.stringify(script)}]);
`.trim();
  return packWeb
    ? body +
        '\ntry {\n' +
        staticPageProgram({ afterBuild: true }) +
        '\n} catch (error) { console.error("A specialized preview is required:", error.message); }'
    : body;
}

function pnpmProgram(script: string, scripts: Record<string, unknown>, packWeb: boolean, manager: unknown) {
  const expected = Object.fromEntries([script, 'pre' + script, 'post' + script].map(k => [k, scripts[k] ?? null]));
  const program = `
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const manifest = JSON.parse(readFileSync('package.json','utf8'));
if ((manifest.packageManager ?? null) !== ${JSON.stringify(manager ?? null)}) throw Error('Refresh the approved package manager binding.');
for (const [key,value] of Object.entries(${JSON.stringify(expected)}))
  if ((manifest.scripts?.[key] ?? null) !== value) throw Error('Pinned lifecycle script changed: ' + key);
function run(args) {
  const r = spawnSync('pnpm',args,{stdio:'inherit'});
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}
run(['install','--offline','--frozen-lockfile','--store-dir',process.env.PARAREPO_PNPM_STORE]);
run(['run',${JSON.stringify(script)}]);
`;
  return packWeb ? program + '\ntry {\n' + staticPageProgram({afterBuild:true}) + '\n} catch(e) { console.error(e.message) }' : program;
}

function presentScript(v: unknown): v is string {
  return typeof v === 'string' && Boolean(v.trim());
}
function baselineFile(repository: string, commit: string, path: string) {
  return git(repository, ['--no-replace-objects', 'show', commit + ':' + path]);
}

/** Inspects tracked paths and committed manifests only. Executable project code is never loaded here. */
export async function detectProjectProfile(
  repository: string,
  baseline: string | null,
): Promise<ProjectProfileSelection> {
  if (!baseline)
    return selected(
      'needs-requirement-check',
      [sourceCheck],
      ['First product has no baseline yet. Bind the new Matrix’s specific verification before accepting it.'],
    );
  resolveCommit(repository, baseline);
  const files = new Set(
    git(repository, ['--no-replace-objects', 'ls-tree', '-rz', '--name-only', baseline])
      .split('\0')
      .filter(Boolean),
  );
  if (all.every((stage) => files.has('test/pararepo.' + stage + '.mjs'))) {
    return {
      kind: 'portable',
      profile: portableWebProfile(),
      needsRequirementCheck: false,
      coverage: ['Repository supplies the three existing stage-specific verification entries.'],
    };
  }
  const checks: CheckSpec[] = [];
  const coverage: string[] = [];
  if (files.has('package.json')) {
    let manifest: Record<string, any>;
    try {
      manifest = JSON.parse(baselineFile(repository, baseline, 'package.json'));
    } catch {
      return selected(
        'needs-requirement-check',
        [sourceCheck],
        [
          'Could not read the committed package manifest; the native Agent can supply a specific offline check.',
        ],
      );
    }
    if (manifest?.name === 'pararepo' && files.has('src/verification-capacity.ts') &&
        files.has('test/dashboard-ui.test.ts') && files.has('test/discovery.test.ts') &&
        files.has('test/workspaces.test.ts') && files.has('test/store.test.ts') && files.has('bin/pararepo')) {
      return {
        kind: 'npm', profile: optimizedPararepoProfile()!, needsRequirementCheck: true,
        coverage: ['Pararepo dashboard, session discovery, and Git authority source checks.'],
      };
    }
    const scripts = manifest?.scripts ?? {};
    const manager = typeof manifest.packageManager === 'string' ? manifest.packageManager.split('@')[0] : undefined;
    const knownLocks = {
      npm: files.has('package-lock.json') || files.has('npm-shrinkwrap.json'),
      pnpm: files.has('pnpm-lock.yaml'),
      yarn: files.has('yarn.lock'),
      bun: files.has('bun.lock') || files.has('bun.lockb'),
    };
    const locks = Object.entries(knownLocks).filter(([, found]) => found).map(([name]) => name);
    const chosen = manager ?? (locks.length === 1 ? locks[0] : undefined);
    if ((!manager && locks.length > 1) || (chosen && chosen !== 'npm' && chosen !== 'pnpm') ||
        (chosen === 'npm' && locks.length && !locks.includes('npm'))) {
      const reason = 'Select a verification profile matching the committed package manager and lockfile.';
      return selected('needs-requirement-check', [{
        id:'package-manager-unresolved', label:reason, stages:all,
        argv:nodeCheck('throw Error(' + JSON.stringify(reason) + ')'),
      }], [reason]);
    }
    const pnpm = chosen === 'pnpm';
    const pnpmInput = pnpm ? {
      version: /^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/.exec(manifest.packageManager ?? '')?.[1] ?? (manager ? '' : installedPnpmVersion()),
      nodeVersion: files.has('.node-version') ? baselineFile(repository, baseline, '.node-version').trim().replace(/^v/, '') : undefined,
    } : undefined;
    const hasBuild = presentScript(scripts.build);
    const hasTest =
      presentScript(scripts.test) && !/^echo\s+["']?Error: no test specified/i.test(scripts.test.trim());
    const webBuild =
      hasBuild &&
      (files.has('index.html') ||
        files.has('public/index.html') ||
        /\b(?:vite|parcel|react-scripts|astro|webpack)\b/.test(scripts.build) ||
        /\b(?:dist|build|out)\/index\.html\b/.test(scripts.build));
    for (const script of ['test', 'build'] as const) {
      if ((script === 'test' && !hasTest) || (script === 'build' && !hasBuild)) continue;
      const packWeb = script === 'build' && webBuild;
      checks.push({
        id: (pnpm ? 'pnpm-' : 'npm-') + script,
        label: pnpm ? 'Run locked pnpm ' + script : packWeb ? 'Run existing npm build and package its HTML entry' : 'Run existing npm ' + script,
        stages: script === 'build' && hasTest ? ['integration', 'artifact'] : all,
        argv: pnpm ? nodeCheck(pnpmProgram(script, scripts, packWeb, manifest.packageManager)) : nodeCheck(npmProgram(script, scripts, packWeb)),
        ...(pnpmInput ? {pnpmInput} : {offlineNpmDependencies:true}),
        ...(packWeb && {
          output: { type: 'html', path: 'result.html', label: 'Built application', optional: true },
        }),
      });
      coverage.push(
        (pnpm ? 'pnpm run ' : 'npm run ') +
          script +
          ' from the fixed project. Cached package bytes must match the lockfile; absent dependencies remain unverified.',
      );
    }
  }
  const isNpm = checks.length > 0;
  if (files.has('index.html') && !checks.some((c) => c.id === 'npm-build' || c.id === 'pnpm-build')) {
    const probe = await probeStaticPage(
      (path) =>
        execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', baseline + ':' + path], {
          cwd: repository,
          env: gitEnvironment(),
          maxBuffer: 64 * 1024 * 1024,
        }),
      [...files],
    );
    if (probe.supported) {
      checks.push({
        id: 'static-entry',
        label: 'Package the self-contained HTML entry and its local assets',
        stages: all,
        argv: nodeCheck(staticPageProgram()),
        output: { type: 'html', path: 'result.html', label: 'Open the verified source page' },
      });
      coverage.push(
        'Checks the static HTML entry and bundles its supported local references into the delivered page. Behavior needs its own Matrix check.',
      );
    } else coverage.push(probe.reason ?? 'A project-specific preview is required.');
  }
  if (!checks.length)
    return selected(
      'needs-requirement-check',
      [sourceCheck],
      [
        ...coverage,
        'The current tree can be materialized. An applicable user-facing result and independent behavior check must be supplied by the native Agent.',
      ],
    );
  return selected(checks.some(c => c.pnpmInput) ? 'pnpm' : isNpm ? 'npm' : 'static-web', checks, coverage);
}

export function requiresRequirementCheck(profile: SoftwareProfile, stage: Stage = 'integration'): boolean {
  return (
    profile.id.startsWith('auto-') &&
    !profile.checks.some((check) => check.id.startsWith('req.') && check.id !== 'req.stable-source-inventory' && check.stages.includes(stage))
  );
}

/** Monotonic Matrix-local enrichment: the original approved checks are retained byte-for-byte. */
export async function strengthenProjectProfile(
  stateRoot: string,
  baseDigest: string,
  checks: RequirementCheck[],
): Promise<string> {
  const base = await loadApprovedProfile(stateRoot, baseDigest);
  if (!Array.isArray(checks) || checks.length === 0)
    throw new Error('At least one concrete requirement check is needed.');
  const result: SoftwareProfile = { id: base.id, checks: [...base.checks] };
  for (const item of checks) {
    if (
      !item ||
      !safeId(item.id) ||
      typeof item.program !== 'string' ||
      !item.program.trim() ||
      item.program.includes('\0') ||
      typeof item.label !== 'string' ||
      !item.label.trim()
    )
      throw new Error('A concrete named isolated Node check is required.');
    const check: CheckSpec = {
      id: 'req.' + item.id,
      label: item.label,
      stages: [...new Set(item.stages)],
      ...requirementProgram(base, item.program, item.environmentFrom),
      ...(item.output && {
        output: { type: item.output.type, path: item.output.path, label: item.output.label },
      }),
      ...(item.metric && { metric: item.metric }),
    };
    const prior = result.checks.find((c) => c.id === check.id);
    if (prior && canonical(prior) !== canonical(check))
      throw new Error('An already bound requirement check cannot be replaced.');
    if (!prior) result.checks.push(check);
  }
  return approveProfile(stateRoot, result);
}

function requirementProgram(
  profile: SoftwareProfile,
  program: string,
  environmentFrom?: string,
  previous?: CheckSpec,
): Pick<CheckSpec, 'argv' | 'containerImage' | 'pnpmInput' | 'offlineNpmDependencies'> {
  const environment = environmentFrom === undefined
    ? previous
    : profile.checks.find(check => check.id === environmentFrom);
  if (environmentFrom !== undefined && !environment)
    throw new Error('Select an existing environment check from the pinned profile.');
  const prelude = environment?.pnpmInput ? `
{
  const { spawnSync } = await import('node:child_process');
  const install = spawnSync('pnpm', [
    'install', '--offline', '--frozen-lockfile', '--store-dir', process.env.PARAREPO_PNPM_STORE,
  ], { stdio: 'inherit' });
  if (install.error) throw install.error;
  if (install.status !== 0) process.exit(install.status ?? 1);
}
` : '';
  return {
    argv: nodeCheck(prelude + program),
    containerImage: environment?.containerImage,
    pnpmInput: environment?.pnpmInput,
    offlineNpmDependencies: environment?.offlineNpmDependencies,
  };
}

export function repairRequirementCheck(
  profile: SoftwareProfile,
  repositoryProfile: SoftwareProfile,
  input: { checkId: string; program: string; environmentFrom?: string },
): { previous: CheckSpec; replacement: CheckSpec; profile: SoftwareProfile } {
  const previous = profile.checks.find(check => check.id === input.checkId);
  if (!previous || !previous.id.startsWith('req.') ||
      previous.id === 'req.stable-source-inventory' ||
      repositoryProfile.checks.some(check => check.id === previous.id) ||
      previous.argv.length !== 4 || previous.argv[1] !== '--input-type=module' || previous.argv[2] !== '-e')
    throw new Error('Select a Matrix-specific Node check. Repository checks and stable inventory are preserved.');
  if (!input.program.trim() || input.program.includes('\0'))
    throw new Error('Provide a concrete isolated Node check program.');
  const replacement = {
    ...previous,
    ...requirementProgram(profile, input.program, input.environmentFrom, previous),
  };
  if (canonical(previous) === canonical(replacement))
    throw new Error('The repaired check matches the existing check.');
  return {
    previous,
    replacement,
    profile: { ...profile, checks: profile.checks.map(check => check === previous ? replacement : check) },
  };
}
