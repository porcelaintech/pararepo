import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { installerFiles } from '../scripts/package-payload.mjs';
import { appName, exists, hashFile, manifestFile, verifyBundle } from './bundle.mjs';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
if (!process.argv[2]) throw new Error('Usage: node packaging/dmg-smoke.mjs <image.dmg> [previous.dmg|previous.zip]');
const image = resolve(process.argv[2]);
const previous = process.argv[3] ? resolve(process.argv[3]) : null;
const root = await mkdtemp(join(tmpdir(), 'pararepo-dmg-test-'));
const home = join(root, 'temporary-user');
const applications = join(home, 'Applications');
const installed = join(applications, appName);
const mount = join(root, 'image');
const appData = join(home, '.pararepo');
const launcherData = join(home, 'Library', 'Application Support', 'Pararepo', 'launcher');
const sentinel = join(appData, 'existing-data');
const environment = {
  HOME: home, TMPDIR: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  PARAREPO_HOME: appData, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'), DSH_HOME: join(home, '.dsh'),
};
const gate = { env:environment, cwd:root, timeout:40000, maxBuffer:1024*1024 };
const appExecutable = app => join(app, 'Contents', 'MacOS', 'Pararepo');
let attached = false;
let launchCount = 0;

async function assertPrivateConfigurationIsUntouched() {
  assert.equal(await exists(join(home,'.codex','hooks.json')),false);
  assert.equal(await exists(join(home,'.claude','settings.json')),false);
  assert.equal(await exists(join(home,'.dsh')),false);
  assert.equal(await readFile(sentinel,'utf8'),'retained\n');
}
async function checkCurrentImage(path, app, metadata) {
  const language = metadata.language ?? 'zh';
  const { guideName, publishedGuideName } = installerFiles(language);
  const actual = (await readdir(mount)).filter(name=>!name.startsWith('.')).sort();
  assert.deepEqual(actual,[guideName,'Applications',appName].sort());
  const guide = await readFile(join(mount, guideName));
  assert.equal(guide.subarray(0,5).toString(), '%PDF-');
  assert.deepEqual(await readFile(join(dirname(path), publishedGuideName(metadata.version))), guide);
  const prompt = language === 'en' ? /Drag Pararepo to Applications/ : /请将 Pararepo 拖入/;
  await assert.rejects(exec(appExecutable(app),['--verify-window'],gate),prompt);
}
async function installImage(path, checkRelease) {
  await mkdir(mount, {recursive:true});
  await exec('/usr/bin/hdiutil',['verify','-quiet',path],gate);
  await exec('/usr/bin/hdiutil',['attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,path],gate);
  attached = true;
  assert.equal(await readlink(join(mount,'Applications')),'/Applications');
  const unpacked = join(mount,appName);
  const metadata = await verifyBundle(unpacked);
  if (checkRelease) await checkCurrentImage(path, unpacked, metadata);
  const stage = join(applications,'.Pararepo-stage.app');
  await exec('/usr/bin/ditto',[unpacked,stage],gate);
  assert.equal(await hashFile(manifestFile(stage)), await hashFile(manifestFile(unpacked)));
  if (await exists(installed)) await rename(installed,join(applications,'.prior-version.app'));
  await rename(stage,installed);
  await exec('/usr/bin/hdiutil',['detach',mount],gate);
  attached=false;
  return metadata;
}
async function installZip(path) {
  const extract=join(root,'previous');
  await mkdir(extract);
  await exec('/usr/bin/unzip',['-q',path,'-d',extract],gate);
  const folder=(await readdir(extract))[0];
  await cp(join(extract,folder,appName),installed,{recursive:true,force:false,errorOnExist:true});
  return verifyBundle(installed);
}
async function startPrevious() {
  const metadata = previous.toLowerCase().endsWith('.dmg')
    ? await installImage(previous, false)
    : await installZip(previous);
  const oldExec = appExecutable(installed);
  const out=await exec(oldExec,['--no-open'],gate);
  const origin=out.stdout.trim();
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(origin+'/api/overview')).status,200);
  const record=JSON.parse(await readFile(join(launcherData,'server.json'),'utf8'));
  const build=await hashFile(manifestFile(installed));
  assert.equal(record.build,build);
  return {metadata,build,pid:record.pid,origin};
}
async function verifyNativeWindow() {
  const evidence='launchservices-'+(++launchCount);
  const out=join(root,evidence+'.out');
  const err=join(root,evidence+'.err');
  const environmentFlags=Object.entries(environment).flatMap(([key,value])=>['--env',key+'='+value]);
  await exec('/usr/bin/open',['-n','-g','-W','--stdout',out,'--stderr',err,...environmentFlags,
    '-a',installed,'--args','--verify-window'],gate);
  const detail = (await readFile(err,'utf8')).trim();
  assert.equal(detail,'');
  const proof=JSON.parse((await readFile(out,'utf8')).trim());
  assert.equal(proof.visible,true);
  assert.match(proof.title,/Pararepo/i);
  assert.match(proof.url,/^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.equal(await exists(join(launcherData,'server.json')),false);
  return proof;
}

try {
  await mkdir(applications,{recursive:true});
  await mkdir(appData);
  await writeFile(sentinel,'retained\n');
  const old=previous?await startPrevious():null;
  const metadata=await installImage(image, true);
  assert.equal(metadata.target,'darwin-arm64');
  const first=await exec(appExecutable(installed),['--no-open'],gate);
  const origin=first.stdout.trim();
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const record=JSON.parse(await readFile(join(launcherData,'server.json'),'utf8'));
  assert.equal(record.version,metadata.version);
  assert.equal(record.build,await hashFile(manifestFile(installed)));
  if (old) {
    assert.notEqual(record.build,old.build, 'The upgrade must supply a different build.');
    if (metadata.version === old.metadata.version) {
      assert.notEqual(metadata.language ?? 'zh',old.metadata.language ?? 'zh',
        'The same-version replacement must switch language.');
    }
    assert.notEqual(record.pid,old.pid);
    if (origin !== old.origin) await assert.rejects(fetch(old.origin+'/api/overview',{signal:AbortSignal.timeout(2500)}));
  }
  const settings=await fetch(origin+'/settings');
  assert.equal(settings.status,200);
  assert.equal(settings.headers.get('referrer-policy'),'same-origin');
  const html=await settings.text();
  assert.match(html,/<!doctype html>/i);
  assert.match(html, metadata.language === 'en' ? /<html lang="en">/ : /<html lang="zh-CN">/);
  await assertPrivateConfigurationIsUntouched();
  const native=await verifyNativeWindow();
  assert.equal(new URL(native.url).origin,origin);
  assert.equal(await exists(join(launcherData,'server.json')),false);
  await verifyNativeWindow();
  await assertPrivateConfigurationIsUntouched();
  const prior = old ? {version:old.metadata.version, language:old.metadata.language ?? 'zh', build:old.build} : null;
  console.log(JSON.stringify({status:'passed',version:metadata.version,language:metadata.language ?? 'zh',
    build:record.build,native,previous:prior,checks:[
    'Verified and mounted DMG with an Applications link and first-open PDF',
    'Copied intact app into isolated Applications and detached image',
    ...(old?['Replaced the running prior build in place while retaining data']:[]),
    'Loaded settings on the new local service',
    'Opened, closed and reopened the standalone WebKit window via LaunchServices without touching Agent configuration',
  ]},null,2));
} finally {
  if (attached) await exec('/usr/bin/hdiutil',['detach',mount],gate).catch(()=>{});
  if (await exists(installed)) {
    const launcher=JSON.stringify(fileURLToPath(new URL('open.mjs',import.meta.url)));
    await exec(process.execPath,['--input-type=module','-e','import {stopDashboard} from '+launcher+'; await stopDashboard(process.argv[1])',installed],gate).catch(()=>{});
  }
  await rm(root,{recursive:true,force:true});
}
