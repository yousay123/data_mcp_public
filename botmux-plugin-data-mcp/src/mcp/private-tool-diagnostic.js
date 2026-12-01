import {createHash,randomUUID} from 'node:crypto';
import {writeFileSync,renameSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {PrivateLarkInvocationError} from './private-lark-invocation.js';
import {assertPrivateDirectory} from './private-paths.js';
import {structuredDiagnosticFields,projectDiagnosticFields,parserDiagnosticFields,httpDiagnosticContext} from './lark-diagnostic-fields.js';

const stages = new Set(['unknown','broker','preflight','credential','authority','control_protocol','resource_begin','resource_ack','transport','cli_result']);
const sources = new Set(['host_guard','private_executor','cli_exit','cli_envelope','unknown']);
const categories = new Set(['parameter','permission','authentication','deadline','network','guard','provider','internal','unknown']);
const codes = new Set([
  'unknown','protected_tool_cli_argument','protected_tool_cli_metadata','protected_tool_invalid_request','protected_tool_invalid_files','protected_tool_scratch_required','protected_tool_scratch_invalid',
  'protected_tool_installation_unavailable','protected_tool_user_identity_required','protected_tool_credential_operation_denied',
  'protected_tool_destructive_operation_denied','protected_tool_read_only_required','protected_tool_resource_authority_required',
  'protected_tool_authority_revoked','protected_tool_deadline','protected_tool_outcome_unknown','protected_tool_spawn_failed',
  'protected_tool_output_limit','protected_tool_control_protocol','protected_tool_control_configuration',
  'protected_tool_identity_required','protected_tool_user_policy_denied','protected_tool_user_authorization_required',
  'protected_tool_user_authorization_unavailable','protected_tool_confirmation_unavailable','protected_tool_operation_denied',
  'protected_tool_current_actor_unverified','protected_tool_confirmation_invalid','protected_tool_already_attempted',
  'protected_tool_new_resource_authorization_required','protected_tool_registered_destination_required','protected_tool_live_authority_required',
  'protected_tool_resource_outside_operation','protected_tool_operation_state_invalid','protected_tool_operation_ack_mismatch',
  'protected_tool_resource_ack_required','protected_tool_operation_storage_capacity','protected_tool_operation_storage_invalid',
  'protected_tool_operation_storage_busy','protected_tool_configuration_invalid','protected_tool_unsafe_storage',
  'protected_tool_guard_configuration','protected_tool_guard_integrity','result_store_version_changed',
  'resource_inspection_no_registered_resource','resource_inspection_ambiguous_resource','resource_inspection_binding_mismatch',
  'resource_inspection_registry_invalid','resource_inspection_checkpoint_changed',
  'cli_exit_network','cli_exit_parameter','cli_exit_auth_or_config','cli_exit_internal','cli_exit_policy','cli_exit_confirmation',
  'cli_permission','cli_authentication','cli_parameter','cli_network','cli_provider','cli_internal',
]);
const cliTypes = new Map([
  ['permission',['permission','cli_permission']],['authorization',['permission','cli_permission']],
  ['authentication',['authentication','cli_authentication']],['validation',['parameter','cli_parameter']],
  ['network',['network','cli_network']],['api',['provider','cli_provider']],['internal',['internal','cli_internal']],
]);
const exits = new Map([[2,['parameter','cli_exit_parameter']],[3,['unknown','cli_exit_auth_or_config']],
  [4,['network','cli_exit_network']],[5,['internal','cli_exit_internal']],[6,['guard','cli_exit_policy']],[10,['guard','cli_exit_confirmation']]]);
const sha = value => createHash('sha256').update(value).digest('hex');
const safeCode = value => codes.has(value) ? value : 'unknown';

export function projectToolDiagnostic(value) {
  const safe = {stage: stages.has(value?.stage) ? value.stage : 'unknown', source: sources.has(value?.source) ? value.source : 'unknown',
    category: categories.has(value?.category) ? value.category : 'unknown', code: safeCode(value?.code)};
  if (safe.code === 'unknown') safe.category = 'unknown';
  if (['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(value?.method)) safe.method = value.method;
  for (const [key,min,max] of [['exitCode',-127,255],['providerCode',0,2147483647],['httpStatus',100,599]])
    if (Number.isSafeInteger(value?.[key]) && value[key] >= min && value[key] <= max) safe[key] = value[key];
  projectDiagnosticFields(value,safe);
  return safe;
}
export function toolFailureDiagnostic(error, stage, operation) {
  const code = error instanceof PrivateLarkInvocationError
    ? error.kind==='argument'?'protected_tool_cli_argument':error.kind==='metadata'?'protected_tool_cli_metadata':error.kind==='account_policy'?'protected_tool_credential_operation_denied':'unknown'
    : safeCode(error?.message);
  const category = code === 'protected_tool_deadline' ? 'deadline'
    : ['protected_tool_cli_argument','protected_tool_invalid_request','protected_tool_invalid_files','protected_tool_user_identity_required'].includes(code) ? 'parameter'
    : ['protected_tool_identity_required','protected_tool_current_actor_unverified','protected_tool_authority_revoked','protected_tool_user_authorization_required'].includes(code) ? 'authentication'
    : code === 'protected_tool_cli_metadata' || ['protected_tool_spawn_failed','protected_tool_installation_unavailable'].includes(code) ? 'internal'
    : code === 'unknown' || code === 'protected_tool_outcome_unknown' ? 'unknown' : 'guard';
  return projectToolDiagnostic({stage,source:stage.startsWith('resource_') || stage === 'control_protocol' ? 'host_guard' : 'private_executor',category,code,...operation,
    ...(error instanceof PrivateLarkInvocationError?parserDiagnosticFields(error):{})});
}
export function cliFailureDiagnostic(result, outputFiltered, context) {
  let envelope;
  if (!outputFiltered) for (const text of [result.stdout,result.stderr]) {
    try { const value=JSON.parse(text); if (value?.ok === false && value.error && typeof value.error === 'object') {envelope=value;break;} } catch {}
  }
  const typed = cliTypes.get(envelope?.error?.type);
  const fallback = exits.get(result.exitCode);
  const [category,code] = typed ?? fallback ?? ['unknown','unknown'];
  return projectToolDiagnostic({stage:'cli_result',source:typed?'cli_envelope':'cli_exit',category,code,exitCode:result.exitCode,
    ...(context?{operation:context.operation,operationEvidence:context.operationEvidence}:{}),
    ...(envelope ? {providerCode:envelope.error.code,...structuredDiagnosticFields(envelope.error,context)} : {})});
}
export function controlOperation(frame) {
  return httpDiagnosticContext(frame);
}
export function emitToolDiagnostic(callback, value) {
  // Diagnostics cannot turn a denied request into an allowed one, nor mask
  // the original outcome if the diagnostic store itself is unavailable.
  try {callback?.(projectToolDiagnostic(value))} catch {}
}
export function createToolDiagnosticSink({root,caller,callId,revision,now=Date.now}) {
  const callerKey=sha(JSON.stringify([caller.appId,caller.sessionId,caller.unionId,caller.turnId]));
  const callKey=sha(JSON.stringify([caller,callId])),attemptId=randomUUID(),path=join(root,callKey+'-'+attemptId+'.diagnostic');
  const context={schemaVersion:1,callerKey,callKey,attemptId,startedAt:now(),notExecutionAuthority:true};
  if (Number.isSafeInteger(revision?.version) && revision.version > 0 && /^[a-f0-9-]{36}$/.test(revision.generationId??'')) context.resultRevision={version:revision.version,generationId:revision.generationId};
  let count=0,first,events=[];
  return value=>{
    mkdirSync(root,{recursive:true,mode:0o700});assertPrivateDirectory(root);
    const safe={...projectToolDiagnostic(value),observedAt:now()};first??=safe;count++;
    events=[...events,safe].slice(-8);
    const bytes=JSON.stringify({...context,updatedAt:now(),count,first,events,truncated:count>events.length});
    const temp=join(root,'.diagnostic-'+randomUUID());writeFileSync(temp,bytes,{mode:0o600,flag:'wx'});renameSync(temp,path);
  };
}
