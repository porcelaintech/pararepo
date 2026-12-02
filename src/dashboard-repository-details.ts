import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LocalRuntime, type RepositoryOverviewDetails } from './local.ts';

const modulePath = fileURLToPath(import.meta.url);
const maxReaders = 2;
const recheckWorktreeMs = 8_000;
const retryUnavailableMs = 60_000;
const readerTimeoutMs = 60_000;

interface Entry {
  head: string;
  candidates: string;
  details: RepositoryOverviewDetails;
  nextRead: number;
}

// Git may block in the OS while a file provider materializes a repository. The
// helper and its Git subprocesses can be stopped together, even during that wait.
if (process.send && process.argv[1] === modulePath) {
  const [, , home, repoId, head, knownCommittedAt] = process.argv;
  const reader = new LocalRuntime(home);
  try {
    process.send(reader.repositoryOverviewDetails(repoId, head, knownCommittedAt));
  } finally {
    reader.close();
    process.disconnect();
  }
}

export class DashboardRepositoryDetails {
  private readonly runtime: LocalRuntime;
  private readonly entries = new Map<string, Entry>();
  private readonly waiting = new Map<string, Entry>();
  private readonly readers = new Map<string, ChildProcess>();
  private closed = false;
  version = 0;

  constructor(runtime: LocalRuntime) { this.runtime = runtime; }

  get(repoId: string, head: string): RepositoryOverviewDetails {
    if (this.closed) return {};
    let candidates;
    try {
      candidates = this.runtime.repositoryReceiptCandidates(repoId);
    } catch {
      // A missing or damaged submission record cannot invalidate the core ledger snapshot.
      const previous = this.entries.get(repoId);
      this.entries.delete(repoId);
      this.waiting.delete(repoId);
      return previous?.head === head ? {trustedHeadCommittedAt: previous.details.trustedHeadCommittedAt} : {};
    }
    if (!candidates) return {};
    const key = JSON.stringify(candidates);
    let entry = this.entries.get(repoId);
    if (!entry || head !== entry.head || key !== entry.candidates) {
      const committedAt = entry?.head === head ? entry.details.trustedHeadCommittedAt : undefined;
      entry = {head, candidates:key, details:{trustedHeadCommittedAt:committedAt}, nextRead:0};
      this.entries.set(repoId, entry);
    }
    if (!candidates.length) {
      entry.details.pendingReceipts = [];
      if (entry.details.trustedHeadCommittedAt) {
        this.waiting.delete(repoId);
        return entry.details;
      }
    }
    if (entry.nextRead <= Date.now()) {
      this.waiting.set(repoId, entry);
      this.drain();
    }
    return entry.details;
  }

  private drain() {
    if (this.closed) return;
    for (const [repoId, entry] of this.waiting) {
      if (this.readers.size >= maxReaders) break;
      if (this.readers.has(repoId)) continue;
      this.waiting.delete(repoId);
      this.start(repoId, entry);
    }
  }

  private start(repoId: string, entry: Entry) {
    entry.nextRead = Infinity;
    const started = performance.now();
    const committedAt = entry.details.trustedHeadCommittedAt;
    let child: ChildProcess;
    try {
      child = fork(modulePath, [this.runtime.home, repoId, entry.head, ...(committedAt ? [committedAt] : [])], {
        execArgv: [], detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
    } catch {
      entry.details = {trustedHeadCommittedAt: committedAt};
      entry.nextRead = Date.now() + retryUnavailableMs;
      return;
    }
    this.readers.set(repoId, child);
    const timer = setTimeout(() => this.stop(child), readerTimeoutMs);
    let result: RepositoryOverviewDetails | undefined;
    child.once('message', (value: RepositoryOverviewDetails) => { result = value; });
    child.once('error', () => { /* close also fires after a failed spawn */ });
    child.once('close', code => {
      clearTimeout(timer);
      this.readers.delete(repoId);
      this.drain();
      if (this.closed || this.entries.get(repoId) !== entry) return;
      const verified = code === 0 && result?.pendingReceipts !== undefined ? result : undefined;
      const elapsed = Math.round(performance.now() - started);
      if (!verified || elapsed >= recheckWorktreeMs) {
        console.warn(new Date().toISOString(), 'Repository metadata', repoId, verified ? 'ready' : 'unavailable', elapsed + 'ms');
      }
      const details = verified ?? {trustedHeadCommittedAt: committedAt};
      if (JSON.stringify(details) !== JSON.stringify(entry.details)) this.version++;
      entry.details = details;
      entry.nextRead = Date.now() + (verified ? recheckWorktreeMs : retryUnavailableMs);
    });
  }

  private stop(child: ChildProcess) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  close() {
    this.closed = true;
    this.waiting.clear();
    for (const child of this.readers.values()) this.stop(child);
  }
}
