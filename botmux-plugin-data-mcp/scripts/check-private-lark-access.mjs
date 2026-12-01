// Operational, read-only authorization/identity check for an explicitly named
// current requester. Never creates a Base, writes a record, or prints tokens or
// user/profile contents. Run only by the trusted host operator.
import { join } from 'node:path';
import { readPrivateFile } from '../src/mcp/private-paths.js';
import { validatePrivateToolConfiguration } from '../src/mcp/private-lark-tools.js';
import { loadBotmuxUserDependencies } from '../src/private-tools/user-credential.js';
import { requestBotmuxUserGrant } from '../src/mcp/private-botmux-user-grant.js';
import { executePrivateLarkTool } from '../src/mcp/private-lark-executor.js';
const out = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true; process.stderr.write = () => true;
const args = {};
for (let i=2;i<process.argv.length;i+=2) args[process.argv[i].replace(/^--/,'')] = process.argv[i+1];
let lease;
const result = { identityResolved:false, userGrantReady:false, userInfoReadSucceeded:false, requesterIdentityVerified:false,
  businessQueriesOrWrites:false, scopeSnapshotAvailable:false, broadBitableReadScope:null, broadBitableWriteScope:null };
let stage = 'configuration';
try {
 if (!args['plugin-home']?.startsWith('/') || !/^cli_[A-Za-z0-9_-]{4,128}$/.test(args.app || '')
  || !/^[^\s@]+@[^\s@]+$/.test(args.email || '') || !/^[A-Za-z0-9_-]{8,200}$/.test(args.session || '') || !/^om_[A-Za-z0-9_-]{4,128}$/.test(args.turn || '')) throw new Error('operator_arguments_required');
 const privateHome = join(args['plugin-home'],'private');
 const descriptor = JSON.parse(readPrivateFile(privateHome,'mcp.json',65536).toString('utf8'));
 const config = {...validatePrivateToolConfiguration(JSON.parse(descriptor.server.env.DATA_MCP_PRIVATE_LARK_CONFIG)),privateHome};
 if (config.authSource !== 'botmux-user' || !config.allowedAppIds.includes(args.app)) throw new Error('operator_app_not_allowed');
 process.env.BOTS_CONFIG = config.registryPath;
 const deps = await loadBotmuxUserDependencies(config);
 const cfg = deps.load().find(bot=>bot.larkAppId===args.app);
 if (!cfg) throw new Error('operator_app_unavailable');
 const state = deps.register(cfg);
 if(args['inspect-app-scopes']==='true'){
  const access=await state.client.request({method:'GET',url:'/open-apis/application/v6/scopes'});
  result.appScopeLookupCode=access?.code;
  if(access?.code===0)result.appBaseScopes=(access.data?.scopes||[]).filter(x=>typeof x.scope_name==='string'&&/^(base|bitable):/.test(x.scope_name)).map(x=>({name:x.scope_name,type:x.scope_type,status:x.grant_status}));
 }
 stage = 'identity_lookup';
 const ids = await state.client.contact.v3.user.batchGetId({params:{user_id_type:'open_id'},data:{emails:[args.email],include_resigned:false}});
 const users = ids?.data?.user_list?.filter(user=>typeof user.user_id==='string' && /^ou_[A-Za-z0-9_-]+$/.test(user.user_id));
 if (ids.code!==0 || users?.length!==1) { result.providerCode=ids.code; throw new Error('operator_identity_unresolved'); }
 const profile = await state.client.contact.v3.user.get({path:{user_id:users[0].user_id},params:{user_id_type:'open_id'}});
 const unionId = profile?.data?.user?.union_id;
 if (profile.code!==0 || !/^on_[A-Za-z0-9_-]+$/.test(unionId || '')) {result.providerCode=profile.code;throw new Error('operator_identity_unresolved');}
 const caller = {appId:args.app,openId:users[0].user_id,unionId,sessionId:args.session,turnId:args.turn};
 result.identityResolved=true;
 stage='user_grant';
 lease=await requestBotmuxUserGrant(config,caller,Date.now()+30000);
 result.userGrantReady=true;result.scopeSnapshotAvailable=Array.isArray(lease.scopes);
 if(lease.scopes){result.baseScopeNames=lease.scopes.filter(s=>/^(bitable|base):/.test(s));result.broadBitableWriteScope=lease.scopes.includes('bitable:app');result.broadBitableReadScope=result.broadBitableWriteScope||lease.scopes.includes('bitable:app:readonly');}
 stage='user_info_read';
 const response=await executePrivateLarkTool({request:{args:['api','GET','/open-apis/authen/v1/user_info','--json','--as','user'],deadlineMs:Date.now()+15000},
  binding:{realBinary:config.cliBinary,appId:caller.appId,brand:config.brand},scratchRoot:join(args['plugin-home'],'active-results-v1','tool-scratch'),assertAuthority:lease.assertAuthority,credential:async()=>lease});
 result.cliExitCode=response.exitCode;
 let body;try{body=JSON.parse(response.stdout);}catch{}
 const data=body?.data?.data ?? body?.data ?? body;
 result.userInfoReadSucceeded=response.exitCode===0 && (body?.code===undefined || body.code===0);
 result.requesterIdentityVerified=result.userInfoReadSucceeded && (data?.union_id===unionId || lease.appId===caller.appId && data?.open_id===caller.openId);
 if(!result.requesterIdentityVerified){if(typeof body?.code==='number')result.providerCode=body.code;throw new Error('operator_identity_read_failed');}
 stage='completed';
} catch(error) { result.errorCode=/^(protected_tool_|operator_)[a-z_]+$/.test(error?.message)?error.message:'operator_check_failed'; }
finally {lease?.release();out(JSON.stringify({...result,stage})+'\n');if(stage!=='completed')process.exitCode=1;}
