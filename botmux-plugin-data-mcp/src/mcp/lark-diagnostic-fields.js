import {DIAGNOSTIC_SCOPE_NAMES,DIAGNOSTIC_PARAMETER_KEYS} from './lark-diagnostic-catalog.js';
const scopeNames=new Set(DIAGNOSTIC_SCOPE_NAMES),parameterKeys=new Set(DIAGNOSTIC_PARAMETER_KEYS);
const key=value=>typeof value==='string'&&/^(?:--)?[a-z][a-z0-9_-]{0,79}$/.test(value)?value.replace(/^--/,'').replaceAll('-','_'):undefined;
const subtypes=new Set(['app_scope_not_applied','missing_scope','token_scope_insufficient','permission_denied','invalid_argument']);
const scopeEvidence=new Set(['cli_missing_scopes','platform_permission_violations','absent']);
const parameterEvidence=new Set(['cli_structured','host_parser','absent']);
const roles=new Set(['unknown','resource_read','resource_create','record_write','owner_transfer','other','file_metadata_read','resource_metadata_read','members_read','public_permission_read','record_read','access_check']);
const count=value=>Number.isSafeInteger(value)&&value>=0&&value<=1000000?value:null;
export function staticParameterKey(value){const k=key(value);return parameterKeys.has(k)?k:undefined}
function role(method,path){
  if(method==='GET'&&/^\/open-apis\/drive\/v1\/permissions\/[^/]+\/members$/.test(path))return'members_read';
  if(method==='GET'&&/^\/open-apis\/drive\/v1\/permissions\/[^/]+\/public$/.test(path))return'public_permission_read';
  if(method==='POST'&&path==='/open-apis/drive/v1/metas/batch_query')return'file_metadata_read';
  if(method==='POST'&&/^\/open-apis\/drive\/v1\/permissions\/[^/]+\/members\/auth$/.test(path))return'access_check';
  if(method==='POST'&&/\/members\/transfer_owner$/.test(path))return'owner_transfer';
  if((['GET','HEAD'].includes(method)&&/\/records(?:\/[^/]+)?$/.test(path))||(method==='POST'&&/\/records\/(?:batch_get|search)$/.test(path)))return'record_read';
  if(['GET','HEAD'].includes(method)&&/^\/open-apis\/(?:base\/v3\/bases|bitable\/v1\/apps)\/[^/]+(?:\/tables(?:\/[^/]+)?)?$/.test(path))return'resource_metadata_read';
  if(['GET','HEAD'].includes(method))return'resource_read';
  if(method==='POST'&&path==='/open-apis/base/v3/bases')return'resource_create';
  if(/\/records(?:\/(?:batch_create|batch_update|[^/]+))?$/.test(path))return'record_write';
  return'other';
}
export function httpDiagnosticContext(frame){try{return{operation:role(frame.method,new URL(frame.url).pathname),method:frame.method,operationEvidence:'host_transport_request'}}catch{return{operation:'unknown'}}}
export function invocationDiagnosticContext(invocation){
  const verified=invocation.diagnosticContract?.verified===true;
  const allowedParameters=new Set(verified?(invocation.diagnosticContract.flagNames??[]).map(staticParameterKey).filter(Boolean):[]);
  let operation='unknown';
  if(verified&&invocation.command.length===1&&invocation.command[0]==='api'){
    try{operation=role(invocation.operands[0],new URL(invocation.operands[1],'https://open.feishu.cn').pathname)}catch{}
  }else if(verified){
    const commands={
      'base/+record-get':'record_read','base/+record-list':'record_read','base/+record-search':'record_read',
      'drive/permission.members/list':'members_read','drive/permission.members/auth':'access_check',
      'drive/permission.public/get':'public_permission_read','drive/permission.members/transfer_owner':'owner_transfer',
    };operation=commands[invocation.command.join('/')]??'unknown';
  }
  return{operation,operationEvidence:verified?'host_cli_contract':'unknown',allowedParameters};
}
export function structuredDiagnosticFields(error,context={}){
  const result={};if(subtypes.has(error?.subtype))result.errorSubtype=error.subtype;
  if(['authorization','permission'].includes(error?.type)){
    let reported,evidence='absent';
    if(Array.isArray(error.missing_scopes)){reported=error.missing_scopes;evidence='cli_missing_scopes'}
    else if(Array.isArray(error.permission_violations)){reported=error.permission_violations.map(v=>v?.type==='action_scope_required'?v.subject:undefined);evidence='platform_permission_violations'}
    result.scopeEvidence=evidence;result.reportedScopeCount=reported?.length??null;
    const limited=reported&&reported.length<=64;
    const accepted=limited?[...new Set(reported.filter(v=>typeof v==='string'&&scopeNames.has(v)))].sort():[];
    result.missingScopes=accepted.length?accepted:null;
    result.unrecognizedScopeCount=reported?(limited?reported.filter(v=>typeof v!=='string'||!scopeNames.has(v)).length:reported.length):null;
  }
  if(error?.type==='validation'){
    const reportedCount=(typeof error.param==='string'?1:0)+(Array.isArray(error.params)?error.params.length:0);
    if(reportedCount>64)return{...result,parameterEvidence:'cli_structured',reportedParameterCount:reportedCount,parameterKeys:null,unrecognizedParameterCount:reportedCount};
    const raw=[...(typeof error.param==='string'?[error.param]:[]),...(Array.isArray(error.params)?error.params.map(v=>v?.name):[])];
    result.parameterEvidence=raw.length?'cli_structured':'absent';result.reportedParameterCount=raw.length;
    const keys=raw.length<=64?[...new Set(raw.map(staticParameterKey).filter(v=>v&&context.allowedParameters?.has(v)))].sort():[];
    result.parameterKeys=keys.length?keys:null;
    result.unrecognizedParameterCount=raw.length<=64?raw.filter(v=>!staticParameterKey(v)||!context.allowedParameters?.has(staticParameterKey(v))).length:raw.length;
  }
  return result;
}
// Recheck every field at both the emit and persistence boundary. No raw error
// object, hint, URL, command, values or data-field path is serializable here.
export function projectDiagnosticFields(value,safe){
  if(roles.has(value?.operation))safe.operation=value.operation;
  if(['host_transport_request','host_cli_contract','unknown'].includes(value?.operationEvidence))safe.operationEvidence=value.operationEvidence;
  if(safe.source==='cli_envelope'&&subtypes.has(value?.errorSubtype)
    &&(safe.category==='permission'&&value.errorSubtype!=='invalid_argument'||safe.category==='parameter'&&value.errorSubtype==='invalid_argument'))safe.errorSubtype=value.errorSubtype;
  if(safe.source==='cli_envelope'&&safe.category==='permission'&&scopeEvidence.has(value?.scopeEvidence)){
    const raw=Array.isArray(value.missingScopes)?value.missingScopes:[];
    const names=raw.length<=64?[...new Set(raw.filter(v=>typeof v==='string'&&scopeNames.has(v)))].sort():[];
    safe.missingScopes=names.length?names:null;safe.scopeEvidence=value.scopeEvidence;
    safe.reportedScopeCount=count(value.reportedScopeCount);safe.unrecognizedScopeCount=count(value.unrecognizedScopeCount);
  }
  if(parameterEvidence.has(value?.parameterEvidence)){
    const raw=Array.isArray(value.parameterKeys)?value.parameterKeys:[];
    const keys=raw.length<=64?[...new Set(raw.map(staticParameterKey).filter(Boolean))].sort():[];
    safe.parameterKeys=keys.length?keys:null;safe.parameterEvidence=value.parameterEvidence;
    safe.reportedParameterCount=count(value.reportedParameterCount);safe.unrecognizedParameterCount=count(value.unrecognizedParameterCount);
  }
}
export function parserDiagnosticFields(error){const k=staticParameterKey(error.parameterKey);return{parameterKeys:k?[k]:null,parameterEvidence:k?'host_parser':'absent',reportedParameterCount:k?1:null,unrecognizedParameterCount:k?0:null}}
