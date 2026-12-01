import {installFakeNativeCli} from './test-native-fixture.mjs';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync,existsSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';import {fileURLToPath} from 'node:url';import {createServer} from 'node:http';
import {prepareResultTransfer} from '../src/mcp/result-transfer.js';
import {runIsolatedResultAgent} from '../src/mcp/result-agent-client.js';
import {canonicalContext} from './test-result-context-fixture.mjs';
const home=mkdtempSync(join(tmpdir(),'fd-lifetime-')),plugin=fileURLToPath(new URL('..',import.meta.url));
const worker=fileURLToPath(new URL('../src/result-agent/worker.js',import.meta.url));
const columns=[{name:'entity',type:'String'},{name:'noise',type:'String'}];
const result={status:'success',datasource:'tchouse-c',columns,rows:[{entity:'SYNTH',noise:randomBytes(6*1024*1024).toString('base64')}],row_count:1,truncated:false,result_context:canonicalContext(columns)};
const transfer=prepareResultTransfer(result,home,1,{anonymous:true});assert.equal(transfer.metadata.resultTransferMode,'gzip_fd');assert.equal(readdirSync(join(home,'result-transfers')).length,0,'input path must be gone before worker spawn');
const receiver=join(home,'receive.mjs');writeFileSync(receiver,`import {receiveResultTransfer} from ${JSON.stringify(new URL('../src/mcp/result-transfer.js',import.meta.url).href)};const result=receiveResultTransfer({descriptor:3},${JSON.stringify(home)});process.stdout.write(JSON.stringify({rows:result.rows.length,length:result.rows[0].noise.length}));process.disconnect();`);
const child=spawn(process.execPath,[receiver],{stdio:['ignore','pipe','pipe',transfer.descriptor,'ipc']});transfer.releaseDescriptor();let out='',stderr='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>stderr+=b);assert.equal(await new Promise(r=>child.once('close',r)),0);assert.equal(stderr,'');assert.deepEqual(JSON.parse(out),{rows:1,length:result.rows[0].noise.length});transfer.cleanup();
let phase='success',workerPid;const started=join(home,'started.json');
const server=createServer((q,s)=>{let b='';q.on('data',x=>b+=x);q.on('end',()=>{const p=JSON.parse(b);if(q.url==='/tokenize'){s.end(JSON.stringify({count:2000,max_model_len:262144}));return;}if(phase==='hold')return;s.end(JSON.stringify({markdown:'Synthetic bounded analysis.'}));});});await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base=`http://127.0.0.1:${server.address().port}`,config={DATA_MCP_RESULT_CLI_BIN:installFakeNativeCli(home,base+'/model'),DATA_MCP_RESULT_MODEL_ENDPOINT:base+'/model',DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:base+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'synthetic'};
try{
 const good=await runIsolatedResultAgent({result,question:'Only report the received row count from the catalog.',analysisDetail:'brief',requestedOutputs:['analysis'],pluginHome:home,runtimeConfig:{value:k=>config[k]}});assert.equal(good.audit.resultTransferMode,'gzip_fd');assert.equal(good.audit.executionStrategy,'direct');assert.equal(readdirSync(join(home,'result-transfers')).length,0);
 phase='hold';await assert.rejects(runIsolatedResultAgent({result,question:'Synthetic timeout',analysisDetail:'brief',requestedOutputs:['analysis'],timeoutMs:1500,pluginHome:home,runtimeConfig:{value:k=>config[k]}}),/timeout/);assert.equal(readdirSync(join(home,'result-transfers')).length,0);
 const parentScript=join(home,'parent.mjs');writeFileSync(parentScript,`import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';const c=spawn(process.execPath,[${JSON.stringify(worker)}],{env:{PATH:process.env.PATH},stdio:['pipe','ignore','ignore','ignore','ipc']});writeFileSync(${JSON.stringify(started)},JSON.stringify({pid:c.pid}));setTimeout(()=>process.exit(0),200);`);
 const parent=spawn(process.execPath,[parentScript],{stdio:'ignore'});assert.equal(await new Promise(r=>parent.once('exit',r)),0);workerPid=JSON.parse(readFileSync(started,'utf8')).pid;
 let gone=false;for(let n=0;n<50;n++){try{process.kill(workerPid,0);}catch{gone=true;break;}await new Promise(r=>setTimeout(r,20));}if(gone)workerPid=undefined;assert(gone,'worker must exit when its parent lease closes, before any input arrives');
 console.log('descriptor lifetime passed: unlinked input before spawn, exact FD receipt, real isolated success/timeout cleanup, orphan worker exit');
}finally{if(workerPid)try{process.kill(workerPid,'SIGKILL');}catch{}server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(home,{recursive:true,force:true});}
