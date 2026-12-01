import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,readdirSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {ResultStore} from '../src/mcp/result-store.js';
import {ResourceOperationScope} from '../src/mcp/resource-operation-scope.js';
import {inspectRegisteredResources} from '../src/mcp/registered-resource-inspection.js';
import {createPrivateToolBroker,privateToolForCurrentCall,validatePrivateToolConfiguration} from '../src/mcp/private-lark-tools.js';
import {executePrivateLarkTool} from '../src/mcp/private-lark-executor.js';
assert.equal(process.env.BOTMUX_FENCED_RUN,'1');
const home=mkdtempSync(join(tmpdir(),'registered-resource-inspection-'));let serial=0,call=0;
const frame=(path='/open-apis/base/v3/bases')=>({callId:(++call).toString(16).padStart(48,'0'),command:'api',method:'POST',url:'https://open.feishu.cn'+path,body:Buffer.from('{}').toString('base64')});
const ack=(request,data)=>({callId:request.callId,status:200,body:Buffer.from(JSON.stringify({code:0,data})).toString('base64')});
async function setup(){const root=join(home,'case-'+(++serial)),identity={appId:'cli_fixture',unionId:'on_fixture',sessionId:'fixture-'+serial};
 const store=new ResultStore({pluginHome:root,secret:'fixture-only-key-'.repeat(3)}),record=store.put(identity,{private:'DO_NOT_EXPORT_CACHE'}),revision={version:record.version,generationId:record.generationId};
 const caller={...identity,openId:'ou_fixture',turnId:'om_fixture'};
 const scope=new ResourceOperationScope({store,identity,revision,caller,resourceIdentity:'bot',channelId:'a'.repeat(64),approve:async()=>true,assertAuthority(){},assertLive:async()=>{}});
 const base=frame();await scope.begin(base);scope.acknowledge(ack(base,{base_token:'base_fixture'}));
 const table=frame('/open-apis/base/v3/bases/base_fixture/tables');await scope.begin(table);scope.acknowledge(ack(table,{id:'tbl_created',fields:[{name:'DO_NOT_EXPORT_FIELD'}]}));
 const current=scope.read();scope.save({...current,state:'unknown',pending:{callId:'f'.repeat(48),channelId:'b'.repeat(64),intentHash:'c'.repeat(64),intent:{method:'DELETE',command:'base/+base-create',url:'https://open.feishu.cn/open-apis/base/v3/bases/base_fixture/tables/tbl_default',bodySha256:'d'.repeat(64)}}});
 const snapshot=()=>Object.fromEntries(readdirSync(scope.root).filter(n=>n.endsWith('.json')||n.endsWith('.ack')).map(n=>[n,readFileSync(join(scope.root,n)).toString('base64')]));
 const before=snapshot();const read=store.read.bind(store);store.read=(id,now,metadata)=>{assert.equal(metadata,true,'inspection cannot decode cached payload');return read(id,now,metadata);};
 let calls=[];
 const execute=Object.assign(async()=>{throw Error('generic_write_executor_forbidden');},{resourceActor:{mode:'bot',appId:identity.appId,ownerOpenId:caller.openId,brand:'feishu'},readOnly:async input=>{calls.push(input);assert.deepEqual(input.args.slice(0,2),['api','GET']);assert(!input.createResourceScope);assert(input.assertResultAuthority);return{exitCode:0,stdout:JSON.stringify({ok:true,identity:'bot',data:input.args[2].endsWith('/base_fixture')?{base_token:'base_fixture',name:'DO_NOT_EXPORT_BASE'}:{id:input.args[2].split('/').at(-1),fields:[{name:'DO_NOT_EXPORT_FIELD'}],record_count:0,records:[{secret:'DO_NOT_EXPORT_ROW'}],token:'DO_NOT_EXPORT_TOKEN'}}),stderr:'',effectsPossible:false};}});
 return{root,store,identity,revision,caller,scope,execute,calls,snapshot,before};
}
const run=c=>inspectRegisteredResources(c);
try{
 const c=await setup();const result=await run(c);assert.equal(result.status,'checked');assert.equal(result.checked_target_count,3);assert(result.resources.every(r=>r.status==='exists'&&r.cli_identity==='bot'&&r.http_status===null));assert.equal(result.resources[1].returned_field_count,1);assert.equal(result.resources[1].provider_record_count,0);assert.equal(result.business_complete,false);assert(!JSON.stringify(result).includes('DO_NOT_EXPORT'));assert.deepEqual(c.snapshot(),c.before);assert(c.calls.every(x=>x.deadlineMs===c.calls[0].deadlineMs));
 const owner=await setup();owner.execute.resourceActor.ownerOpenId='ou_other';assert.equal((await run(owner)).error_code,'resource_inspection_binding_mismatch');assert.equal(owner.calls.length,0);
 const app=await setup();app.execute.resourceActor.appId='cli_other';assert.equal((await run(app)).error_code,'resource_inspection_channel_unavailable');assert.equal(app.calls.length,0);
 const brand=await setup();brand.execute.resourceActor.brand='lark';assert.equal((await run(brand)).error_code,'resource_inspection_registry_invalid');assert.equal(brand.calls.length,0);
 const corrupt=await setup();const record=JSON.parse(readFileSync(corrupt.scope.path));record.resourceId='base_foreign';writeFileSync(corrupt.scope.path,JSON.stringify(record),{mode:0o600});assert.equal((await run(corrupt)).error_code,'resource_inspection_registry_invalid');assert.equal(corrupt.calls.length,0);
 const changed=await setup();const callback=changed.execute.readOnly;changed.execute.readOnly=async input=>{const response=await callback(input);changed.scope.save({...changed.scope.read(),lastAckFailure:{category:'transport',observedAt:Date.now()}});return response;};assert.equal((await run(changed)).error_code,'resource_inspection_checkpoint_changed');assert.equal(changed.calls.length,1);
 const effects=await setup();effects.execute.readOnly=async()=>({exitCode:0,stdout:'DO_NOT_EXPORT',effectsPossible:true});assert.equal((await run(effects)).error_code,'resource_inspection_read_only_unverified');
 const rejected=await setup();rejected.execute.readOnly=async()=>({exitCode:4,stdout:'',stderr:JSON.stringify({ok:false,identity:'bot',error:{code:991001,message:'DO_NOT_EXPORT',missing_scopes:['base:table:read','NOT_A_SCOPE_WITH_PRIVATE_TEXT','private:credential123']}}),effectsPossible:false});const error=await run(rejected);assert(error.resources.every(r=>r.status==='not_confirmed'&&r.provider_code===991001));assert.deepEqual(error.resources[0].missing_scopes,['base:table:read']);assert(!JSON.stringify(error).includes('DO_NOT_EXPORT'));assert(!JSON.stringify(error).includes('private:credential123'));assert.equal(error.resources[0].reported_scope_count,3);
 const late=await setup();late.store.put(late.identity,{});assert.equal((await run(late)).error_code,'resource_inspection_no_registered_resource');assert.equal(late.calls.length,0);
 // Actual broker + enforcing executor, fake credential provider/CLI only.
 const real=await setup();mkdirSync(join(real.root,'private'),{mode:0o700});let grants=0,dispatches=0;
 const config=validatePrivateToolConfiguration({version:1,authSource:'botmux-user',resourceIdentity:'bot',libraryFile:'botmux-user-library-'+'a'.repeat(64)+'.mjs',librarySha256:'a'.repeat(64),registryPath:'/fixture/bots.json',cliBinary:'/bin/echo',allowedAppIds:['cli_fixture'],brand:'feishu'});
 const help=command=>command.length?'Usage:\n  lark-cli api METHOD PATH [flags]\nFlags:\n  -h, --help   help\n      --format string   format\nRisk: write\n':'Usage:\n  lark-cli [command]\nAvailable Commands:\n  api  API\nFlags:\n  -h, --help   help\n';
 const broker=createPrivateToolBroker({configuration:Promise.resolve(config),sessionId:real.identity.sessionId,pluginHome:real.root,mode:()=> 'dual',grant:async()=>{grants++;return{appId:'cli_fixture',mode:'bot',credential:'DO_NOT_EXPORT_TOKEN',expiresAt:Date.now()+60000,assertAuthority(){},release(){}};},execute:input=>executePrivateLarkTool({...input,readHelp:help,run:async(binary,args,env)=>{dispatches++;assert.equal(env.LARKSUITE_CLI_APP_ID,'cli_fixture');assert.equal(env.LARKSUITE_CLI_STRICT_MODE,'bot');assert(!env.LARKSUITE_CLI_USER_ACCESS_TOKEN);assert.deepEqual(args.slice(0,2),['api','GET']);const id=args[2].split('/').at(-1);return{exitCode:0,stdout:JSON.stringify({ok:true,identity:'bot',data:id==='base_fixture'?{base_token:id}:{id,fields:[]}}),stderr:''};}})});
 const meta={botmuxTrustedCaller:{requestLarkAppId:'cli_fixture',requestUserOpenId:'ou_fixture',requestUserUnionId:'on_fixture',sessionId:real.identity.sessionId,turnId:'om_real_component',senderType:'user',hostCapabilities:['result_delivery_receipt_only_v1']}};
 await broker.run({id:1,params:{_meta:meta}},async()=>{const value=await inspectRegisteredResources({...real,execute:privateToolForCurrentCall()});assert.equal(value.checked_target_count,3);assert(!JSON.stringify(value).includes('DO_NOT_EXPORT'));});assert.equal(grants,3);assert.equal(dispatches,3);assert.deepEqual(real.snapshot(),real.before);
 await broker.run({id:2,params:{_meta:{botmuxTrustedCaller:{...meta.botmuxTrustedCaller,senderType:'bot'}}}},async()=>assert.equal((await inspectRegisteredResources({...real,execute:privateToolForCurrentCall()})).error_code,'resource_inspection_channel_unavailable'));assert.equal(grants,3);
 console.log(JSON.stringify({suite:'registered-resource-inspection',passed:true,exactReadOnlyTargets:3,realBrokerAndExecutor:true,ownershipSignatureRevisionAndBrandGuards:true,noCredentialsOrPayloadExport:true,pendingAndProofsUnchanged:true,realNetworkCalls:0,modelAndQueryCalls:0}));
}finally{rmSync(home,{recursive:true,force:true});}
