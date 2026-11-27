import { cp, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import {
  appName, appEntry, exists, hashFile, inspectBundle, installedBundle, launcherState, mainModule, manifestFile, runtimePath, thisBundle, verifyBundle, writeState,
} from './bundle.mjs';
import { stopDashboard } from './open.mjs';

const marker = '.Pararepo-backup-';
function backupName(directory) {
  return join(directory, marker + new Date().toISOString().replaceAll(':','-') + '-' + randomUUID() + '.app');
}
async function assertManaged(target) {
  if (await exists(target)) {
    try { await inspectBundle(target); } catch { throw new Error('安装位置已被其他文件或应用占用。请选择其他位置或先保留原文件。'); }
  }
}
async function withAppLock(directory, operation) {
  await mkdir(directory,{recursive:true,mode:0o700});
  const lock = join(directory,'.pararepo-installing');
  // macOS shlock handles abandoned PID locks while preserving a live installer.
  try { execFileSync('/usr/bin/shlock',['-p',String(process.pid),'-f',lock],{stdio:'ignore'}); }
  catch { throw new Error('另一次安装操作尚未结束，或安装目录不可写。'); }
  try { return await operation(); } finally { await rm(lock,{recursive:true,force:true}); }
}
async function latestBackup(directory) {
  const backups = (await readdir(directory)).filter(name=>name.startsWith(marker) && name.endsWith('.app')).sort().reverse();
  for(const name of backups) {
    const path = join(directory,name);
    try { await verifyBundle(path); return path; } catch { /* Keep unverified files untouched. */ }
  }
  return null;
}

export async function installApplication(source, target = installedBundle()) {
  const from = resolve(source);
  const to = resolve(target);
  if (from === to) { await verifyBundle(to); return {application:to, changed:false}; }
  const manifest = await verifyBundle(from);
  const directory = dirname(to);
  return withAppLock(directory, async () => {
    await assertManaged(to);
    if (await exists(to)) {
      await verifyBundle(to);
      if (await hashFile(manifestFile(to)) === await hashFile(manifestFile(from))) return {application:to,changed:false};
    }
    const stage = join(directory,'.Pararepo-stage-' + randomUUID());
    let backup;
    try {
      await cp(from,stage,{recursive:true,force:false,errorOnExist:true,preserveTimestamps:true});
      await verifyBundle(stage);
      if (await exists(to)) {
        await stopDashboard(to);
        backup=backupName(directory);
        await rename(to,backup);
      }
      try { await rename(stage,to); }
      catch(error) { if (backup && !await exists(to)) await rename(backup,to); throw error; }
    } finally {
      if (await exists(stage)) await rm(stage,{recursive:true,force:true});
    }
    await writeState(join(launcherState(),'installation.json'),{application:to,version:manifest.version,backup:backup ?? null});
    return {application:to,changed:true,backup};
  });
}

export async function rollbackApplication(target = installedBundle()) {
  const to = resolve(target);
  const directory = dirname(to);
  return withAppLock(directory,async()=>{
    await assertManaged(to);
    const from = await latestBackup(directory);
    if (!from) throw new Error('尚无可核验的旧版应用备份。');
    await stopDashboard(to);
    let saved;
    if (await exists(to)) { saved=backupName(directory); await rename(to,saved); }
    try { await rename(from,to); }
    catch(error) { if (saved) await rename(saved,to); throw error; }
    const restored=await inspectBundle(to);
    await writeState(join(launcherState(),'installation.json'),{application:to,version:restored.version,backup:saved ?? null});
    return {application:to,version:restored.version,saved};
  });
}

/** Only the managed application is removed; repositories, SQLite and the user's working files are retained. */
export async function removeApplication(target=installedBundle()) {
  const to = resolve(target);
  if (!await exists(to)) return {changed:false};
  const directory = dirname(to);
  return withAppLock(directory,async()=>{
    await verifyBundle(to);
    await stopDashboard(to);
    const saved=backupName(directory);
    await rename(to,saved);
    await writeState(join(launcherState(),'installation.json'),{application:null,backup:saved});
    return {changed:true,backup:saved};
  });
}

export async function manage(command, args) {
  if (args.some(arg=>arg!=='--no-open' && !(command==='uninstall' && arg==='--disconnect'))) throw new Error('无法识别的安装选项。');
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('此包适用于 Apple Silicon Mac。');
  const to=installedBundle();
  if (basename(to)!==appName) throw new Error('无效的应用安装位置。');
  if (command==='install') {
    await installApplication(thisBundle(),to);
    console.log('应用已安装在 ' + to);
    if (!args.includes('--no-open')) execFileSync('/usr/bin/open', ['-a',to], {stdio:'ignore'});
  } else if (command==='rollback') {
    const result=await rollbackApplication(to);
    console.log('已恢复 Pararepo ' + result.version + '，项目与历史仍保留。');
  } else if (command==='uninstall') {
    if (await exists(to)) {
      await verifyBundle(to);
      const json=JSON.parse(execFileSync(runtimePath(to),[appEntry(to),'agents'],{encoding:'utf8',stdio:['ignore','pipe','inherit']}));
      if (!Array.isArray(json.hosts)) throw new Error('暂时无法核对已连接的 Agent。应用保持安装状态。');
      if(json.hosts.some(h=>h.status==='conflict')) throw new Error('已发现接入配置冲突。请先在本机 Agent 设置中核对，应用保持安装状态。');
      const configured=json.hosts.filter(h=>(h.configured===true || h.status==='partial') && ['codex','claude','deepseek'].includes(h.id));
      if(configured.length) {
        let consent=args.includes('--disconnect');
        if (!consent && process.stdin.isTTY) {
          const prompt=createInterface({input:process.stdin,output:process.stdout});
          try { consent=/^(yes|y|是)$/i.test((await prompt.question('已配置 '+configured.map(h=>h.id).join('、')+'。一并断开 Pararepo 自己的接入并移除应用？[y/N] ')).trim()); }
          finally { prompt.close(); }
        }
        if (!consent) throw new Error('请在本机设置页断开已配置的 Agent，再移除应用。');
        for(const host of configured) execFileSync(runtimePath(to),[appEntry(to),'uninstall',host.id],{stdio:['ignore','inherit','inherit']});
      }
    }
    const result=await removeApplication(to);
    console.log(result.changed ? '应用已退出安装位置。可用“恢复上一版”还原，仓库和历史仍保留。' : '尚未安装此应用。');
  } else throw new Error('未知安装操作。');
}

if (mainModule(import.meta.url)) {
  try { await manage(process.argv[2],process.argv.slice(3)); }
  catch(error) { console.error(error.message); process.exitCode=1; }
}
