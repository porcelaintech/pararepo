import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { VerificationReceipt } from './evidence.ts';
import { digestBytes } from './profile.ts';

// A dashboard request may inspect receipts for a whole page of accepted work.
const maxReceiptBytes = 256 * 1024;

function isRecordedTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function readLineageVerification(
  home: string, evidenceId: string, stage: 'fork' | 'integration', repoId: string, sourceOid: string,
): { at: string; until: string } | undefined {
  if (!/^[a-f0-9]{64}$/.test(evidenceId) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceOid)) return;
  let fd: number | undefined;
  try {
    fd = openSync(join(home, 'verification', 'receipts', evidenceId + '.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxReceiptBytes) return;
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== stat.size) return;
    const bytes = buffer.subarray(0, length);
    if (digestBytes(bytes) !== evidenceId) return;
    const receipt: VerificationReceipt = JSON.parse(bytes.toString('utf8'));
    if (receipt.status !== 'passed' || receipt.stage !== stage ||
        receipt.context?.sourceIds?.[repoId] !== sourceOid) return;
    const { startedAt, finishedAt } = receipt;
    if (isRecordedTime(startedAt) && isRecordedTime(finishedAt) && Date.parse(startedAt) <= Date.parse(finishedAt))
      return { at: startedAt, until: finishedAt };
  } catch {
    // Peers and older workspaces can have a ledger reference without a local receipt.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
