import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildMacPackage } from '../scripts/package.mjs';
import { installerFiles } from '../scripts/package-payload.mjs';
import { appName, appEntry, exists, inventory, manifestFile, resourcesPath, runtimePath, verifyBundle } from './bundle.mjs';

const exec=promisify(execFile);
const source=fileURLToPath(new URL('../',import.meta.url));
const temp=await mkdtemp(join(tmpdir(),'pararepo-installer-test-'));
const home=join(temp,'temporary-user');
const app=join(home,'Applications',appName);
const environment={HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:temp,PARAREPO_HOME:join(home,'.pararepo'),CODEX_HOME:join(home,'.codex'),CLAUDE_CONFIG_DIR:join(home,'.claude')};
let distribution;
async function command(path,args) {
  return await exec(path,args,{env:environment,cwd:temp,timeout:30000,maxBuffer:1024*1024});
}
async function remoteSettings() {
  const localAddresses=await lookup('localhost.',{all:true});
  assert.ok(localAddresses.length && localAddresses.every(item=>item.address==='::1' || item.address==='127.0.0.1'));
  const cert=join(temp,'authority.pem'),key=join(temp,'authority.key'),config=join(temp,'authority.cnf');
  await writeFile(config,'[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=localhost\n[v3]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=critical,CA:TRUE\n');
  await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,'-keyout',key,'-out',cert]);
  const readToken=randomBytes(32).toString('hex'), writeToken=randomBytes(32).toString('hex');
  const shared=spawn(runtimePath(app),[appEntry(app),'serve','--host','localhost.','--port','0'],{
    env:{...environment,PARAREPO_TLS_KEY_FILE:key,PARAREPO_TLS_CERT_FILE:cert,PARAREPO_READ_TOKEN:readToken,PARAREPO_WRITE_TOKEN:writeToken},
    cwd:temp,stdio:['ignore','pipe','pipe'],
  });
  const exited=new Promise(done=>shared.on('close',done));
  const lines=createInterface({input:shared.stdout});shared.stderr.resume();
  try{
    const line=await new Promise((ok,fail)=>{
      const timer=setTimeout(()=>fail(new Error('Shared CLI did not start')),10000);
      lines.once('line',l=>{clearTimeout(timer);ok(l);});shared.once('error',e=>{clearTimeout(timer);fail(e);});
      shared.once('exit',()=>{clearTimeout(timer);fail(new Error('Shared CLI exited before startup'));});
    });
    const {url}=JSON.parse(line),ca=await readFile(cert);
    async function check(urlPath,token){
      return await new Promise((ok,fail)=>{
        const req=httpsRequest(new URL(urlPath,url),{ca,servername:'localhost',headers:token?{Authorization:'Bearer '+token}:{}},res=>{
          res.resume();res.on('end',()=>ok(res.statusCode));
        });req.on('error',fail);req.end();
      });
    }
    assert.equal(await check('/api/overview'),401);
    assert.equal(await check('/api/overview',readToken),200);
    assert.equal(await check('/settings',writeToken),404);
    assert.equal(await check('/api/local/agents',writeToken),404);
  }finally{lines.close();shared.kill('SIGTERM');await exited;}
}
try {
  await mkdir(home,{recursive:true});
  const zip=process.argv[2]?resolve(process.argv[2]):(await buildMacPackage({
    sourceRoot:source,outDir:join(temp,'packaged'),format:'zip',
  })).path;
  const extracted=join(temp,'extracted'); await mkdir(extracted);
  await exec('/usr/bin/unzip',['-q',zip,'-d',extracted]);
  const names=await readdir(extracted);
  assert.equal(names.length,1);
  distribution=join(extracted,names[0]);
  const distributable=join(distribution,appName);
  const m=await verifyBundle(distributable);
  const { guideName, publishedGuideName, commandNames } = installerFiles(m.language);
  const guide = await readFile(join(distribution, guideName));
  assert.equal(guide.subarray(0,5).toString(), '%PDF-');
  assert.deepEqual(await readFile(join(dirname(zip), publishedGuideName(m.version))), guide);
  assert.match(m.runtime.version,/^\d+\./);
  const [install, uninstall, rollback] = commandNames.map(name => join(distribution, name));
  await command(install,['--no-open']); await command(install,['--no-open']);
  assert.equal(await exists(join(home,'.codex','hooks.json')),false);
  assert.equal(await exists(join(home,'.claude','settings.json')),false);
  const bundledNpm=join(resourcesPath(app),'runtime','bin','npm');
  assert.equal((await command(bundledNpm,['--version'])).stdout.trim(),m.runtime.npm.version);
  const offline=join(temp,'offline-check');await mkdir(offline);
  await writeFile(join(offline,'package.json'),JSON.stringify({name:'offline-check',version:'1.0.0',scripts:{test:'node -e "process.stdout.write(process.version)"'}}));
  assert.ok((await command(bundledNpm,['--offline','--prefix',offline,'run','test'])).stdout.includes('v'+m.runtime.version));
  assert.ok(await exists(join(app,'Contents','MacOS','Pararepo')));
  const [opened, simultaneous]=await Promise.all([
    command(join(app,'Contents','MacOS','Pararepo'),['--no-open']),
    command(join(app,'Contents','MacOS','Pararepo'),['--no-open']),
  ]);
  const origin=opened.stdout.trim();
  assert.equal(simultaneous.stdout.trim(),origin);
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(origin+'/api/overview')).status,200);
  if(process.argv[2]){
    const page=await fetch(origin+'/settings');
    assert.match(await page.text(),/<!doctype html>/i);
    const discovery=await (await fetch(origin+'/api/local/agents')).json();
    assert.ok(Array.isArray(discovery.hosts) && discovery.hosts.every(h=>Object.hasOwn(h,'configured')));
    assert.equal(typeof discovery.csrfToken,'string');
    assert.equal((await fetch(origin+'/api/local/agents/codex/connect',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'})).status,403);
    assert.equal(await exists(join(home,'.codex','hooks.json')),false);
    await remoteSettings();
    if(process.env.PARAREPO_TEST_LAUNCH_SERVICES==='1') {
      const out=join(temp,'launchservices.out'),err=join(temp,'launchservices.err');
      const vars=Object.entries(environment).flatMap(([k,v])=>['--env',k+'='+v]);
      await exec('/usr/bin/open',['-n','-g','-W','--stdout',out,'--stderr',err,...vars,'-a',app,'--args','--no-open'],{timeout:20000});
      assert.equal((await readFile(out,'utf8')).trim(),origin);
      assert.equal((await fetch(origin+'/api/overview')).status,200);
    }
  }
  assert.equal((await command(join(app,'Contents','MacOS','Pararepo'),['--no-open'])).stdout.trim(),origin);
  // Updating from a separately manifested fixture exercises backup storage and recovery.
  const doc=join(resourcesPath(distributable),'app','README.md');
  await writeFile(doc,(await readFile(doc,'utf8'))+'\nInstaller regression marker.\n');
  await assert.rejects(command(install,['--no-open']));
  const original=await readFile(join(resourcesPath(app),'app','README.md'),'utf8');
  const updatedManifest={...m,files:await inventory(distributable)};
  await writeFile(manifestFile(distributable),JSON.stringify(updatedManifest,null,2)+'\n');
  await command(install,['--no-open']);
  assert.notEqual(await readFile(join(resourcesPath(app),'app','README.md'),'utf8'),original);
  await command(rollback,['--no-open']);
  assert.equal(await readFile(join(resourcesPath(app),'app','README.md'),'utf8'),original);
  await command(uninstall,['--no-open']);
  assert.equal(await exists(app),false);
  await command(rollback,['--no-open']);
  assert.ok(await verifyBundle(app));
  console.log(JSON.stringify({status:'passed',source:process.argv[2]?'product archive':'local source candidate',checks:[
    'bundled npm offline execution and original licences','offline archive integrity and isolated user installation','install without changing agent config','idempotent reinstall',
    'open bundled runtime dashboard and reuse existing process','reject modified archive','restore prior app after upgrade','uninstall and restore',
    ...(process.argv[2]?['installed local Agent discovery and CSRF check','installed shared TLS read access with local agent settings excluded']:[]),
    ...(process.argv[2] && process.env.PARAREPO_TEST_LAUNCH_SERVICES==='1'?['macOS LaunchServices opened the installed app under the isolated user']:[]),
  ]},null,2));
} finally {
  if(await exists(app)) {
    try {
      const cleanup=join(resourcesPath(app),'launcher','manage.mjs');
      await command(join(resourcesPath(app),'runtime','bin','node'),[cleanup,'uninstall','--no-open']);
    } catch { /* Temporary data cleanup follows. */ }
  }
  await rm(temp,{recursive:true,force:true});
}
