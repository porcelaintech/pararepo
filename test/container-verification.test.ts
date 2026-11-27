import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containerCommand } from '../src/container-verification.ts';
import { validateProfile } from '../src/profile.ts';
const runtime = {
  image: 'sha256:' + '1'.repeat(64),
  engine: '/usr/bin/docker',
  host: 'unix:///var/run/docker.sock',
  platform: 'linux/arm64',
  version: 'test',
};
const check = {
  id: 'suite',
  label: 'suite',
  stages: ['fork'] as ['fork'],
  argv: [process.execPath, '--test', 'unit.test.mjs'],
  containerImage: runtime.image,
};
test('private service checks use only the approved image, a private loopback and a disposable result directory', () => {
  validateProfile({ id: 'service', checks: [check] });
  const args = containerCommand(
    runtime,
    check,
    '/scratch/owned',
    '/scratch/owned/sources/example',
    true,
    'test-instance',
  );
  const arg = (name: string) => args[args.indexOf(name) + 1];
  assert.equal(arg('--network'), 'none');
  assert.equal(arg('--cap-drop'), 'ALL');
  assert.equal(arg('--security-opt'), 'no-new-privileges');
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--pull=never'));
  assert.ok(args.includes(runtime.image));
  assert.ok(args.includes('PARAREPO_INPUT_FILE=/work/input'));
  assert.deepEqual(
    args.filter((v) => v.startsWith('type=bind,')),
    ['type=bind,src=/scratch/owned/output,dst=/result'],
  );
  assert.deepEqual(args.slice(-3), ['/usr/local/bin/node', '--test', 'unit.test.mjs']);
  assert.throws(
    () => validateProfile({ id: 'service', checks: [{ ...check, containerImage: 'node:latest' }] }),
    /immutable/,
  );
});
