import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync, lstatSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { runIsolatedResultAgent } from '../src/mcp/result-agent-client.js';
import { assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { safeQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { numericRealCases, acceptanceRecord } from './numeric-real-cases.mjs';
// Deliberately opt-in: ordinary npm test never substitutes a synthetic responder
// and calls that a real-model acceptance run. No query/IM/external tool is used.
if(process.env.BOTMUX_FENCED_RUN!=='1'||!process.argv.includes('--real-model'))throw new Error('explicit_fenced_real_model_acceptance_required');
for(const key of ['DATA_MCP_RESULT_CLI_BIN','DATA_MCP_RESULT_CLI_KIND','DATA_MCP_RESULT_MODEL','DATA_MCP_RESULT_MODEL_ENDPOINT','DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT','DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS'])
 if(!process.env[key])throw new Error('real_model_config_required');
const selected=process.argv.find(a=>a.startsWith('--case='))?.slice(7);
const cases=selected?numericRealCases.filter(c=>c.id===selected):numericRealCases;
if(!cases.length)throw new Error('unknown_acceptance_case');
const output=process.argv.find(a=>a.startsWith('--output-dir='))?.slice(13);
if(!output?.startsWith('/'))throw new Error('explicit_private_output_directory_required');
mkdirSync(output,{recursive:true,mode:0o700});
const outputStat=lstatSync(output), repo=realpathSync(new URL('../..',import.meta.url));
if(outputStat.isSymbolicLink()||!outputStat.isDirectory()||(outputStat.mode&0o077)||process.getuid&&outputStat.uid!==process.getuid())throw new Error('unsafe_acceptance_output_directory');
const outputRoot=realpathSync(output);
if(outputRoot===repo||outputRoot.startsWith(repo+'/'))throw new Error('acceptance_artifacts_must_stay_outside_repository');
for(let current=outputRoot;;current=dirname(current)){
 if(existsSync(join(current,'.git')))throw new Error('acceptance_artifacts_must_stay_outside_repository');
 if(dirname(current)===current)break;
}
const root=mkdtempSync(join(outputRoot,'run-'));chmodSync(root,0o700);
const revision=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
if(execFileSync('git',['-C',repo,'status','--porcelain','--untracked-files=normal'],{encoding:'utf8'}).trim())throw new Error('real_acceptance_requires_clean_reviewed_checkout');
const fingerprint=createHash('sha256').update(JSON.stringify(Object.fromEntries([
 'DATA_MCP_RESULT_CLI_KIND','DATA_MCP_RESULT_MODEL','DATA_MCP_RESULT_MODEL_ENABLE_THINKING','DATA_MCP_RESULT_MODEL_MAX_TOKENS',
 'DATA_MCP_RESULT_MODEL_ENDPOINT','DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT','DATA_MCP_RESULT_MODEL_TEMPERATURE',
 'DATA_MCP_RESULT_MODEL_MAX_TOKENS_CAP','DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS','DATA_MCP_RESULT_CLI_READONLY_ROOTS',
 'DATA_MCP_RESULT_MODEL_REQUEST_TIMEOUT_MS','DATA_MCP_RESULT_CLI_BIN','DATA_MCP_RESULT_CLI_PYTHON',
].map(k=>[k,process.env[k]??null])))).digest('hex');
const report={schemaVersion:1,realModelRun:true,syntheticDataOnly:true,revision,configurationFingerprint:fingerprint,cases:[]};
for(const item of cases){
 const home=join(root,item.id);mkdirSync(home,{mode:0o700});
 const start=Date.now();let result,error;
 try {
  result=await runIsolatedResultAgent({pluginHome:home,numericVerification:true,result:item.result,question:item.question,
   requestedOutputs:item.outputs,runtimeConfig:{value:k=>process.env[k]}});
  assertQuantitativeSeal(result);
 } catch(issue){error=issue;if(result?.audit&&!error.resultAgentAudit)error.resultAgentAudit=result.audit;result=undefined;}
 const record=acceptanceRecord(item.id,result,error,Date.now()-start);
 record.requestedChartPresent=item.outputs.includes('chart')?result?.files?.some(f=>f.type==='chart')===true:null;
 record.incompleteCorrectlyMarked=item.expected.incomplete?result?.audit?.numericStatus==='partial'&&result.markdown.includes('不能代表全量'):null;
 record.numeric=safeQuantitativeAudit(result?.audit||error?.resultAgentAudit||{});
 report.cases.push(record);
 // Synthetic bodies/artifacts stay private for human correctness/readability
 // review; the shareable report contains enums/counts only, never source rows.
 writeFileSync(join(home,'review.json'),JSON.stringify({expected:item.expected,markdown:result?.markdown,files:result?.files?.map(f=>({path:f.path,filename:f.filename}))},null,2),{mode:0o600});
 writeFileSync(join(root,'report.json'),JSON.stringify(report,null,2),{mode:0o600});
 process.stdout.write(JSON.stringify(record)+'\n');
}
const seen=report.cases.filter(c=>c.firstDraftSeen);
report.summary={executed:report.cases.length,firstDraftObserved:seen.length,
 firstDraftAccepted:seen.filter(c=>c.firstDraftAccepted).length,
 repairs:report.cases.reduce((n,c)=>n+c.modelRepairCount,0),tableFallbacks:report.cases.filter(c=>c.tableFallback).length,
 programRecoveries:report.cases.filter(c=>c.programRecovery).length,failureCardsExpected:report.cases.filter(c=>c.failureCardExpected).length,
 totalElapsedMs:report.cases.reduce((n,c)=>n+c.elapsedMs,0),requiresHumanContentReview:true};
writeFileSync(join(root,'report.json'),JSON.stringify(report,null,2),{mode:0o600});
process.stdout.write(JSON.stringify({summary:report.summary,privateReport:join(root,'report.json')})+'\n');
// A zero exit means collection completed, never "model quality passed".
if(report.summary.failureCardsExpected||report.cases.some(c=>c.requestedChartPresent===false||c.incompleteCorrectlyMarked===false))process.exitCode=1;
