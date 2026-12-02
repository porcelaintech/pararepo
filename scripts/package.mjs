import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, realpath, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { appName, exists, fileIdentity, hashFile, inventory, mainModule, manifestFile, productId, resourcesPath, verifyBundle } from '../packaging/bundle.mjs';
import { copyPayload, installerFiles, planPayload, verifyAppPayload, verifyInstallerFiles } from './package-payload.mjs';

import { attachSparkle, configureUpdatePlist, notarizeUpdate, signCode, updateBuild } from '../packaging/update-build.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Capture the executing recipe when the controller loads, including when the
// installed bundle is later replaced while an existing MCP process stays alive.
const recipeInputs = ['scripts/package.mjs', 'scripts/package-payload.mjs', 'scripts/localize-edition.mjs', 'packaging/bundle.mjs', 'packaging/update-build.mjs'];
const recipeHashes = recipeInputs.map(file =>
  createHash('sha256').update(readFileSync(join(root, file))).digest('hex'));

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 2, 2], ...options });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(command + ' stopped with ' + (signal ?? code)));
    });
  });
}

async function assertPinnedRecipe(sourceRoot) {
  for (const [index, file] of recipeInputs.entries()) {
    const pinned = join(sourceRoot, file);
    if (!await exists(pinned) || await hashFile(pinned) !== recipeHashes[index]) {
      throw new Error('Packaging recipe differs from the pinned source: ' + file +
        '. Run the build with the controller from that source.');
    }
  }
}

async function runtimeDistribution(requested) {
  const candidates = [];
  if (requested) candidates.push(resolve(requested));
  else {
    const tools = join(homedir(),'.codex','toolchains');
    if(await exists(tools)) {
      const entries=(await readdir(tools)).filter(x=>/^node-v22\.[\d.]+-darwin-arm64$/.test(x));
      entries.sort((a,b)=>b.localeCompare(a,'en',{numeric:true})).forEach(x=>candidates.push(join(tools,x)));
    }
    candidates.push(resolve(dirname(process.execPath),'..'));
  }
  for (const distribution of candidates) {
    const node=join(distribution,'bin','node');
    if (!await exists(join(distribution,'LICENSE')) || !await exists(node)) continue;
    const identity=JSON.parse(execFileSync(node,['-p','JSON.stringify({version:process.versions.node,arch:process.arch,platform:process.platform})'],{encoding:'utf8'}));
    const [major,minor]=identity.version.split('.').map(Number);
    if (major<22 || (major===22&&minor<18) || identity.arch!=='arm64' || identity.platform!=='darwin') continue;
    const linked=execFileSync('/usr/bin/otool',['-L',node],{encoding:'utf8'}).trim().split('\n').slice(1);
    if (linked.some(line=>!/^\s*\/(System\/Library|usr\/lib)\//.test(line))) continue;
    const build=execFileSync('/usr/bin/otool',['-l',node],{encoding:'utf8'});
    const minimumMacOS=build.match(/cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform 1\s+minos ([\d.]+)/)?.[1];
    if (!minimumMacOS || Number(minimumMacOS.split('.')[0]) < 11) continue;
    const npmRoot=join(distribution,'lib','node_modules','npm');
    if(!await exists(join(npmRoot,'LICENSE')) || !await exists(join(npmRoot,'bin','npm-cli.js'))) continue;
    const npmMeta=JSON.parse(await readFile(join(npmRoot,'package.json'),'utf8'));
    if(npmMeta.name!=='npm'||typeof npmMeta.version!=='string')continue;
    return {distribution,node,npmRoot,npmVersion:npmMeta.version,minimumMacOS,...identity};
  }
  throw new Error('Supply --runtime DIR for a self-contained Node >=22.18 macOS arm64 distribution with npm and its original licences.');
}
function gitInfo(sourceRoot) {
  function git(args) {
    try {return execFileSync('git',['-C',sourceRoot,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}
    catch{return null;}
  }
  const head=git(['rev-parse','--verify','HEAD']);
  const status=git(['status','--porcelain']);
  return {head,dirty:status===null?null:Boolean(status)};
}
export async function verifyAllChanges(sourceRoot) {
  const { LocalRuntime } = await import('../src/local.ts');
  const { authorityState } = await import('../src/workspaces.ts');
  const authority = authorityState(sourceRoot);
  if (!authority) throw new Error('All-changes packaging requires a registered repository.');
  const rt = new LocalRuntime();
  try {
    const head = rt.assertDesktopReleaseReady(authority.id);
    if (!head || head !== authority.observedHead || head !== authority.base || head !== authority.resources)
      throw new Error('Build from the received authority commit.');
    const {releaseCoverage} = await import('../src/archive.ts');
    return releaseCoverage(rt.store, authority.id, sourceRoot, head);
  } finally { rt.close(); }
}
async function buildAppIcon(sourceRoot, temp, resources) {
  const artwork = join(sourceRoot, 'ui', 'src', 'assets', 'pararepo-mark.svg');
  const iconset = join(temp, 'Pararepo.iconset');
  await mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
      await run('/usr/bin/sips', ['-s', 'format', 'png', '-z', pixels, pixels, artwork, '--out', join(iconset, name)]);
    }
  }
  await run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'Pararepo.icns')]);
}

// Build in a private copy of the fixed commit. Every compiler, resource and UI input
// comes from that copy even if another task advances or dirties any working tree.
async function buildFixedMacPackage(repository, head, options) {
  const {materializeSource} = await import('../src/evidence.ts');
  const scratch = await realpath(await mkdtemp(join(tmpdir(),'pararepo-fixed-build-')));
  try {
    const sourceRoot=join(scratch,'source');
    await materializeSource(repository,head,sourceRoot,scratch);
    await assertPinnedRecipe(sourceRoot);
    if (options.language === 'en') {
      const { localizeEnglishSource } = await import('./localize-edition.mjs');
      await localizeEnglishSource(sourceRoot);
    }
    return await assembleMacPackage({...options,sourceRoot,fixedHead:head});
  } finally { await rm(scratch,{force:true,recursive:true}); }
}
export function buildReceivedMacPackage(repository, coverage, options = {}) {
  return buildFixedMacPackage(repository, coverage.head, {...options, coverage});
}

export async function buildMacPackage({sourceRoot=root, outDir=join(root,'dist'), runtimeDir, format='dmg', scope='candidate', language}={}) {
  if (!['all-changes','candidate'].includes(scope)) throw new Error('Unknown package scope.');
  installerFiles(language);
  const options = {outDir,runtimeDir,format,language};
  if (scope === 'all-changes') return buildReceivedMacPackage(sourceRoot,await verifyAllChanges(sourceRoot),options);
  if (language) {
    const {head, dirty} = gitInfo(sourceRoot);
    if (!head || dirty !== false) throw new Error('Commit the edition source before building a language-specific installer.');
    return buildFixedMacPackage(sourceRoot,head,options);
  }
  await assertPinnedRecipe(sourceRoot);
  return assembleMacPackage({sourceRoot,outDir,runtimeDir,format});
}
async function compileReceivedUi(source,runtime) {
  const {seedOfflinePackages}=await import('../src/evidence.ts');
  const home=join(dirname(source),'build-home');
  const cache=join(home,'cache'), temp=join(home,'tmp'), ui=join(source,'ui');
  await mkdir(temp,{recursive:true});
  await seedOfflinePackages(ui,cache);
  const distribution=await realpath(runtime.distribution);
  const writable=[home,join(ui,'node_modules'),join(ui,'dist')];
  const readable=[source,home,distribution,'/usr','/System','/Library/Apple','/bin','/dev'];
  const within=paths=>paths.map(p=>'(subpath '+JSON.stringify(p)+')').join(' ');
  const policy=['(version 1)','(deny default)','(allow process-exec process-fork sysctl-read file-read-metadata)',
    '(allow file-read* (literal "/") '+within(readable)+')','(allow file-write* '+within(writable)+' (literal "/dev/null"))'].join('\n');
  const options={cwd:source,stdio:['ignore',2,2],env:{HOME:home,LC_ALL:'C',TMPDIR:temp,
    PATH:join(distribution,'bin')+':/usr/bin:/bin',npm_config_userconfig:'/dev/null',npm_config_cache:cache}};
  const npm=join(distribution,'lib','node_modules','npm','bin','npm-cli.js');
  const invoke=args=>run('/usr/bin/sandbox-exec',['-p',policy,runtime.node,npm,...args],options);
  await invoke(['ci','--prefix','ui','--offline','--ignore-scripts','--no-audit','--no-fund']);
  await invoke(['run','build:ui']);
}
async function verifyArchive(artifact, format, temp, folder, encoded, plan, guideName) {
  const inspection = join(temp, 'archive-inspection');
  await mkdir(inspection);
  async function check(wrapped) {
    const app = join(wrapped, appName);
    if (await readFile(manifestFile(app), 'utf8') !== encoded)
      throw new Error('Packaged application manifest differs from the verified build.');
    await verifyBundle(app);
    await verifyInstallerFiles(wrapped, plan);
    return readFile(join(wrapped, guideName));
  }
  if (format === 'zip') {
    await run('/usr/bin/unzip', ['-q', artifact, '-d', inspection]);
    return check(join(inspection, folder));
  }
  await run('/usr/bin/hdiutil', ['verify', '-quiet', artifact]);
  await run('/usr/bin/hdiutil', [
    'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', inspection, artifact,
  ], { stdio: 'ignore' });
  try {
    if (await readlink(join(inspection, 'Applications')) !== '/Applications')
      throw new Error('Packaged disk image has an invalid Applications link.');
    return await check(inspection);
  } finally {
    await run('/usr/bin/hdiutil', ['detach', inspection], { stdio: 'ignore' });
  }
}

async function assembleMacPackage({sourceRoot, outDir, runtimeDir, format='dmg', coverage, fixedHead, language = 'zh'}) {
  if(process.platform!=='darwin'||process.arch!=='arm64') throw new Error('Build this target on an Apple Silicon Mac.');
  if (!['dmg','zip'].includes(format)) throw new Error('Expected the dmg or zip format.');
  const update = updateBuild();
  if (update && (format !== 'dmg' || !fixedHead))
    throw new Error('Build updater-enabled applications as language-specific DMGs from a fixed commit.');
  sourceRoot = await realpath(sourceRoot);
  const runtime=await runtimeDistribution(runtimeDir);
  const {guideName, publishedGuideName} = installerFiles(language);
  if (fixedHead) await compileReceivedUi(sourceRoot,runtime);
  if(!await exists(join(sourceRoot,'src','cli.ts')) || !await exists(join(sourceRoot,'ui','dist','index.html'))) {
    throw new Error('Build the UI and supply the completed CLI before packaging.');
  }
  const pkg=JSON.parse(await readFile(join(sourceRoot,'package.json'),'utf8'));
  if(pkg.name!=='pararepo' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(pkg.version)) throw new Error('Invalid product version.');
  if (update && !update.testHome && !/^\d+\.\d+\.\d+$/.test(pkg.version))
    throw new Error('Public updater builds require a stable product version.');
  const plan = await planPayload(sourceRoot, runtime, format, Boolean(fixedHead), language);
  const temp=await mkdtemp(join(tmpdir(),'pararepo-package-'));
  const folder='Pararepo-'+pkg.version+'-macOS-arm64-'+language;
  const wrapped=join(temp,folder), app=join(wrapped,appName), resources=resourcesPath(app);
  try {
    await copyPayload(wrapped, plan);
    const generated = ['Contents/Info.plist', 'Contents/MacOS/Pararepo', 'Contents/Resources/Pararepo.icns'];
    for(const name of ['npm','npx']) {
      const wrapper=join(resources,'runtime','bin',name);
      generated.push('Contents/Resources/runtime/bin/' + name);
      await writeFile(wrapper,'#!/bin/sh\nset -eu\nhere=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nPATH="$here:$PATH"\nexport PATH\nexec "$here/node" "$here/../lib/node_modules/npm/bin/'+name+'-cli.js" "$@"\n',{mode:0o755});
    }
    const desktop=join(sourceRoot,'packaging');
    const info=(await readFile(join(desktop,'Info.plist'),'utf8'))
      .replaceAll('PACKAGE_VERSION',pkg.version)
      .replaceAll('MINIMUM_MACOS_VERSION',runtime.minimumMacOS);
    const plist = join(app, 'Contents', 'Info.plist');
    await writeFile(plist, info);
    if (update) configureUpdatePlist(plist, update, language);
    await buildAppIcon(sourceRoot, temp, resources);
    const executable = join(app,'Contents','MacOS','Pararepo');
    await mkdir(dirname(executable),{recursive:true});
    await run('/usr/bin/xcrun',[
      'swiftc','-parse-as-library','-O','-target','arm64-apple-macos'+runtime.minimumMacOS,
      '-framework','AppKit','-framework','WebKit',
      ...(update ? ['-F', update.sparkle, '-framework', 'Sparkle', '-Xlinker', '-rpath',
        '-Xlinker', '@loader_path/../Frameworks'] : []),
      ...(update?.testHome ? ['-D', 'PARAREPO_UPDATE_TEST', join(desktop, 'UpdateTestDriver.swift')] : []), join(desktop,'Pararepo.swift'),'-o',executable,
    ],{stdio:['ignore',2,2]});
    if (format === 'dmg') await symlink('/Applications',join(wrapped,'Applications'));
    for (const file of generated) {
      const destination = join(appName, file);
      plan.set(destination, { expected: await fileIdentity(join(app, file), destination) });
    }
    verifyAppPayload(await inventory(app), plan);
    if (update) await attachSparkle(app, update, run);
    const files = await inventory(app, Boolean(update));
    await verifyInstallerFiles(wrapped, plan);
    const manifest={
      format:update ? 2 : 1, product:productId, version:pkg.version, language, target:'darwin-arm64', minimumMacOS:runtime.minimumMacOS, source:fixedHead ? {head:fixedHead,dirty:false} : gitInfo(sourceRoot),
      runtime:{name:'Node.js',version:runtime.version,license:'Contents/Resources/runtime/LICENSE',
        npm:{version:runtime.npmVersion,license:'Contents/Resources/runtime/lib/node_modules/npm/LICENSE'}},
      ...(coverage && {coverage}),
      ...(update && { update: { build: update.build, feed: update.feedBase + '/' + language + '/appcast.xml',
        publicKey: update.key, test: Boolean(update.testHome) } }),
      files,
    };
    const encoded=JSON.stringify(manifest,null,2)+'\n';
    await writeFile(manifestFile(app),encoded);
    if (update) await signCode(app, update, run);
    const artifact=join(temp,folder+'.'+format);
    if (format === 'zip') await run('/usr/bin/zip',['-q','-X','-r',artifact,folder],{cwd:temp});
    else await run('/usr/bin/hdiutil',[
      'create','-quiet','-fs','HFS+','-format','UDZO','-volname','Pararepo','-srcfolder',wrapped,artifact,
    ],{stdio:['ignore',2,2]});
    if (update) await notarizeUpdate(artifact, update, run);
    const guide = await verifyArchive(artifact, format, temp, folder, encoded, plan, guideName);
    const digest=await hashFile(artifact);
    const dest=join(outDir,basename(artifact));
    const guidePath = join(outDir, publishedGuideName(pkg.version));
    await mkdir(outDir,{recursive:true});
    const staged=await mkdtemp(join(outDir,'.build-'));
    try {
      await copyFile(artifact,join(staged,basename(artifact)));
      await writeFile(join(staged,'sha'),digest+'  '+basename(artifact)+'\n');
      await writeFile(join(staged,'manifest'),encoded);
      const stagedGuide = join(staged, basename(guidePath));
      await writeFile(stagedGuide, guide);
      if (await hashFile(stagedGuide) !== plan.get(guideName).expected.sha256)
        throw new Error('Published installation guide differs from the packaged guide.');
      await rename(stagedGuide,guidePath);
      await rename(join(staged,'sha'),dest+'.sha256');
      await rename(join(staged,'manifest'),dest+'.manifest.json');
      await rename(join(staged,basename(artifact)),dest);
    } finally {await rm(staged,{recursive:true,force:true});}
    return {path:dest,guidePath,sha256:digest,bytes:(await lstat(dest)).size,version:pkg.version,runtime:runtime.version,files:manifest.files.length,source:manifest.source};
  } finally {await rm(temp,{recursive:true,force:true});}
}
if(mainModule(import.meta.url)) {
  const options={};
  for(let i=2;i<process.argv.length;i+=2) {
    const key=process.argv[i], value=process.argv[i+1];
    if(!value||!['--out','--runtime','--format','--scope','--language'].includes(key)) throw new Error('Usage: node scripts/package.mjs [--out DIR] [--runtime DIR] [--format dmg|zip] [--scope candidate|all-changes] [--language en|zh]');
    if(key==='--out') options.outDir=resolve(value);
    else if(key==='--runtime') options.runtimeDir=resolve(value);
    else if(key==='--language') options.language=value;
    else if(key==='--scope') options.scope=value;
    else options.format=value;
  }
  console.log(JSON.stringify(await buildMacPackage(options),null,2));
}
