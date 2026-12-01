import {randomUUID} from 'node:crypto';
import {readRegisteredResourceCheckpoint} from './registered-resource-checkpoint.js';

const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{4,200}$/.test(value);
const fail = code => { throw new Error(code); };
const fixedErrors = new Set(['protected_tool_authority_revoked', 'protected_tool_deadline',
  'protected_tool_host_library_unavailable', 'protected_tool_confirmation_unavailable',
  'protected_tool_user_policy_denied', 'protected_tool_resource_authority_required',
  'protected_tool_user_authorization_required', 'protected_tool_user_authorization_unavailable',
  'protected_tool_read_only_required', 'protected_tool_spawn_failed', 'protected_tool_output_limit']);
// Read scopes declared by the shipped CLI v1.0.69 Base/table get metadata.
// Unknown provider strings are counted, never copied into the outer context.
const readScopes = new Set(['base:app:read','base:table:read','base:field:read','base:view:read']);
const safeCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function parse(text) { try { return JSON.parse(text); } catch { return undefined; } }

function project(result, target) {
  const body = parse(result.stdout) ?? parse(result.stderr);
  if (result.effectsPossible !== false) fail('resource_inspection_read_only_unverified');
  if (body?.identity !== 'bot') return { status: 'unavailable', error_code:
    fixedErrors.has(result.stderr) ? result.stderr : 'resource_inspection_response_unverified', http_status: null };
  if (result.exitCode === 0 && body.ok === true) {
    const data = body.data;
    const id = target.kind === 'base' ? data?.base_token ?? data?.app_token : data?.id ?? data?.table_id;
    if (id !== target.id) return { status: 'unavailable', error_code: 'resource_inspection_response_unverified', http_status: null };
    return { status: 'exists', cli_identity: 'bot', provider_code: 0, http_status: null,
      // The CLI's success envelope does not retain HTTP status. Do not invent 200.
      ...(target.kind === 'table' ? { returned_field_count: Array.isArray(data.fields) ? data.fields.length : null,
        provider_record_count: safeCount(data.record_count) } : {}) };
  }
  const error = body?.error;
  return { status: 'not_confirmed', cli_identity: 'bot', http_status: null,
    provider_code: Number.isSafeInteger(error?.code) && error.code >= 0 && error.code <= 2147483647 ? error.code : null,
    error_code: 'resource_inspection_provider_rejected',
    reported_scope_count: Array.isArray(error?.missing_scopes) ? error.missing_scopes.length : null,
    missing_scopes: Array.isArray(error?.missing_scopes) ? [...new Set(error.missing_scopes.filter(v=>readScopes.has(v)))] : [],
  };
}

// No caller-selected IDs, shell commands, credential API, model, SQL or result
// payload. Only signed resource checkpoints for the active owner/revision.
export async function inspectRegisteredResources({ store, identity, execute, now = Date.now }) {
  try {
    const actor = execute?.resourceActor;
    if (typeof execute?.readOnly !== 'function' || actor?.mode !== 'bot'
      || actor.appId !== identity.appId || !token(actor.ownerOpenId)
      || !['feishu','lark'].includes(actor.brand)) fail('resource_inspection_channel_unavailable');
    const active = store.read(identity, now(), true);
    if (active.status !== 'active') fail('resource_inspection_no_active_result');
    const revision = { version: active.record.version, generationId: active.record.generationId };
    const {record,targets,check}=readRegisteredResourceCheckpoint({store,identity,revision,actor});
    const deadlineMs = now()+30000, resources=[];
    for (const target of targets) {
      check(); if(now()>=deadlineMs)fail('resource_inspection_deadline');
      const result = await execute.readOnly({callId:'inspect_'+randomUUID(),args:['api','GET',target.path,'--format','json','--as','bot'],
        deadlineMs,assertResultAuthority:check});
      check(); const safe=project(result,target);resources.push({kind:target.kind,roles:target.roles,...safe});
      if(safe.status==='unavailable')break;
    }
    return {status:'checked',scope:'signed_registered_resources_only',trusted_context_binding_verified:true,
      private_execution_binding_verified:resources.length>0&&resources.every(resource=>resource.cli_identity==='bot'),resource_identity:'bot',
      operation_state:record.state,registered_target_count:targets.length,checked_target_count:resources.length,resources,
      unknown_preserved:true,business_complete:false,observedAt:new Date(now()).toISOString()};
  } catch(error) {
    const allowed = new Set(['resource_inspection_channel_unavailable','resource_inspection_no_active_result',
      'resource_inspection_no_registered_resource','resource_inspection_ambiguous_resource','resource_inspection_limit_exceeded',
      'resource_inspection_binding_mismatch','resource_inspection_registry_invalid','resource_inspection_checkpoint_changed',
      'resource_inspection_deadline','resource_inspection_read_only_unverified']);
    return {status:'unavailable',error_code:allowed.has(error.message)?error.message:'resource_inspection_unavailable',unknown_preserved:true};
  }
}
