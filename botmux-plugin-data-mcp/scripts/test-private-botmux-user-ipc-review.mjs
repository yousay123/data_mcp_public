import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {requestBotmuxUserGrant} from '../src/mcp/private-botmux-user-grant.js';
const root=realpathSync(mkdtempSync(join(tmpdir(),'private-user-ipc-review-'))),home=join(root,'plugin-home'),privateHome=join(home,'private'),statePath=join(root,'state.json'),tracePath=join(root,'trace.jsonl');
mkdirSync(home,{mode:0o700});mkdirSync(privateHome,{mode:0o700});
const source=`import {readFileSync,appendFileSync} from 'node:fs';
const state=()=>JSON.parse(readFileSync(process.env.BOTS_CONFIG,'utf8'));
const log=v=>appendFileSync(${JSON.stringify(tracePath)},JSON.stringify(v)+'\\n');
log({kind:'helper',pid:process.pid});
export const load=()=>[state().bot];
export function register(){console.log('COMPONENT_HELPER_STDOUT_MUST_BE_DISCARDED');console.error('COMPONENT_HELPER_STDERR_MUST_BE_DISCARDED');}
export async function token(app,secret,brand,openId){log({kind:'token',openId});return state().tokens[openId]??null;}
export function authState(){return{state:state().authorized?'authorized':'needs-login',expiresAt:new Date(Date.now()+60000).toISOString()};}
export async function resolve(p){if(state().delay)await new Promise(r=>setTimeout(r,state().delay));const credential=await p.botAppToken(p.openId);return credential?{ok:true,appId:p.bot.larkAppId,credential}:{ok:false};}
export async function tenant(appId){log({kind:'tenant',appId});return 'component-tenant-grant';}
export async function confirm(request){log({kind:'operation',request});if(state().confirmDelay)await new Promise(r=>setTimeout(r,state().confirmDelay));return state().allow===true;}
export const native=policy=>policy?.native===true;`;
const librarySha256=createHash('sha256').update(source).digest('hex'),libraryFile=`botmux-user-library-${librarySha256}.mjs`;
writeFileSync(join(privateHome,libraryFile),source,{mode:0o400});
const config={version:1,authSource:'botmux-user',privateHome,libraryFile,librarySha256,registryPath:statePath,cliBinary:'/bin/echo',allowedAppIds:['cli_component'],brand:'feishu'};
const caller={appId:'cli_component',openId:'ou_component',unionId:'on_component',sessionId:'session-component',turnId:'om_component'};
const initial=()=>({bot:{larkAppId:'cli_component',larkAppSecret:'component-app-secret',protectedResults:true,larkToolBinding:true,sandbox:'oncall'},tokens:{ou_component:'component-user-grant',ou_owner:'component-owner-grant'},authorized:true});
const save=value=>writeFileSync(statePath,JSON.stringify(value),{mode:0o600});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(fn){for(let i=0;i<80;i++){if(fn())return;await pause(20);}throw new Error('component condition timeout');}
const results=[];async function scenario(name,fn){try{await fn();results.push({name,passed:true});}catch(error){results.push({name,passed:false,error:error.message});}}
try{
 await scenario('IPC user grant stays exact and release ends its lease',async()=>{save(initial());const lease=await requestBotmuxUserGrant(config,caller,Date.now()+10000);assert.equal(lease.appId,caller.appId);assert.equal(lease.credential,'component-user-grant');lease.assertAuthority();lease.release();assert.throws(lease.assertAuthority,/authority_revoked/);const trace=readFileSync(tracePath,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.kind==='token');assert(trace.every(x=>x.openId===caller.openId));});
 await scenario('operation IPC pins actual actor/action/deadline and rechecks after waiting',async()=>{
  const value=initial();value.allow=true;save(value);
  const lease=await requestBotmuxUserGrant(config,caller,Date.now()+10000);
  assert.equal(await lease.confirmOperation({action:'check',caller:{openId:'ou_foreign'},deadlineMs:Date.now()+999999}),true);
  await lease.assertLiveAuthority();
  const trace=readFileSync(tracePath,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.kind==='operation');
  assert.deepEqual(trace.map(x=>x.request.action),['confirm','check']);
  for(const item of trace)assert.deepEqual(item.request.caller,caller);
  assert(trace.every(x=>x.request.deadlineMs===lease.expiresAt));
  value.confirmDelay=300;save(value);const pending=lease.confirmOperation({});
  await pause(80);value.authorized=false;save(value);
  await assert.rejects(pending,/authority_revoked|confirmation_unavailable/);lease.release();
 });
 await scenario('bot lease crosses real helper IPC without any personal token',async()=>{
  const value=initial();value.allow=true;value.authorized=false;value.tokens={};save(value);
  const before=readFileSync(tracePath,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.kind==='token').length;
  const lease=await requestBotmuxUserGrant({...config,resourceIdentity:'bot'},caller,Date.now()+10000);
  assert.equal(lease.mode,'bot');assert.equal(lease.appId,caller.appId);assert.equal(lease.credential,'component-tenant-grant');
  await lease.assertLiveAuthority();lease.release();
  const trace=readFileSync(tracePath,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(trace.filter(x=>x.kind==='token').length,before);
  assert(trace.filter(x=>x.kind==='tenant').every(x=>x.appId===caller.appId));
 });
 await scenario('releasing a waiting operation rejects its result',async()=>{
  const value=initial();value.allow=true;value.confirmDelay=500;save(value);
  const lease=await requestBotmuxUserGrant(config,caller,Date.now()+10000);
  const pending=lease.confirmOperation({});await pause(80);lease.release();
  await assert.rejects(pending,/authority_revoked|confirmation_unavailable/);
 });
 await scenario('missing current-person token never falls back to owner',async()=>{const value=initial();delete value.tokens.ou_component;save(value);await assert.rejects(requestBotmuxUserGrant(config,caller,Date.now()+10000),/user_authorization_required/);});
 await scenario('real helper observes live bot config revocation',async()=>{const value=initial();save(value);const lease=await requestBotmuxUserGrant(config,caller,Date.now()+10000);value.bot.protectedResults=false;save(value);await waitFor(()=>{try{lease.assertAuthority();return false;}catch{return true;}});lease.release();});
 await scenario('real helper observes auth-state revocation',async()=>{const value=initial();save(value);const lease=await requestBotmuxUserGrant(config,caller,Date.now()+10000);value.authorized=false;save(value);await waitFor(()=>{try{lease.assertAuthority();return false;}catch{return true;}});lease.release();});
 await scenario('cancel before IPC grant settles without a leaked helper',async()=>{const value=initial();value.delay=2000;save(value);const abort=new AbortController(),pending=requestBotmuxUserGrant(config,caller,Date.now()+10000,abort.signal);await pause(100);abort.abort();await assert.rejects(pending,/authorization_unavailable|authority_revoked/);});
 await scenario('helper terminates when its private IPC parent dies',async()=>{
  save(initial());const parent=join(root,'parent.mjs');const module=new URL('../src/mcp/private-botmux-user-grant.js',import.meta.url).href;
  writeFileSync(parent,`import {requestBotmuxUserGrant} from ${JSON.stringify(module)};await requestBotmuxUserGrant(${JSON.stringify(config)},${JSON.stringify(caller)},Date.now()+10000);process.stdout.write('READY\\n');setInterval(()=>{},1000);`);
  const child=spawn(process.execPath,[parent],{env:process.env,stdio:['ignore','pipe','pipe']});let stdout='';child.stdout.on('data',data=>stdout+=data);
  try{await waitFor(()=>stdout.includes('READY'));const helperPid=readFileSync(tracePath,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.kind==='helper').at(-1).pid;assert.notEqual(helperPid,child.pid);child.kill('SIGKILL');await new Promise(r=>child.once('close',r));await waitFor(()=>{try{process.kill(helperPid,0);return false;}catch{return true;}});}finally{child.kill('SIGKILL');}
 });
 console.log(JSON.stringify({suite:'private-botmux-user-ipc-review',results}));if(results.some(x=>!x.passed))process.exitCode=1;
}finally{rmSync(root,{recursive:true,force:true});}
