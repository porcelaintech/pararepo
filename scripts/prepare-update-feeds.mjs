import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { hashFile } from '../packaging/bundle.mjs';
import { updateFeedBase } from '../packaging/update-build.mjs';

const languages = ['zh', 'en'];
const releases = 'https://github.com/porcelaintech/pararepo-releases/releases';
const [version, assetDir, releaseNotesDir, outputDir] = process.argv.slice(2);
const sparkle = process.env.PARAREPO_SPARKLE_DIR;
if (!version || !/^\d+\.\d+\.\d+$/.test(version) || !assetDir || !releaseNotesDir || !outputDir || !sparkle) {
  throw new Error('Set PARAREPO_SPARKLE_DIR and run: node scripts/prepare-update-feeds.mjs VERSION ASSET_DIR NOTES_DIR OUTPUT_DIR');
}

const assets = await Promise.all(languages.map(async language => {
  const file = join(resolve(assetDir), 'Pararepo-' + version + '-macOS-arm64-' + language + '.dmg');
  const checksum = await readFile(file + '.sha256', 'utf8');
  const manifest = JSON.parse(await readFile(file + '.manifest.json', 'utf8'));
  if (checksum !== await hashFile(file) + '  ' + basename(file) + '\n' ||
      manifest.format !== 2 || manifest.language !== language || manifest.version !== version ||
      manifest.update?.test !== false || manifest.update.feed !== updateFeedBase + '/' + language + '/appcast.xml' ||
      manifest.source?.dirty !== false || !manifest.source.head)
    throw new Error('Expected an intact public updater DMG and matching manifest: ' + file);
  execFileSync('/usr/bin/xcrun', ['stapler', 'validate', file], {stdio: 'inherit'});
  const notes = join(resolve(releaseNotesDir), language + '.html');
  if (!(await stat(notes)).isFile() || !(await readFile(notes, 'utf8')).trim())
    throw new Error('Provide release notes for ' + language);
  return {language, file, manifest, notes};
}));
const [zh, en] = assets.map(asset => asset.manifest);
if (zh.update.build !== en.update.build || zh.update.publicKey !== en.update.publicKey ||
    zh.source.head !== en.source.head)
  throw new Error('Build both editions from the same source, build number and signing key.');

const key = process.env.PARAREPO_UPDATE_KEY_FILE;
const account = process.env.PARAREPO_UPDATE_KEY_ACCOUNT ?? 'pararepo-updates';
const keyArgs = key ? ['--ed-key-file', resolve(key)] : ['--account', account];
const output = resolve(outputDir);
await mkdir(output, {recursive: true});
const stage = await mkdtemp(join(output, '.appcasts-'));
try {
  for (const {language, file, notes} of assets) {
    const dir = join(stage, language);
    await mkdir(dir);
    await copyFile(file, join(dir, basename(file)));
    await copyFile(notes, join(dir, basename(file, '.dmg') + '.html'));
    execFileSync(join(sparkle, 'bin', 'generate_appcast'), [
      ...keyArgs, '--maximum-deltas', '0', '--embed-release-notes',
      '--download-url-prefix', releases + '/download/v' + version + '/',
      '--link', releases + '/tag/v' + version, '-o', join(dir, 'appcast.xml'), dir,
    ], {stdio: 'inherit'});
    execFileSync(join(sparkle, 'bin', 'sign_update'), [
      ...keyArgs, '--verify', join(dir, 'appcast.xml'),
    ], {stdio: 'inherit'});
  }
  for (const language of languages) {
    const dir = join(output, language);
    await mkdir(dir, {recursive: true});
    await rename(join(stage, language, 'appcast.xml'), join(dir, 'appcast.xml'));
  }
} finally {
  await rm(stage, {recursive: true, force: true});
}
