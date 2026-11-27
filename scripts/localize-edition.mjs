import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const catalogDir = 'translations/en';
const textRoots = ['src', 'ui/src', 'packaging'];
const standaloneText = ['ui/index.html', 'ui/licenses/NOTICE.md'];
const textFile = /\.(?:[cm]?[jt]sx?|json|html|css|svg|swift|command|sh|pl|plist|ya?ml|md|txt)$/i;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCatalog(raw, name) {
  const parsed = JSON.parse(raw);
  if (!isObject(parsed)) throw new Error('Expected a file map in ' + name);
  let keyCount = Object.keys(parsed).length;
  for (const [file, terms] of Object.entries(parsed)) {
    if (!isObject(terms) || !Object.keys(terms).length)
      throw new Error('Expected translation entries for ' + file + ' in ' + name);
    keyCount += Object.keys(terms).length;
  }
  // JSON.parse accepts duplicate keys and silently keeps their last value.
  // Count string tokens followed by a colon in the already validated JSON.
  const tokens = raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gs);
  let writtenKeys = 0;
  for (const token of tokens) if (token[1]) writtenKeys++;
  if (keyCount !== writtenKeys) throw new Error('Duplicate translation key in ' + name);
  return parsed;
}

function validTarget(file) {
  return !file.includes('\\') && !file.split('/').some(part => !part || part.startsWith('.')) &&
    (standaloneText.includes(file) || textRoots.some(dir => file.startsWith(dir + '/'))) && textFile.test(file);
}

async function regularFile(root, file) {
  const path = join(root, file);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path)
    throw new Error('Expected a private regular file: ' + file);
  return path;
}

async function readCatalogs(root) {
  const dir = join(root, catalogDir);
  if (await realpath(dir) !== dir) throw new Error('Unexpected linked translation directory.');
  const names = (await readdir(dir)).filter(name => name.endsWith('.json')).sort();
  if (!names.length) throw new Error('No English translation catalogs found.');
  const files = new Map();
  for (const name of names) {
    const path = await regularFile(root, join(catalogDir, name));
    for (const [file, terms] of Object.entries(parseCatalog(await readFile(path, 'utf8'), name))) {
      if (!validTarget(file)) throw new Error('Invalid translation target: ' + file);
      const entries = files.get(file) ?? new Map();
      for (const [original, translated] of Object.entries(terms)) {
        if (!original || typeof translated !== 'string') throw new Error('Invalid translation in ' + file);
        if (entries.has(original)) throw new Error('Duplicate translation in ' + file + ': ' + original);
        entries.set(original, translated);
      }
      files.set(file, entries);
    }
  }
  return files;
}

function translate(source, file, entries) {
  const originals = [...entries.keys()].sort((a, b) => b.length - a.length);
  const pattern = originals.map(value => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
  const unused = new Set(originals);
  const result = source.replace(new RegExp(pattern, 'gu'), match => {
    unused.delete(match);
    return entries.get(match);
  });
  if (unused.size) throw new Error('Unused English translation in ' + file + ': ' + unused.values().next().value);
  return result;
}

async function* productTextFiles(root, dir) {
  if (dir === 'src/hosts/deepseek/fixtures') return;
  const path = join(root, dir);
  if (await realpath(path) !== path) throw new Error('Unexpected linked product source: ' + dir);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = dir + '/' + entry.name;
    if (entry.isDirectory()) yield* productTextFiles(root, file);
    else if (textFile.test(file)) yield file;
  }
}

// The caller materializes a fixed commit into a disposable source directory.
// The signed/hashed package inputs and the compiled UI both come from this copy.
export async function localizeEnglishSource(sourceRoot) {
  const root = await realpath(sourceRoot);
  if (await lstat(join(root, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) throw new Error('English localization requires an exported source copy outside a Git checkout.');

  const changes = new Map();
  for (const [file, entries] of await readCatalogs(root)) {
    const path = await regularFile(root, file);
    changes.set(file, translate(await readFile(path, 'utf8'), file, entries));
  }
  for (const [target, source] of [['README.md', 'README.en.md'], ['packaging/first-open.pdf', catalogDir + '/first-open.pdf']]) {
    await regularFile(root, target);
    changes.set(target, await readFile(await regularFile(root, source)));
  }

  // Check uncatalogued files too, so a new screen or diagnostic cannot ship
  // with untranslated copy. Compatibility matchers may encode legacy text.
  const checked = ['README.md', ...standaloneText];
  for (const dir of textRoots) {
    for await (const file of productTextFiles(root, dir)) checked.push(file);
  }
  for (const file of checked) {
    const contents = changes.get(file) ?? await readFile(await regularFile(root, file), 'utf8');
    const matched = /\p{Script=Han}/u.exec(contents);
    if (matched) {
      const line = contents.toString().slice(0, matched.index).split('\n').length;
      throw new Error('Untranslated Chinese text in English edition: ' + file + ':' + line);
    }
  }
  for (const [file, contents] of changes) await writeFile(join(root, file), contents);
}
