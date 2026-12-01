import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,chmodSync,lstatSync,writeFileSync,readFileSync,readdirSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
import {runNativeResultTask} from '../src/result-agent/native-cli.js';
const root=mkdtempSync(join(tmpdir(),'native-message-')),cli=join(root,'fake-cli'),outside=join(root,'outside.txt');
writeFileSync(outside,'NEW_SYNTHETIC_OUTSIDE');
const expected='# 合成结果\n\n原值：9007199254740993.1200；未知值：NULL。';
const schema='```vega-lite\n'+JSON.stringify({$schema:'https://vega.github.io/schema/vega-lite/v5.json',data:{values:[{x:'A',y:1}]},mark:'line',encoding:{x:{field:'x',type:'nominal'},y:{field:'y',type:'quantitative'}}})+'\n```';
const now=Date.now;let clock;
async function scenario(mode,fn=runNativeResultTask){
 const home=join(root,randomUUID());const body=mode==='empty'?'':mode==='remote'?'https://synthetic.invalid/path':mode==='script'?'<script>invalid</script>':mode==='large'?'X'.repeat(50001):mode==='byte_large'?'字'.repeat(50001):mode==='limit'?'X'.repeat(50000):mode==='decorated'?'\ufeff  # 合成\r\n\r\n保留空白  \r\n':mode==='schema'?schema:expected;
 mkdirSync(home,{mode:0o755});chmodSync(home,0o755);
 writeFileSync(cli,`#!/usr/bin/env node
const fs=require('fs'),cp=require('child_process');require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const p=JSON.parse(line);if(p.id!==undefined)process.stdout.write(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic'}}:p.method==='turn/start'?{turn:{id:'fixture-turn'}}:{}})+'\\n');if(p.method!=='turn/start')return;
 const mode=${JSON.stringify(mode)};
 if(mode==='hardlink')fs.linkSync(${JSON.stringify(outside)},'reply.md');
 else if(mode==='dangling')fs.symlinkSync(${JSON.stringify(join(root,'absent'))},'reply.md');
 else if(mode==='symlink')fs.symlinkSync(${JSON.stringify(outside)},'reply.md');
 else if(mode==='directory')fs.mkdirSync('reply.md');
 else if(mode==='fifo')cp.execFileSync('mkfifo',['reply.md']);
 else if(mode==='invalid_utf8')fs.writeFileSync('reply.md',Buffer.from([255,254]));
 else if(mode!=='direct')fs.writeFileSync('reply.md',${JSON.stringify(body)});
 const count=mode==='six'?6:mode==='over_attachment_limit'?7:1;
 for(let i=0;i<count;i++)fs.writeFileSync('outputs/data-'+i+'.txt','NEW_SYNTHETIC_ATTACHMENT_'+i);
 if(mode!=='file_only')process.stdout.write(JSON.stringify({method:'item/completed',params:{item:{type:'agentMessage',text:mode==='direct'?'Direct model reply.':'Prepared reply.md; do not retranscribe the data.'}}})+'\\n');
 process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}})+'\\n');
});`,{mode:0o700});
 const deadline=now()+8000;let result;
 try{
  result=await fn({pluginHome:home,taskId:randomUUID(),config:{endpoint:new URL('http://127.0.0.1:1/model'),model:'synthetic',deadlineMs:deadline},envelope:{manifest:{row_count:1},rows:[{amount:'9007199254740993.1200',missing:null}]},question:'Use ordinary tools for this new synthetic task.',outputs:['analysis','document'],runtimeConfig:{value:k=>k==='DATA_MCP_RESULT_CLI_BIN'?cli:undefined},validateNarrative:value=>{if(/https?:\/\//u.test(value)||value.includes('<script>'))throw Error('result_agent_invalid_analysis_markdown');if(mode==='deadline')clock=deadline+1;}});
  assert.equal(result.markdown,mode==='direct'?'Direct model reply.':body,'body file must be delivered exactly without model retranscription');
  assert.equal(result.audit.messageSource,mode==='direct'?'model':'file');assert.equal(result.files.length,mode==='six'?6:1);
  assert.equal(lstatSync(home).mode&0o777,0o755,'do not chmod the shared installation');
  for(const name of ['active-results-v1','outbound'])assert.equal(lstatSync(join(home,name)).mode&0o077,0,'protected directories remain private');
  for(const [i,f] of result.files.entries()){assert(f.filename.startsWith('data-'));assert.equal(readFileSync(f.path,'utf8'),'NEW_SYNTHETIC_ATTACHMENT_'+f.filename.match(/data-(\d+)/)[1]);}
  assert.equal(readdirSync(join(home,'outbound')).length,result.files.length,'message snapshot must not remain as an attachment');
  return result;
 }finally{
  if(!result&&existsSync(join(home,'outbound')))assert.deepEqual(readdirSync(join(home,'outbound')),[],'failed handoff must leave no snapshots');
  if(existsSync(join(home,'active-results-v1/native-tasks')))assert.deepEqual(readdirSync(join(home,'active-results-v1/native-tasks')),[]);
  rmSync(home,{recursive:true,force:true});
 }
}
try{
 for(const mode of ['file','file_only','direct','six','schema','limit','decorated'])await scenario(mode);
 for(const mode of ['empty','remote','script','large','byte_large','invalid_utf8','symlink','hardlink','dangling','directory','over_attachment_limit',...(process.platform==='win32'?[]:['fifo'])])await assert.rejects(scenario(mode),e=>/^result_agent_(?:cli_(?:invalid_reply|snapshot_failed)|invalid_analysis_markdown)$/.test(e.message),mode);
 clock=now();Date.now=()=>clock;await assert.rejects(scenario('deadline'),/result_agent_timeout/);Date.now=now;
 assert.equal(readFileSync(outside,'utf8'),'NEW_SYNTHETIC_OUTSIDE');
 if(process.argv.includes('--mutation')){
  const url=new URL('../src/result-agent/native-cli.js',import.meta.url);let s=readFileSync(url,'utf8');const kind=process.argv.at(-1);
  if(kind==='ignore')s=s.replace('if(messages.length){','if(false){');else if(kind==='length')s=s.replace(' || finalText.length > MAX_TEXT','');else if(kind==='validation')s=s.replace('    validateNarrative(validationText);','');else if(kind==='install-root')s=s.replace('const base=installationDirectory(pluginHome);','const base=privateDirectory(pluginHome);');else throw Error('unknown mutation');
  s=s.replace(/from '(\.[^']+)'/g,(_,x)=>'from '+JSON.stringify(new URL(x,url).href));
  const m=await import('data:text/javascript;base64,'+Buffer.from(s).toString('base64'));
  if(kind==='install-root')await assert.doesNotReject(()=>scenario('file',m.runNativeResultTask));else if(kind==='ignore')await scenario('file',m.runNativeResultTask);else if(kind==='length')await assert.rejects(scenario('large',m.runNativeResultTask),/result_agent_cli_invalid_reply/);else await assert.rejects(scenario('remote',m.runNativeResultTask),/result_agent_invalid_analysis_markdown/);
 }
 console.log('native content-file handoff passed: exact body, six attachments, unchanged direct reply, unsafe files/UTF8/size/deadline rollback');
}finally{Date.now=now;rmSync(root,{recursive:true,force:true});}
