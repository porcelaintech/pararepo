import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { localizeEnglishSource } from '../scripts/localize-edition.mjs';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pararepo-english-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['src', 'packaging', 'ui/src', 'ui/licenses', 'translations/en'])
    await mkdir(join(root, dir), { recursive: true });
  const put = (file: string, contents: string) => writeFile(join(root, file), contents);
  const get = (file: string) => readFile(join(root, file), 'utf8');
  await put('README.md', '中文');
  await put('README.en.md', 'English manual');
  await put('ui/licenses/NOTICE.md', 'UI notices');
  await put('ui/index.html', '<html lang="en">');
  await put('packaging/first-open.pdf', 'Chinese guide');
  await put('translations/en/first-open.pdf', 'English guide');
  await put('src/messages.ts', '中文 | 中文版 | X?*+.^$([]){}\\ | X');
  const catalog = {
    'src/messages.ts': {
      '中文': 'X',
      '中文版': 'English edition',
      'X?*+.^$([]){}\\': '$&',
      'X': 'Y',
    },
  };
  await put('translations/en/service.json', JSON.stringify(catalog));
  return { root, put, get };
}

test('builds only the selected language with longest-first literal, single-pass substitutions', async t => {
  const { root, get } = await fixture(t);
  await localizeEnglishSource(root);
  assert.equal(await get('src/messages.ts'), 'X | English edition | $& | Y');
  assert.equal(await get('README.md'), 'English manual');
  assert.equal(await get('packaging/first-open.pdf'), 'English guide');
});

test('stale, duplicate and missing translations abort before writing any files', async t => {
  const { root, put, get } = await fixture(t);
  await put('translations/en/extra.json', '{"src/messages.ts":{"X":"unused duplicate"}}');
  await assert.rejects(localizeEnglishSource(root), /Duplicate translation in src\/messages/);
  await put('translations/en/extra.json', '{"src/messages.ts":{"one":"first","one":"duplicate"}}');
  await assert.rejects(localizeEnglishSource(root), /Duplicate translation key/);
  await put('translations/en/extra.json', '{"src/messages.ts":{"stale text":"new text"}}');
  await assert.rejects(localizeEnglishSource(root), /Unused English translation/);
  await put('translations/en/extra.json', '{}');
  await put('ui/src/new-view.tsx', 'export const title = "未翻译"');
  await assert.rejects(localizeEnglishSource(root), /Untranslated Chinese text.*new-view\.tsx:1/);
  assert.equal(await get('README.md'), '中文');
  assert.equal(await get('packaging/first-open.pdf'), 'Chinese guide');
});

test('rejects worktrees, escaping catalog targets and linked files', async t => {
  const { root, put } = await fixture(t);
  await put('.git', 'gitdir: example');
  await assert.rejects(localizeEnglishSource(root), /exported source copy/);
  await rm(join(root, '.git'));
  await put('translations/en/extra.json', '{"src/../README.md":{"old":"new"}}');
  await assert.rejects(localizeEnglishSource(root), /Invalid translation target/);
  await rm(join(root, 'translations/en/extra.json'));
  await symlink(join(root, 'README.en.md'), join(root, 'src/link.ts'));
  await assert.rejects(localizeEnglishSource(root), /private regular file/);
});
