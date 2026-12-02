import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile, mkdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  appEntry, appName, thisBundle, runtimePath, launcherState, mainModule, writeState, inspectBundle,
  manifestFile, hashFile, installedBundle,
} from './bundle.mjs';

function fingerprint(pid, app) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const cmd = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], {encoding:'utf8',stdio:['ignore','pipe','ignore']});
    if (!cmd.includes(appEntry(app) + ' serve --host 127.0.0.1 --port 0')) return null;
    return createHash('sha256').update(cmd.trim()).digest('hex');
  } catch { return null; }
}
function localURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Unexpected dashboard address.');
  return url.origin;
}
export async function activeRecord() {
  try {
    const record = JSON.parse(await readFile(join(launcherState(), 'server.json'), 'utf8'));
    if (!record.fingerprint || fingerprint(record.pid, record.app) !== record.fingerprint) return null;
    localURL(record.url);
    return record;
  } catch { return null; }
}
async function stopRecord(record, waitForOperations = false) {
  if (fingerprint(record.pid,record.app) !== record.fingerprint) return;
  try { process.kill(record.pid, 'SIGTERM'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  for (let i=0; (waitForOperations || i<50) && fingerprint(record.pid, record.app) === record.fingerprint; i++) {
    await new Promise(done => setTimeout(done, 100));
  }
  if (fingerprint(record.pid, record.app) === record.fingerprint) throw new Error('Pararepo 服务正在结束当前操作，请稍候重试。');
  await unlink(join(launcherState(), 'server.json')).catch(()=>{});
}
export async function stopDashboard(app, build, waitForOperations = false) {
  try { app = await realpath(app); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  return withLauncherLock(async () => {
    const record = await activeRecord();
    if (!record || record.app !== app || (build && record.build !== build)) return;
    await stopRecord(record, waitForOperations);
  });
}

async function canReplacePreviousPersonalCopy(active, app) {
  // A DMG may install in /Applications while the first ZIP lived in ~/Applications.
  // Only the dashboard child of our known, previously installed app may be replaced.
  if (app !== '/Applications/' + appName) return false;
  try {
    if (active.app !== await realpath(installedBundle())) return false;
    await inspectBundle(active.app);
    return true;
  } catch { return false; }
}
export async function verifyDashboardEntry(origin, manifest) {
  const expected = manifest.files.find(file => file.file === 'Contents/Resources/app/ui/dist/index.html');
  if (!expected) throw new Error('The application manifest has no dashboard entry.');
  const response = await fetch(localURL(origin) + '/', {signal:AbortSignal.timeout(5000), redirect:'error'});
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Dashboard service returned ' + response.status);
  }
  const entry = Buffer.from(await response.arrayBuffer());
  if (entry.length !== expected.bytes || createHash('sha256').update(entry).digest('hex') !== expected.sha256)
    throw new Error('The running dashboard differs from the installed application.');
}

async function startOrReuse(app) {
  const manifest = await inspectBundle(app);
  const build = await hashFile(manifestFile(app));
  const record = await activeRecord();
  let active = record;
  if (active && active.app !== app && !await canReplacePreviousPersonalCopy(active, app)) {
    throw new Error('另一个已安装的 Pararepo 正在运行，请退出后再打开此版本。');
  }
  if (active && (active.app !== app || active.build !== build)) {
    await stopRecord(active);
    active = null;
  }
  if (active) {
    try {
      // The overview may wait on a paired authority. Reuse is a local
      // application check and must remain independent of that upstream.
      await verifyDashboardEntry(active.url, manifest);
    } catch {
      await stopRecord(active);
      active = null;
    }
  }
  if (!active) {
    const log = await open(join(launcherState(), 'dashboard.log'), 'a', 0o600);
    // The desktop launcher always opens the private local UI even if started from a
    // terminal that also manages a shared TLS authority.
    const desktopEnvironment={...process.env};
    for(const key of ['PARAREPO_READ_TOKEN','PARAREPO_WRITE_TOKEN','PARAREPO_TLS_CERT_FILE','PARAREPO_TLS_KEY_FILE']) delete desktopEnvironment[key];
    const child = spawn(runtimePath(app), [appEntry(app), 'serve', '--host', '127.0.0.1', '--port', '0'], {
      cwd:join(app,'Contents','Resources','app'), env:desktopEnvironment, detached:true, stdio:['ignore','pipe',log.fd],
    });
    await log.close();
    try {
      const info = await new Promise((ok, fail) => {
        let response = '';
        const settle = callback => value => { clearTimeout(timer); callback(value); };
        const bad = settle(fail), ready = settle(ok);
        const timer = setTimeout(() => bad(new Error('The dashboard did not start in time. See its diagnostic log.')), 20000);
        child.once('error', bad);
        child.once('exit', code => bad(new Error('The dashboard exited (' + code + '). See its diagnostic log.')));
        child.stdout.on('data', part => {
          response += part.toString('utf8');
          if (response.length > 8192) { bad(new Error('Unexpected dashboard startup response.')); return; }
          if (!response.includes('\n')) return;
          try {
            const line = JSON.parse(response.split('\n')[0]);
            if (line.pid !== child.pid || (line.version && line.version !== manifest.version)) {
              throw new Error('Pararepo 服务身份或版本与当前应用不一致。');
            }
            ready({url:localURL(line.url), pid:line.pid});
          } catch (error) { bad(error); }
        });
      });
      const mark = fingerprint(info.pid,app);
      if (!mark) throw new Error('Could not verify the dashboard process identity.');
      active = {...info, app, build, version:manifest.version, fingerprint:mark};
      await writeState(join(launcherState(), 'server.json'), active);
      child.stdout.destroy();
      child.unref();
    } catch (error) {
      child.kill('SIGTERM');
      throw error;
    }
  }
  return active;
}

async function withLauncherLock(operation) {
  await mkdir(launcherState(), {recursive:true, mode:0o700});
  const lock = join(launcherState(),'opening.lock');
  // Two double-clicks may race before the receiving process has reported its address.
  // shlock identifies live owners and releases abandoned PID locks.
  let acquired=false;
  for (let i=0; i<220; i++) {
    try { execFileSync('/usr/bin/shlock',['-p',String(process.pid),'-f',lock],{stdio:'ignore'}); acquired=true; break; }
    catch { await new Promise(done=>setTimeout(done,100)); }
  }
  if(!acquired) throw new Error('Dashboard startup is already in progress. Try opening again shortly.');
  try { return await operation(); } finally {await unlink(lock).catch(()=>{});}
}

export async function launchDashboard(app) {
  app = await realpath(app);
  return withLauncherLock(() => startOrReuse(app));
}

if (mainModule(import.meta.url)) {
  const app = thisBundle();
  try {
    const action = process.argv[2];
    if (action === '--stop' || action === '--stop-for-update') {
      await stopDashboard(app, process.argv[3], action === '--stop-for-update');
    } else {
      const record = await launchDashboard(app);
      console.log(process.argv[2] === '--desktop-json' ? JSON.stringify({url:record.url,build:record.build}) : record.url);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Unable to start Pararepo.';
    console.error(message);
    process.exitCode=1;
  }
}
