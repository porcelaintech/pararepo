import { execFileSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';

export const sparkleRelease = '2.9.6';
export const updateFeedBase = 'https://porcelaintech.github.io/pararepo-releases/updates';

export function updateBuild(environment = process.env) {
  if (!environment.PARAREPO_SPARKLE_DIR) return null;
  const testHome = environment.PARAREPO_UPDATE_TEST_HOME;
  const build = environment.PARAREPO_UPDATE_BUILD;
  const key = environment.PARAREPO_UPDATE_PUBLIC_KEY;
  const identity = testHome ? '-' : environment.PARAREPO_DEVELOPER_ID;
  const notaryProfile = environment.PARAREPO_NOTARY_PROFILE;
  if (!/^[1-9][0-9]{0,8}$/.test(build ?? '') || !/^[A-Za-z0-9+/]{43}=$/.test(key ?? ''))
    throw new Error('Supply a positive PARAREPO_UPDATE_BUILD and the Sparkle PARAREPO_UPDATE_PUBLIC_KEY.');
  if (!testHome && (!identity?.startsWith('Developer ID Application: ') || !notaryProfile))
    throw new Error('Public updater builds require PARAREPO_DEVELOPER_ID and PARAREPO_NOTARY_PROFILE.');
  if (testHome && (!/^http:\/\/localhost:[0-9]+$/.test(environment.PARAREPO_UPDATE_TEST_ORIGIN ?? '') ||
      !/^\/private\/var\/folders\/|^\/private\/tmp\/|^\/tmp\//.test(testHome) ||
      !/^pararepo-upgrade\.[a-zA-Z0-9]+$/.test(basename(testHome))))
    throw new Error('Updater test builds require an isolated pararepo-upgrade.* directory and a localhost feed.');
  return {
    sparkle: resolve(environment.PARAREPO_SPARKLE_DIR),
    build, key, identity, notaryProfile, testHome,
    feedBase: testHome ? environment.PARAREPO_UPDATE_TEST_ORIGIN : updateFeedBase,
  };
}

export function configureUpdatePlist(plist, update, language) {
  const add = (...args) => execFileSync('/usr/bin/plutil', ['-insert', ...args, plist]);
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleVersion', '-string', update.build, plist]);
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleDevelopmentRegion', '-string', language === 'zh' ? 'zh-Hans' : 'en', plist]);
  add('SUFeedURL', '-string', update.feedBase + '/' + language + '/appcast.xml');
  add('SUPublicEDKey', '-string', update.key);
  add('SURequireSignedFeed', '-bool', 'YES');
  add('SUVerifyUpdateBeforeExtraction', '-bool', 'YES');
  add('SUAllowsAutomaticUpdates', '-bool', 'NO');
  add('SUEnableSystemProfiling', '-bool', 'NO');
  if (update.testHome) {
    execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string',
      'local.pararepo.updatetest.' + basename(update.testHome), plist]);
    add('PararepoUpdateTestHome', '-string', update.testHome);
    add('NSAppTransportSecurity', '-json', '{"NSAllowsLocalNetworking":true}');
    add('SUEnableAutomaticChecks', '-bool', 'NO');
  }
}

export async function attachSparkle(app, update, run) {
  const source = join(update.sparkle, 'Sparkle.framework');
  const framework = join(app, 'Contents', 'Frameworks', 'Sparkle.framework');
  const version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw',
    join(source, 'Resources', 'Info.plist')], {encoding: 'utf8'}).trim();
  if (version !== sparkleRelease) throw new Error('Expected Sparkle ' + sparkleRelease + ', got ' + version);
  await run('/usr/bin/ditto', [source, framework]);
  await run('/bin/cp', [join(update.sparkle, 'LICENSE'), join(app, 'Contents', 'Resources', 'Sparkle-LICENSE.txt')]);
  if (!update.testHome) {
    const current = join(framework, 'Versions', 'Current');
    for (const nested of [
      join(current, 'Autoupdate'),
      join(current, 'Updater.app'),
      join(current, 'XPCServices', 'Downloader.xpc'),
      join(current, 'XPCServices', 'Installer.xpc'),
      framework,
      join(app, 'Contents', 'Resources', 'runtime', 'bin', 'node'),
    ]) await signCode(nested, update, run);
  }
}

export async function signCode(path, update, run) {
  const options = update.testHome ? [] : ['--timestamp', '--options', 'runtime', '--preserve-metadata=entitlements'];
  await run('/usr/bin/codesign', ['--force', '--sign', update.identity, ...options, path]);
}

export async function notarizeUpdate(dmg, update, run) {
  if (update.testHome) return;
  await run('/usr/bin/codesign', ['--force', '--sign', update.identity, '--timestamp', dmg]);
  await run('/usr/bin/xcrun', ['notarytool', 'submit', dmg, '--keychain-profile', update.notaryProfile, '--wait']);
  await run('/usr/bin/xcrun', ['stapler', 'staple', dmg]);
  await run('/usr/bin/xcrun', ['stapler', 'validate', dmg]);
}
