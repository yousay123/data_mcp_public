import {createHash} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {readPrivateFile} from './private-paths.js';
import {readRegisteredResourceCheckpoint} from './registered-resource-checkpoint.js';
import {LARK_RESOURCE_RULES} from './lark-resource-rules.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw new Error(`protected_tool_${code}`); };

export function assertResourceHistory({store, root, origin, resourceId, currentName, isolatedParentName, request}) {
  const names = readdirSync(root).filter(n => /^[a-f0-9]{64}\.json$/.test(n));
  if (names.length > 128) fail('operation_storage_capacity');
  for (const name of names) {
    if (name === currentName) continue;
    const value = JSON.parse(readPrivateFile(root, name, 1024 * 1024)), {mac, ...core} = value;
    if (mac !== store.digest('resource-operation-record-v1', [JSON.stringify(core)])) fail('operation_state_invalid');
    if (value.origin !== origin || value.resourceId !== resourceId) continue;
    if (name !== isolatedParentName && (value.state === 'transferred' || value.pending || value.state === 'unknown')) fail('outcome_unknown');
    if (request && value.receipts?.some(r => request.method === r.intent?.method
      && request.url.href === r.intent?.url && sha(request.body) === r.intent?.bodySha256)) fail('already_attempted');
  }
}

// Transport authorization, not a resource workflow. The agent still chooses
// and runs ordinary CLI/API calls. A signed creation ACK identifies a permitted
// destination across turns; it does not settle or replay any earlier request.
export function registeredResourceAuthority(options) {
  const {store, identity, revision, caller, brand, resourceIdentity} = options;
  if (resourceIdentity !== 'bot') fail('new_resource_authorization_required');
  const checkpoint = readRegisteredResourceCheckpoint({store, identity, revision,
    actor: {mode: 'bot', appId: caller.appId, ownerOpenId: caller.openId, brand: brand ?? 'feishu'}});
  const {record, targets} = checkpoint;
  const tables = targets.filter(t => t.kind === 'table' && t.roles.includes('acknowledged_table'));
  if (!tables.length) fail('registered_destination_required');
  // An unresolved exact DELETE of a different table remains isolated. No
  // blanket exception for an unknown root, batch, transfer or overlapping write.
  if (record.pending) {
    const intent = record.pending.intent;
    const target = targets.find(t => t.roles.includes('pending_target'));
    if (record.state !== 'unknown'
      || intent?.method !== 'DELETE' || intent.bodySha256 !== sha(Buffer.alloc(0))
      || !target || tables.some(t => t.path === target.path)) fail('outcome_unknown');
  } else if (record.state !== 'active') fail('outcome_unknown');
  const continuation = {parentName: checkpoint.name, parentSha256: sha(checkpoint.bytes),
    resourceId: record.resourceId, tableIds: tables.map(t => t.id).sort()};
  const namespace = store.digest('resource-destination-v1', [record.origin, identity.appId, record.resourceId]);
  return {
    checkpoint, continuation, namespace,
    check(currentName, request) {
      checkpoint.check();
      assertResourceHistory({store, root: checkpoint.root, origin: record.origin, resourceId: record.resourceId,
        currentName, isolatedParentName: checkpoint.name, request});
    },
  };
}

export function resourceApprovalRequest({frame, request, record, revision, caller, resourceIdentity}) {
  // Do not copy data rows into the host confirmation card. Bind its safe
  // summary to the actual HTTP intent by a separate, durable content hash.
  const rule = LARK_RESOURCE_RULES.find(rule => rule.kind === record.rule && rule.revision === record.ruleRevision);
  if (!rule) fail('configuration_invalid');
  // Both query values and path suffixes can contain model-controlled data.
  // Only the signed namespace root is visible to the unprotected Ask service.
  const url = record.origin + rule.collection + (record.resourceId ? '/'+record.resourceId : '');
  const command = 'api';
  const body = JSON.stringify({scope: record.resourceId ? 'registered_destination' : 'new_destination',
    action: record.pending.transfer ? 'owner_transfer' : 'resource_write', resourceId: record.resourceId, method: frame.method,
    bodySha256: record.pending.intent.bodySha256, requestUrlSha256: sha(request.url.href), actualIntentHash: record.pending.intentHash,
    generationId: revision.generationId, version: revision.version});
  return {operationId: record.operationId, caller: {...caller}, revision: {...revision}, resourceIdentity,
    command, method: frame.method, url, body,
    intentHash: sha(JSON.stringify([command, frame.method, url, sha(body)]))};
}
