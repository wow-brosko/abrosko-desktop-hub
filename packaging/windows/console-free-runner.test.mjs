import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {execFile, spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {buildChildEnv} from '../../packages/runtime/child-env.cjs'

const build=fileURLToPath(new URL('./Build-ConsoleFreeRunner.ps1',import.meta.url))
const packagedRunner = fileURLToPath(new URL('../../dist/windows/ConsoleFreeRunner.exe', import.meta.url))
const childEnv = buildChildEnv(process.env)
const run = (file, args, cwd) => new Promise(resolve => {
  execFile(file, args, { cwd, windowsHide: true, env: childEnv, timeout: 75000 }, (error, stdout) => {
    resolve({ code: error ? error.code : 0, timedOut: error?.killed === true, stdout });
  });
});
const fixture=String.raw`Add-Type -Namespace N -Name W -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();'
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'report.txt'),[string][int64][N.W]::GetConsoleWindow()+'|'+(Get-Location).Path)
exit 7
`

test('console-free runner: GUI subsystem, fixed child, no console, exit propagation',{skip:process.platform!=='win32',timeout:240000},async t=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'hub runner-')),exe=path.join(temp,'ConsoleFreeRunner.exe'),script=path.join(temp,'start-hub-connector.ps1')
 t.after(()=>fs.rm(temp,{recursive:true,force:true}))
 const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
 if (process.env.HUB_TEST_USE_PACKAGED_RUNNER === '1') {
  await fs.copyFile(packagedRunner, exe);
 } else {
  const built = await run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', build, '-OutputPath', exe]);
  assert.ok(built.code === 0, built.timedOut ? 'synthetic runner compilation timed out' : 'synthetic runner compilation failed');
 }

 const pe=await fs.readFile(exe),peOffset=pe.readUInt32LE(0x3c)
 assert.equal(pe.toString('latin1',peOffset,peOffset+4),'PE\0\0')
 assert.equal(pe.readUInt16LE(peOffset+24+68),2,'IMAGE_SUBSYSTEM_WINDOWS_GUI')

 // Main is the always-on supervisor, so the generic one-shot contract (Run) is driven through reflection.
 const scriptArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
 const writeHarness = async expr => {
  const harness = path.join(harnessDir, 'h' + Math.random().toString(36).slice(2) + '.ps1');
  await fs.writeFile(harness, `$a=[Reflection.Assembly]::LoadFile('${exe.replace(/'/g, "''")}');$t=$a.GetType('ConsoleFreeRunner');${expr}`);
  return harness;
 };
 const call = async (expr, cwd) => {
  const harness = await writeHarness(expr);
  const result = await run(shell, [...scriptArgs, harness], cwd || harnessDir);
  assert.ok(result.code === 0, result.timedOut ? 'PowerShell test harness timed out' : 'PowerShell test harness failed');
  return result.stdout.trim().split(/\r?\n/).pop();
 };
 const harnessDir=await fs.mkdtemp(path.join(os.tmpdir(),'hub runner h-'));t.after(()=>fs.rm(harnessDir,{recursive:true,force:true}))
 const runOnce=(args,cwd)=>call(`[Console]::Out.WriteLine($t.GetMethod('Run').Invoke($null,@([string[]]@(${args}),'${temp.replace(/'/g,"''")}')))`,cwd)
 const supervise=(args,name,max,delay,stable)=>call(`[Console]::Out.WriteLine($t.GetMethod('Supervise').Invoke($null,@([string[]]@(${args}),'${temp.replace(/'/g,"''")}','${name}',${max},${delay},${stable})))`)

 assert.equal(await runOnce(''),'66','missing colocated script')
 await fs.writeFile(script,fixture)
 assert.equal(await runOnce("'-Command','exit 0'"),'64','arguments are rejected')
 await assert.rejects(fs.access(path.join(temp,'report.txt')))

 const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'hub runner cwd-'));t.after(()=>fs.rm(cwd,{recursive:true,force:true}))
 const result=await runOnce('',cwd)
 assert.equal(result,'7','child exit code propagates')
 const [window,where]=(await fs.readFile(path.join(temp,'report.txt'),'utf8')).split('|')
 assert.equal(window,'0','child has no console window')
 assert.equal((await fs.realpath(where)).toLowerCase(),(await fs.realpath(cwd)).toLowerCase(),'working directory preserved')

 // Always-on contract: an unexpected zero exit must still trigger bounded recovery.
 const counter=path.join(temp,'count.txt')
 await fs.writeFile(script,String.raw`$c=Join-Path $PSScriptRoot 'count.txt'
[IO.File]::AppendAllText($c, [string]::Concat('x', [Environment]::NewLine))
exit 0
`)
 const name='Local\\hub-test-'+process.pid+'-'+Date.now()
 // Give the test a stability threshold well above normal PowerShell startup time.
 assert.equal(await supervise('',name,2,50,600000),'72','unexpected zero exits are recovered and short retries are bounded')
 assert.equal((await fs.readFile(counter,'utf8')).trim().split(/\r?\n/).length,2)

 // Duplicate supervisors are rejected while the singleton is held.
 await fs.rm(counter)
 // The holder is a separate process: a mutex is re-entrant within the owning thread.
 const held=await call(`$h=Start-Process -PassThru -WindowStyle Hidden -FilePath '${shell.replace(/'/g,"''")}' -ArgumentList '-NoProfile','-Command','$m=New-Object Threading.Mutex($true,''${name}-dup'');Start-Sleep 30'
try{Start-Sleep 3;[Console]::Out.WriteLine($t.GetMethod('Supervise').Invoke($null,@([string[]]@(),'${temp.replace(/'/g,"''")}','${name}-dup',2,50,1500)))}finally{Stop-Process -Id $h.Id -Force}`)
 assert.equal(held,'73','duplicate supervisor rejected')
 await assert.rejects(fs.access(counter),'rejected supervisor launches nothing')
 assert.equal(await supervise("'x'",name,2,50,1500),'64','supervisor rejects arguments')

 // Ownership: stopping ONLY the supervisor process must also end its script and that script's child.
 await fs.writeFile(script,String.raw`$c=Start-Process -PassThru -WindowStyle Hidden -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList '-NoProfile','-Command','Start-Sleep 120'
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'pids.txt'),"$PID|$($c.Id)")
Start-Sleep 120
`)
 await fs.rm(path.join(temp,'pids.txt'),{force:true})
 const alive=id=>{try{process.kill(id,0);return true}catch(e){return e.code==='EPERM'}}
 const supervisorScript = await writeHarness(`$null=$t.GetMethod('Supervise').Invoke($null,@([string[]]@(),'${temp.replace(/'/g, "''")}','${name}-own',5,50,60000))`);
 const supervisor = spawn(shell, [...scriptArgs, supervisorScript], {
  cwd: harnessDir, windowsHide: true, env: childEnv, stdio: 'ignore'
 });
 const supervisorExit = new Promise(resolve => {
  supervisor.once('exit', resolve);
  supervisor.once('error', () => resolve('failed'));
 });
 const supId = supervisor.pid
 assert.ok(Number.isSafeInteger(supId)&&supId>0,'synthetic supervisor started')
 let supGone=false,ids
 try{
  for(let i=0;i<100&&!ids;i++){
   try{ids=(await fs.readFile(path.join(temp,'pids.txt'),'utf8')).split('|').map(Number)}catch{await new Promise(r=>setTimeout(r,100))}
   if(ids&&ids.some(n=>!n))ids=undefined
  }
  assert.ok(ids,'synthetic script and child started')
  assert.ok(alive(ids[0])&&alive(ids[1]),'script and child alive under supervisor')
  process.kill(supId,'SIGKILL') // only the supervisor
  await supervisorExit
  supGone=true
  let down=false
  for(let i=0;i<100&&!down;i++){down=!alive(ids[0])&&!alive(ids[1]);if(!down)await new Promise(r=>setTimeout(r,100))}
  assert.ok(down,'script and synthetic child stopped when only the supervisor was stopped')
 }finally{
  if (!supGone) {
   try { supervisor.kill('SIGKILL'); } catch {}
   await supervisorExit
  }
  for(const id of ids||[])try{process.kill(id,'SIGKILL')}catch{}
 }
})
