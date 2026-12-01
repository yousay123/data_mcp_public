import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { runInternalResultAgent } from '../src/result-agent/runtime.js';
import { analysisOutcomeFor } from '../src/mcp/analysis-outcome.js';
import { installFakeNativeCli } from './test-native-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';

const root=mkdtempSync(join(tmpdir(),'budget-state-'));
let mode='success';
const server=createServer((req,res)=>{req.resume();req.once('end',()=>{
  if(mode==='hang')return;
  res.writeHead(mode==='unavailable'?503:200,{'content-type':'application/json'});
  res.end(JSON.stringify(mode==='invalid'?{count:1}:mode==='unavailable'?{error:'private capacity error'}:{count:1,max_model_len:262144}));
});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const endpoint=`http://127.0.0.1:${server.address().port}`;
const config={DATA_MCP_RESULT_CLI_BIN:installFakeNativeCli(root),DATA_MCP_RESULT_MODEL_ENDPOINT:endpoint+'/model',
  DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:endpoint+'/tokenize',DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',DATA_MCP_RESULT_MODEL:'unit'};
const columns=[{name:'value',type:'String'}];
const options=()=>({taskId:randomUUID(),pluginHome:root,result:{columns,rows:[{value:'unit'}],result_context:canonicalContext(columns)},
  question:'unit protocol',requestedOutputs:['analysis'],deadlineMs:Date.now()+(mode==='hang'?40:5000),runtimeConfig:{value:k=>config[k]}});
try {
  const result=await runInternalResultAgent(options());
  assert.equal(result.audit.tokenBudgetStatus,'checked');assert.equal(analysisOutcomeFor(result.audit).budget,'passed');
  for(mode of ['invalid','unavailable','hang']){
    let failure;try{await runInternalResultAgent(options());}catch(error){failure=error;}
    assert(failure);
    const state=analysisOutcomeFor(failure.resultAgentAudit,failure.message);
    assert.equal(state.budget,mode==='hang'?'interrupted':'unavailable');
    assert(!JSON.stringify(state).includes('private capacity error'));
  }
  assert.equal(analysisOutcomeFor({}).budget,'not_configured');
  console.log('real runtime budget audit: checked success, invalid/unavailable capacity, interrupted preflight and no raw errors passed');
} finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
