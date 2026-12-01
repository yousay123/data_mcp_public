import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';import {tmpdir} from 'node:os';import {pathToFileURL,fileURLToPath} from 'node:url';import {randomUUID} from 'node:crypto';
import {runNativeResultTask} from '../src/result-agent/native-cli.js';
const root=mkdtempSync(join(tmpdir(),'native-input-')),outside=join(root,'outside.txt'),fake=join(root,'fake-cli');
writeFileSync(outside,'OUTSIDE_NEW_SYNTHETIC_INPUT_CANARY');
writeFileSync(fake,`#!/usr/bin/env node
const fs=require('fs'),r=require('readline').createInterface({input:process.stdin});
r.on('line',line=>{const p=JSON.parse(line);if(p.id!==undefined)process.stdout.write(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic'}}:p.method==='turn/start'?{turn:{id:'fixture-turn'}}:{}})+'\\n');
if(p.method==='turn/start'){
 const data=fs.readFileSync('input.json');const mode=process.env.TEST_INPUT_CHANGE;
 if(mode==='new_inode'){fs.renameSync('input.json','old.json');fs.writeFileSync('input.json',data);}
 if(mode==='changed')fs.writeFileSync('input.json','changed');
 if(mode==='symlink'){fs.unlinkSync('input.json');fs.symlinkSync(${JSON.stringify(outside)},'input.json');}
 if(mode==='removed')fs.unlinkSync('input.json');
 if(mode==='directory'){fs.unlinkSync('input.json');fs.mkdirSync('input.json');}
 fs.writeFileSync('outputs/result.txt','final');
 process.stdout.write(JSON.stringify({method:'item/completed',params:{item:{type:'agentMessage',text:'Synthetic input test.'}}})+'\\n');
 process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}})+'\\n');
}});`,{mode:0o700});
// Control is encoded by the trusted fake executable, not inherited task env.
const base=readFileSync(fake,'utf8');
async function run(mode,fn=runNativeResultTask){
 writeFileSync(fake,base.replace('process.env.TEST_INPUT_CHANGE',JSON.stringify(mode)));
 const home=join(root,randomUUID());
 try{return await fn({pluginHome:home,taskId:randomUUID(),config:{endpoint:new URL('http://127.0.0.1:1/model'),model:'synthetic',deadlineMs:Date.now()+5000},envelope:{manifest:{row_count:1},rows:[{x:'NEW_SYNTHETIC'}]},question:'Synthetic only.',outputs:['document'],runtimeConfig:{value:k=>k==='DATA_MCP_RESULT_CLI_BIN'?fake:undefined},validateNarrative:()=>{}});}
 finally{if(existsSync(join(home,'active-results-v1/native-tasks')))assert.deepEqual(readdirSync(join(home,'active-results-v1/native-tasks')),[]);if(mode!=='normal'&&existsSync(join(home,'outbound')))assert.deepEqual(readdirSync(join(home,'outbound')),[]);}
}
try{
 const normal=await run('normal');assert.equal(normal.files.length,1);
 for(const mode of ['new_inode','changed','symlink','removed','directory'])await assert.rejects(run(mode),e=>e.message==='result_agent_cli_input_changed');
 assert.equal(readFileSync(outside,'utf8'),'OUTSIDE_NEW_SYNTHETIC_INPUT_CANARY');
 if(process.argv.includes('--mutation')){
  const url=new URL('../src/result-agent/native-cli.js',import.meta.url);let source=readFileSync(url,'utf8');const start=source.indexOf('    try{\n      const verifiedInput='),end=source.indexOf('    child.stdin.end();',start);assert(start>=0&&end>start);
  source=source.slice(0,start)+"    if(!readFileSync(inputPath).equals(source))throw fail('input_changed');\n"+source.slice(end);
  source=source.replace(/from '(\.[^']+)'/g,(_,x)=>'from '+JSON.stringify(new URL(x,url).href));
  const mutated=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  // The same source bytes in a replacement inode must still be rejected.
  await assert.rejects(run('new_inode',mutated.runNativeResultTask),/result_agent_cli_input_changed/);
 }
 console.log('native input identity/NOFOLLOW/fixed-error cleanup passed');
}finally{rmSync(root,{recursive:true,force:true});}
