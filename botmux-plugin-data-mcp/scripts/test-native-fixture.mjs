import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
// A fake CLI for transport/state tests. Real generic tool execution is covered
// separately by test-native-cli/profile/runtime and controlled model probes.
export function installFakeNativeCli(root,controllerUrl){
 const path=join(root,'fake-native-cli');
 writeFileSync(path,`#!/usr/bin/env node
const fs=require('fs'),readline=require('readline');
readline.createInterface({input:process.stdin}).on('line',async line=>{
 const p=JSON.parse(line);if(p.id!==undefined)process.stdout.write(JSON.stringify({id:p.id,result:p.method==='thread/start'?{thread:{id:'synthetic-native-thread'}}:p.method==='turn/start'?{turn:{id:'synthetic-native-turn'}}:{}})+'\\n');
 if(p.method!=='turn/start')return;
 try{
  const text=p.params.input[0].text,raw=JSON.parse(fs.readFileSync('input.json','utf8'));
  const outputs=JSON.parse(text.match(/^Requested outputs: (.+)\\.$/m)[1]);
  const request={prompt:text,rows:raw.rows,result_manifest:raw.manifest,requested_outputs:outputs,user_request:text.slice(text.lastIndexOf('User request: ')+14)};
  let answer={markdown:'Purely synthetic native result.'};
  if(${JSON.stringify(controllerUrl||'')}){const response=await fetch(${JSON.stringify(controllerUrl||'')},{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)});if(!response.ok)throw Error('synthetic_failure');answer=await response.json();}
  if(answer.fail){process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'failed'}}})+'\\n');return;}
  if(answer.failedExecutionFirst){
   const id='synthetic-failed-execution';const params={threadId:'synthetic-native-thread',turnId:'synthetic-native-turn'};
   process.stdout.write(JSON.stringify({method:'item/started',params:{...params,item:{id,type:'commandExecution',command:'python synthetic failing script'}}})+'\\n');
   const failed=require('child_process').spawnSync('python3',['-c','raise SystemExit(1)'],{encoding:'utf8'});
   process.stdout.write(JSON.stringify({method:'item/completed',params:{...params,item:{id,type:'commandExecution',status:'failed',exitCode:failed.status,aggregatedOutput:failed.stdout}}})+'\\n');
  }
  if(typeof answer.executionScript==='string'){
   const id='synthetic-execution';const params={threadId:'synthetic-native-thread',turnId:answer.executionTurnId||'synthetic-native-turn'};
   process.stdout.write(JSON.stringify({method:'item/started',params:{...params,item:{id,type:'commandExecution',command:'python synthetic script'}}})+'\\n');
   const executed=require('child_process').spawnSync('python3',['-c',answer.executionScript],{encoding:'utf8'});
   process.stdout.write(JSON.stringify({method:'item/completed',params:{...params,item:{id,type:'commandExecution',status:executed.status===0?'completed':'failed',exitCode:executed.status,aggregatedOutput:executed.stdout}}})+'\\n');
  }
  if(answer.replyFile!==undefined)fs.writeFileSync('reply.md',answer.replyFile);
  for(const kind of outputs.filter(x=>['excel','pdf','document'].includes(x)))fs.writeFileSync('outputs/synthetic.'+({excel:'xlsx',pdf:'pdf',document:'txt'}[kind]),answer.fileContents?.[kind]??'SYNTHETIC_FILE_PLACEHOLDER');
  process.stdout.write(JSON.stringify({method:'item/completed',params:{item:{type:'agentMessage',text:answer.markdown}}})+'\\n');
  process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'completed'}}})+'\\n');
 }catch{process.stdout.write(JSON.stringify({method:'turn/completed',params:{turn:{status:'failed'}}})+'\\n');}
});`,{mode:0o700});return path;
}
