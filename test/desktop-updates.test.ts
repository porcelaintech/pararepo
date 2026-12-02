import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configureUpdatePlist, updateBuild } from '../packaging/update-build.mjs';

const publicKey = Buffer.alloc(32, 7).toString('base64');
const signedRelease = {
  PARAREPO_SPARKLE_DIR: '/opt/sparkle',
  PARAREPO_UPDATE_BUILD: '1102',
  PARAREPO_UPDATE_PUBLIC_KEY: publicKey,
  PARAREPO_DEVELOPER_ID: 'Developer ID Application: Fixture',
  PARAREPO_NOTARY_PROFILE: 'fixture',
};

test('public update builds require signing and a valid update identity', () => {
  assert.equal(updateBuild({}), null);
  assert.throws(() => updateBuild({...signedRelease, PARAREPO_DEVELOPER_ID: '-'}), /PARAREPO_DEVELOPER_ID/);
  assert.throws(() => updateBuild({...signedRelease, PARAREPO_NOTARY_PROFILE: ''}), /NOTARY_PROFILE/);
  assert.throws(() => updateBuild({...signedRelease, PARAREPO_UPDATE_PUBLIC_KEY: 'invalid'}), /PUBLIC_KEY/);
  assert.throws(() => updateBuild({...signedRelease, PARAREPO_UPDATE_BUILD: '0'}), /UPDATE_BUILD/);
});

test('each macOS edition trusts its own signed feed and verifies updates before extraction', {
  skip: process.platform !== 'darwin',
}, t => {
  const scratch = mkdtempSync(join(tmpdir(), 'pararepo-update-plist-'));
  t.after(() => rmSync(scratch, {recursive:true, force:true}));
  const update = updateBuild(signedRelease);
  assert.ok(update);
  for (const language of ['zh', 'en']) {
    const plist = join(scratch, language + '.plist');
    copyFileSync(new URL('../packaging/Info.plist', import.meta.url), plist);
    configureUpdatePlist(plist, update, language);
    const values = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], {encoding:'utf8'}));
    assert.equal(values.CFBundleIdentifier, 'local.pararepo.dashboard');
    assert.equal(values.CFBundleVersion, '1102');
    assert.equal(values.SUFeedURL, 'https://porcelaintech.github.io/pararepo-releases/updates/' + language + '/appcast.xml');
    assert.equal(values.SUPublicEDKey, publicKey);
    assert.equal(values.SURequireSignedFeed, true);
    assert.equal(values.SUVerifyUpdateBeforeExtraction, true);
    assert.equal(values.SUAllowsAutomaticUpdates, false);
    assert.equal(values.SUEnableSystemProfiling, false);
    assert.equal(values.PararepoUpdateTestHome, undefined);
  }
});
