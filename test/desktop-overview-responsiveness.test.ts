import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { git } from '../src/git.ts';
import { LocalRuntime } from '../src/local.ts';
import { decodeOverview } from '../ui/src/overview.ts';

test('the desktop serves the first overview, live changes and static entry while repository Git is stalled', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-stalled-git-')));
  const runtime = new LocalRuntime(join(dir, 'state'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'Baseline']);
    const { id, trustedHead } = await runtime.attach(repo, 'refs/heads/main');
    const committedAt = git(repo, ['show', '-s', '--format=%cI', trustedHead!]);

    // Use the production server with a minimal static entry, independently of a local UI build.
    cpSync(new URL('../src', import.meta.url), join(dir, 'src'), { recursive: true });
    for (const name of ['package.json', 'packaging', 'scripts'])
      symlinkSync(new URL('../' + name, import.meta.url), join(dir, name));
    mkdirSync(join(dir, 'ui', 'dist'), { recursive: true });
    writeFileSync(join(dir, 'ui', 'dist', 'index.html'), '<title>Dashboard</title>');

    const bin = join(dir, 'bin');
    const entered = join(dir, 'entered');
    const release = join(dir, 'release');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh
if [ "$PWD" = "$FIXTURE_REPO" ] && [ ! -f "$FIXTURE_RELEASE" ]; then
  echo entered >> "$FIXTURE_ENTERED"
  while [ ! -f "$FIXTURE_RELEASE" ]; do sleep 0.05; done
fi
PATH="$FIXTURE_PATH" exec git "$@"
`, { mode: 0o755 });
    const server = spawn(process.execPath, ['src/cli.ts', 'serve', '--port', '0'], {
      cwd: dir, env: {
        HOME: dir, PATH: bin + delimiter + process.env.PATH,
        PARAREPO_HOME: runtime.home, FIXTURE_REPO: repo, FIXTURE_PATH: process.env.PATH,
        FIXTURE_ENTERED: entered, FIXTURE_RELEASE: release,
      }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const closed = once(server, 'close');
    try {
      const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(15_000) });
      const {url} = JSON.parse(line.toString());
      const read = async () => {
        const response = await fetch(url + '/api/overview', { signal: AbortSignal.timeout(5_000) });
        assert.equal(response.status, 200);
        return decodeOverview(await response.json());
      };
      const first = read();
      const waitForGit = async () => {
        const limit = AbortSignal.timeout(10_000);
        while (!existsSync(entered)) await delay(25, undefined, { signal: limit });
      };
      const [cold] = await Promise.all([first, waitForGit()]);
      assert.equal(cold.repos.find(r => r.id === id)?.trustedHead, trustedHead);
      runtime.store.createMatrix({ id: 'live-change', title: 'New task', target: 'research', repoIds: [id] });
      const [entry, updated] = await Promise.all([
        fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5_000) }), read(),
      ]);
      assert.equal(entry.status, 200);
      assert.ok(updated.matrices.some(m => m.id === 'live-change'));
      assert.equal(readFileSync(entered, 'utf8').trim(), 'entered', 'Concurrent polls should share the outstanding read');

      writeFileSync(release, '');
      const until = AbortSignal.timeout(15_000);
      while ((await read()).repos.find(r => r.id === id)?.trustedHeadCommittedAt !== committedAt)
        await delay(100, undefined, { signal: until });
    } finally {
      writeFileSync(release, '');
      server.kill();
      await closed;
    }
  } finally {
    runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
