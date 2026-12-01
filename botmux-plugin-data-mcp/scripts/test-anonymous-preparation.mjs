import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readdirSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
if(process.platform==='win32'){console.log('anonymous preparation skipped: POSIX descriptor path fails closed on Windows');process.exit(0);}
const root=mkdtempSync(join(tmpdir(),'anonymous-prepare-')),marker=join(root,'written'),script=join(root,'prepare.mjs');
const moduleUrl=new URL('../src/mcp/result-transfer.js',import.meta.url).href;
writeFileSync(script,`
import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const write=fs.writeSync,writeFile=fs.writeFileSync;let stopped=false;
const pauseAfterProtectedWrite=data=>{
 if(!stopped&&data?.toString().includes('gzip-json-v1')){
  stopped=true;writeFile(${JSON.stringify(marker)},'written',{mode:0o600});process.kill(process.pid,'SIGSTOP');
 }
};
fs.writeSync=function(...args){const n=write(...args);pauseAfterProtectedWrite(args[1]);return n;};
fs.writeFileSync=function(...args){const out=writeFile(...args);pauseAfterProtectedWrite(args[1]);return out;};syncBuiltinESMExports();
const {prepareResultTransfer}=await import(${JSON.stringify(moduleUrl)});
prepareResultTransfer({rows:[{value:'NEW_SYNTHETIC_INPUT'}]},${JSON.stringify(root)},1,{anonymous:true});
throw new Error('fault injection did not pause');
`,{mode:0o600});
const child=spawn(process.execPath,[script],{stdio:['ignore','ignore','pipe']});let stderr='',closed=false;child.stderr.on('data',x=>stderr+=x);const ended=new Promise(resolve=>child.once('close',(code,signal)=>{closed=true;resolve({code,signal});}));
try{
 let stopped=false;
 for(let i=0;i<250&&!closed;i++){
  if(existsSync(marker)){
   try{stopped=execFileSync('ps',['-p',String(child.pid),'-o','stat='],{encoding:'utf8'}).trim().includes('T');}catch{}
   if(stopped)break;
  }
  await new Promise(r=>setTimeout(r,20));
 }
 assert(stopped,'the owned preparation process must be stopped immediately after a real protected-data write: '+stderr);
 child.kill('SIGKILL');const exit=await ended;assert.equal(exit.signal,'SIGKILL');
 assert.equal(readdirSync(join(root,'result-transfers')).length,0,'protected input must already be unnamed before any write, even before worker spawn');
 console.log('anonymous preparation passed: real write completed, owned parent stopped/killed before worker spawn, no named input remained');
}finally{if(!closed){child.kill('SIGKILL');await ended;}rmSync(root,{recursive:true,force:true});}
