import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, link, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export type Stage = 'fork' | 'integration' | 'artifact';
export type OutputKind = 'html' | 'image' | 'file';
export interface CheckSpec {
  containerImage?: string;
  pnpmInput?: import('./pnpm.ts').PnpmInput;
  id: string;
  label: string;
  stages: Stage[];
  argv: string[];
  timeoutMs?: number;
  /** Approved, deterministic source-only check. Its sandbox receives just the active repository. */
  sourceReuse?: boolean;
  /** Optional approved source paths. The runner exposes only these paths to the check. */
  sourceInputs?: string[];
  /** Copy only committed npm-lock integrity objects into the isolated runner's private offline cache. */
  offlineNpmDependencies?: boolean;
  output?: { path: string; type: OutputKind; label: string; optional?: boolean };
  metric?: { name: string; unit: 'ms'; path?: string };
}
export interface SoftwareProfile {
  id: string;
  checks: CheckSpec[];
}

export function digestBytes(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
export function canonical(data: unknown): string {
  if (Array.isArray(data)) return '[' + data.map(canonical).join(',') + ']';
  if (typeof data === 'object' && data !== null) {
    return (
      '{' +
      Object.entries(data)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value))
        .join(',') +
      '}'
    );
  }
  const encoded = JSON.stringify(data);
  if (encoded === undefined) throw new Error('Value cannot be serialized.');
  return encoded;
}
export function safeId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
}
function leaf(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 220 &&
    /^[^/\\\x00-\x1f]+$/.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}
export function validateProfile(value: SoftwareProfile): void {
  if (!value || !safeId(value.id) || !Array.isArray(value.checks) || value.checks.length < 1) {
    throw new Error('A profile needs an identifier and at least one check.');
  }
  const ids = new Set<string>();
  for (const check of value.checks) {
    if (!safeId(check.id) || ids.has(check.id) || typeof check.label !== 'string' || !check.label.trim()) {
      throw new Error('Checks require a unique identifier and label.');
    }
    ids.add(check.id);
    if (check.containerImage !== undefined && !/^sha256:[a-f0-9]{64}$/.test(check.containerImage))
      throw Error('A container check requires an immutable image digest.');
    if (
      !Array.isArray(check.stages) ||
      !check.stages.length ||
      check.stages.some((s) => !['fork', 'integration', 'artifact'].includes(s))
    ) {
      throw new Error('Invalid verification stage.');
    }
    if (
      !Array.isArray(check.argv) ||
      check.argv.length === 0 ||
      !check.argv.every((a) => typeof a === 'string' && !a.includes('\0')) ||
      !isAbsolute(check.argv[0])
    )
      throw new Error('A check needs argv starting with an absolute executable.');
    if (check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1))
      throw new Error('Invalid check timeout.');
    if (check.sourceReuse !== undefined && (check.sourceReuse !== true || check.id.startsWith('req.') ||
        check.output || check.metric || check.containerImage || check.pnpmInput || check.offlineNpmDependencies))
      throw new Error('Source reuse is only available for repository checks without external dependencies, outputs or measurements.');
    if (check.sourceInputs !== undefined && (!check.sourceReuse || !Array.isArray(check.sourceInputs) ||
        !check.sourceInputs.length || check.sourceInputs.some(path => typeof path !== 'string' ||
          path.split('/').some(part => !/^[\w.-]+$/.test(part) || ['.', '..', '.git'].includes(part.toLowerCase())))))
      throw new Error('Source inputs require fixed repository-relative paths on a reusable source check.');
    if (
      check.output &&
      (!leaf(check.output.path) ||
        !['html', 'image', 'file'].includes(check.output.type) ||
        !check.output.label?.trim())
    ) {
      throw new Error('An output must name one file in PARAREPO_OUTPUT_DIR, a kind and a label.');
    }
    if (
      check.metric &&
      (!check.metric.name?.trim() ||
        check.metric.unit !== 'ms' ||
        (check.metric.path !== undefined && !leaf(check.metric.path)))
    ) {
      throw new Error('Invalid measurement name, units or filename.');
    }
  }
}

// Publish complete immutable bytes without a partially-written destination.
export async function putImmutable(
  directory: string,
  filename: string,
  bytes: string | Uint8Array,
): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, filename);
  const temp = join(directory, '.' + randomUUID());
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    try {
      await link(temp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (digestBytes(await readFile(target)) !== digestBytes(bytes))
        throw new Error('Immutable object collision or corrupt content.');
    }
  } finally {
    await unlink(temp);
  }
  return target;
}
export async function approveProfile(stateRoot: string, profile: SoftwareProfile): Promise<string> {
  validateProfile(profile);
  const body = canonical(profile);
  const digest = digestBytes(body);
  await putImmutable(join(stateRoot, 'approved-profiles'), digest + '.json', body);
  return digest;
}
export async function loadApprovedProfile(stateRoot: string, digest: string): Promise<SoftwareProfile> {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid profile fingerprint.');
  const bytes = await readFile(join(stateRoot, 'approved-profiles', digest + '.json'));
  if (digestBytes(bytes) !== digest) throw new Error('Approved profile fingerprint mismatch.');
  const profile: SoftwareProfile = JSON.parse(bytes.toString());
  validateProfile(profile);
  return profile;
}

export function portableWebProfile(): SoftwareProfile {
  const stages: Stage[] = ['fork', 'integration', 'artifact'];
  return {
    id: 'portable-web-v1',
    checks: stages.map((stage) => ({
      id: 'web-' + stage,
      label: {
        fork: 'Local behavior checks',
        integration: 'Combined application checks',
        artifact: 'Packaged application checks',
      }[stage],
      stages: [stage],
      argv: [process.execPath, 'test/pararepo.' + stage + '.mjs'],
      ...(stage !== 'fork' && {
        output: { path: 'result.html', type: 'html' as const, label: 'Application result' },
      }),
    })),
  };
}
