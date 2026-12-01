import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,chmodSync,symlinkSync,readdirSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {runNativeResultTask,disposeNativeResultTasks} from '../src/result-agent/native-cli.js';
const root=mkdtempSync(join(tmpdir(),'native-preparation-'));
const outside=join(root,'outside');mkdirSync(outside);
const home=join(root,'plugin');mkdirSync(home,{mode:0o700});symlinkSync(outside,join(home,'outbound'));
const taskId='33333333-3333-4333-8333-333333333333';
try{
 await assert.rejects(runNativeResultTask({pluginHome:home,taskId,config:{deadlineMs:Date.now()+10000},envelope:{manifest:{row_count:1},rows:[{value:'NEW_SYNTHETIC_INPUT'}]},question:'Synthetic.',outputs:['analysis'],runtimeConfig:{value:()=>undefined},validateNarrative:()=>{}}),/result_agent_cli_unsafe_directory/);
 disposeNativeResultTasks();
 assert(!existsSync(join(home,'active-results-v1','native-tasks',taskId)));
 assert.deepEqual(readdirSync(outside),[]);
 assert.deepEqual(readdirSync(join(home,'active-results-v1','native-tasks')),[]);
 for(const kind of ['writable-install','readable-cache']){
  const other=join(root,kind);mkdirSync(other,{mode:0o700});
  if(kind==='writable-install')chmodSync(other,0o777);
  else{mkdirSync(join(other,'active-results-v1'),{mode:0o755});chmodSync(join(other,'active-results-v1'),0o755);}
  await assert.rejects(runNativeResultTask({pluginHome:other,taskId,config:{deadlineMs:Date.now()+10000},envelope:{manifest:{},rows:[]},outputs:['analysis'],runtimeConfig:{value:()=>undefined},validateNarrative:()=>{}}),/result_agent_cli_unsafe_directory/);
  assert(!existsSync(join(other,'active-results-v1','native-tasks',taskId,'input.json')));
 }
 console.log('native preparation cleanup passed');
}finally{rmSync(root,{recursive:true,force:true});}
