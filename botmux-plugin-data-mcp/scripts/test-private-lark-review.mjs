import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { createPrivateToolBroker, privateToolForCurrentCall, validatePrivateToolConfiguration, PRIVATE_LARK_CAPABILITY } = await import(process.env.DATA_MCP_PRIVATE_REVIEW_ENTRY || new URL('../src/mcp/private-lark-tools.js', import.meta.url).href);

const configuration = validatePrivateToolConfiguration({version:1,platformUrl:'https://platform.invalid',machineId:'component-machine',machineToken:'component-machine-ticket',cliBinary:'/usr/bin/true',allowedAppIds:['cli_component']});
const sessionId = 'review-session';
const root = mkdtempSync(join(tmpdir(), 'private-lark-review-'));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise,resolve}; };
const request = (rpcId = 1, turnId = 'om_component', extraCaller = {}) => ({id:rpcId,params:{_meta:{botmuxGrantedCapabilities:[PRIVATE_LARK_CAPABILITY],botmuxTrustedCaller:{senderType:'user',sessionId,requestUserOpenId:'ou_component',requestUserUnionId:'on_component',requestLarkAppId:'cli_component',turnId,...extraCaller},botmuxTrustedPrincipal:{type:'human',verifiedEmail:'component@example.invalid',openId:'ou_component',unionId:'on_component',appId:'cli_component',turnId}}}});
const invocation = (callId='component-call') => ({callId,args:['base','--help'],deadlineMs:Date.now()+60_000});
const grantValue = () => ({appId:'cli_component',credential:'component-user-ticket',expiresAt:Date.now()+60_000});
const ack = () => ({exitCode:0,stdout:'{}',stderr:'',effectsPossible:true});
const results = [];
async function scenario(name, run) { try { await run(); results.push({name,passed:true}); } catch (error) { results.push({name,passed:false,error:error.message}); } }
let ordinal = 0;
function broker(overrides={}) { const pluginHome=join(root,String(++ordinal)); return {pluginHome,...createPrivateToolBroker({configuration:Promise.resolve(configuration),sessionId,pluginHome,mode:()=> 'dual',grant:async()=>grantValue(),execute:async({record})=>{record('running');record('completed');return ack();},...overrides})}; }
try {
 await scenario('cancel while configuration pending never grants or executes', async()=>{
  const config=deferred(); let grants=0,executes=0;
  const b=broker({configuration:config.promise,grant:async()=>{grants++;return grantValue();},execute:async()=>{executes++;return ack();}});
  const pending=b.run(request(),async()=>{const invoke=privateToolForCurrentCall();return invoke&&invoke(invocation());});
  b.cancel(1);config.resolve(configuration);await assert.rejects(pending,/authority_revoked/);assert.equal(grants,0);assert.equal(executes,0);
 });
 await scenario('cancel while grant pending prevents execution', async()=>{
  const gate=deferred(),entered=deferred();let effects=0;
  const b=broker({grant:async()=>{entered.resolve();return gate.promise;},execute:async({assertAuthority,credential,record})=>{assertAuthority();await credential();assertAuthority();record('running');effects++;return ack();}});
  const pending=b.run(request(),()=>privateToolForCurrentCall()(invocation()));await entered.promise;b.cancel(1);gate.resolve(grantValue());const result=await pending;
  assert.equal(result.exitCode,77);assert.equal(result.effectsPossible,false);assert.equal(effects,0);
 });
 await scenario('new turn revokes old pending grant',async()=>{
  const gate=deferred(),entered=deferred();let effects=0;
  const b=broker({grant:async()=>{entered.resolve();return gate.promise;},execute:async({assertAuthority,credential,record})=>{await credential();assertAuthority();record('running');effects++;return ack();}});
  const pending=b.run(request(),()=>privateToolForCurrentCall()(invocation()));await entered.promise;
  await b.run(request(2,'om_component_next'),()=>{});gate.resolve(grantValue());const result=await pending;assert.equal(effects,0);assert.equal(result.effectsPossible,false);
 });
 await scenario('post-write cancellation remains unknown and records state',async()=>{
  const gate=deferred(),entered=deferred();
  const b=broker({execute:async({assertAuthority,record})=>{record('running');entered.resolve();await gate.promise;try{assertAuthority();record('completed');return ack();}catch(error){record('unknown');throw error;}}});
  const pending=b.run(request(),()=>privateToolForCurrentCall()(invocation()));await entered.promise;b.cancel(1);gate.resolve();const result=await pending;
  assert.equal(result.effectsPossible,true);assert.equal(result.exitCode,77);
  const directory=join(b.pluginHome,'active-results-v1','tool-intents');const records=readdirSync(directory).map(f=>JSON.parse(readFileSync(join(directory,f),'utf8')));assert.equal(records[0].status,'unknown');
 });
 await scenario('simultaneous same-call replay executes once',async()=>{
  let effects=0;const gate=deferred();const b=broker({execute:async({record})=>{record('running');effects++;await gate.promise;record('completed');return ack();}});
  await b.run(request(),async()=>{const invoke=privateToolForCurrentCall(),args=invocation();const a=invoke(args),c=invoke(args);gate.resolve();assert.deepEqual(await a,await c);});assert.equal(effects,1);
 });
 await scenario('replay after persistent unknown intent retains effect uncertainty',async()=>{
  let effects=0;const b=broker({execute:async({record})=>{record('running');effects++;throw new Error('component-ack-lost');}});const args=invocation();
  const first=await b.run(request(),()=>privateToolForCurrentCall()(args));assert.equal(first.effectsPossible,true);
  const second=await b.run(request(2),()=>privateToolForCurrentCall()(args));assert.equal(effects,1);assert.equal(second.exitCode,77);assert.equal(second.effectsPossible,true,'persistent prior intent must not become a known no-effect failure');
 });
 await scenario('completion persistence failure retains running intent and blocks replay',async()=>{
  let effects=0,home;
  const b=broker({execute:async({record})=>{record('running');effects++;const intents=join(home,'active-results-v1','tool-intents');chmodSync(intents,0o500);try{record('completed');return ack();}finally{chmodSync(intents,0o700);}}});home=b.pluginHome;const args=invocation();
  const first=await b.run(request(),()=>privateToolForCurrentCall()(args));assert.equal(first.exitCode,77);assert.equal(first.effectsPossible,true);
  const intents=join(home,'active-results-v1','tool-intents');const markers=readdirSync(intents).filter(f=>f.endsWith('.json'));assert.equal(markers.length,1);assert.equal(JSON.parse(readFileSync(join(intents,markers[0]),'utf8')).status,'running');
  const second=await b.run(request(2),()=>privateToolForCurrentCall()(args));assert.equal(effects,1);assert.equal(second.effectsPossible,true);
 });
 await scenario('old deadline not extended by late grant',async()=>{
  const realNow=Date.now;let clock=realNow();const gate=deferred(),entered=deferred();let effects=0;
  Date.now=()=>clock;
  try{const b=broker({grant:async()=>{entered.resolve();return gate.promise;},execute:async({assertAuthority,credential,record})=>{await credential();assertAuthority();record('running');effects++;return ack();}});const args=invocation();const pending=b.run(request(),()=>privateToolForCurrentCall()(args));await entered.promise;clock=args.deadlineMs+1;gate.resolve(grantValue());const result=await pending;assert.equal(effects,0);assert.equal(result.effectsPossible,false);assert.equal(result.exitCode,77);}finally{Date.now=realNow;}
 });
 await scenario('actor mismatch and nonhuman cannot invoke private tool',async()=>{
  const b=broker();for(const extra of [{senderType:'bot'},{requestUserUnionId:'on_foreign'},{requestLarkAppId:'cli_foreign'},{source:'schedule'},{taskId:'task_component'}])await b.run(request(ordinal++,'om_component',extra),()=>assert.equal(privateToolForCurrentCall(),undefined));
 });
 console.log(JSON.stringify({suite:'private-lark-independent-review',results}));
 if(results.some(r=>!r.passed))process.exitCode=1;
}finally{rmSync(root,{recursive:true,force:true});}
