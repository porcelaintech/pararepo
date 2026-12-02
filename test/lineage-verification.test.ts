import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readLineageVerification } from '../src/lineage-verification.ts';
import { canonical, digestBytes } from '../src/profile.ts';

test('lineage exposes only the verified interval for the referenced stage and repository source', t => {
  const home = mkdtempSync(join(tmpdir(), 'pararepo-lineage-proof-'));
  const directory = join(home, 'verification', 'receipts');
  mkdirSync(directory, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const candidate = '1'.repeat(40);
  const startedAt = '2026-11-27T07:57:31.393Z';
  const finishedAt = '2026-11-27T07:57:31.469Z';
  const receipt = { status: 'passed', stage: 'fork', context: { sourceIds: { web: candidate } }, startedAt, finishedAt };
  function record(body: object) {
    const bytes = canonical(body), id = digestBytes(bytes);
    writeFileSync(join(directory, id + '.json'), bytes);
    return id;
  }
  const proof = record(receipt);
  const read = (id: string) => readLineageVerification(home, id, 'fork', 'web', candidate);
  assert.deepEqual(read(proof), { at: startedAt, until: finishedAt });
  assert.equal(readLineageVerification(home, proof, 'integration', 'web', candidate), undefined);
  assert.equal(readLineageVerification(home, proof, 'fork', 'other', candidate), undefined);
  assert.equal(readLineageVerification(home, proof, 'fork', 'web', '2'.repeat(40)), undefined);
  assert.equal(read(record({ ...receipt, status: 'failed' })), undefined);
  assert.equal(read(record({ ...receipt, startedAt: finishedAt, finishedAt: startedAt })), undefined);
  assert.equal(read(record({ ...receipt, finishedAt: '2026-11-31T07:57:31.469Z' })), undefined);
  assert.equal(read(record({ ...receipt, padding: 'x'.repeat(256 * 1024) })), undefined);
  assert.equal(read('../' + proof), undefined);
  assert.equal(read('0'.repeat(64)), undefined);
  writeFileSync(join(directory, proof + '.json'), canonical({ ...receipt, startedAt: finishedAt }));
  assert.equal(read(proof), undefined);
});
