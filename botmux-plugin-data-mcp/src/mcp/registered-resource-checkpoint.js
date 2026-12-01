import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {assertPrivateDirectory,readPrivateFile} from './private-paths.js';
import {LARK_RESOURCE_RULES} from './lark-resource-rules.js';
const sha=value=>createHash('sha256').update(value).digest('hex');
const token=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{4,200}$/.test(value);
const fail=code=>{throw new Error(code)};
// Host-only signed creation evidence. Never loads the protected result payload.
export function readRegisteredResourceCheckpoint({store,identity,revision,actor}) {
  store.assertMetadataVersion(identity,revision);
    const binding = store.binding(identity).bindingKey;
    const root = join(store.root, 'resource-operations');
    try { assertPrivateDirectory(root); } catch (error) {
      if (error.code === 'ENOENT') fail('resource_inspection_no_registered_resource'); throw error;
    }
    const names = readdirSync(root).filter(n => /^[a-f0-9]{64}\.json$/.test(n));
    if (names.length > 128) fail('resource_inspection_limit_exceeded');
    const matches = [];
    for (const name of names) {
      const bytes = readPrivateFile(root, name, 1024*1024), value = JSON.parse(bytes), {mac,...core} = value;
      if (mac !== store.digest('resource-operation-record-v1',[JSON.stringify(core)])) fail('resource_inspection_registry_invalid');
      if (value.binding !== binding || value.version !== revision.version || value.generationId !== revision.generationId) continue;
      if (value.ownerOpenId !== actor.ownerOpenId || value.resourceIdentity !== 'bot') fail('resource_inspection_binding_mismatch');
      if(value.continuation)continue;
      if (!value.resourceId) continue; // Absence is not evidence that a create never happened.
      matches.push({name,bytes,value});
    }
    if (!matches.length) fail('resource_inspection_no_registered_resource');
    if (matches.length !== 1) fail('resource_inspection_ambiguous_resource');
    const selected = matches[0], record = selected.value;
    const origin = actor.brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    if (record.schemaVersion !== 1 || record.rule !== 'lark-base-v3' || record.origin !== origin
      || !LARK_RESOURCE_RULES.some(rule=>rule.kind===record.rule&&rule.revision===record.ruleRevision)
      || !token(record.resourceId) || !Array.isArray(record.receipts)
      || record.receipts.length>128
      || !['active','unknown','transferred'].includes(record.state)) fail('resource_inspection_registry_invalid');
    const collection = '/open-apis/base/v3/bases', basePath = collection+'/'+record.resourceId;
    const targets = new Map();
    const add = (kind,id,role) => {
      if (!token(id)) fail('resource_inspection_registry_invalid');
      const path = kind === 'base' ? basePath : basePath+'/tables/'+id;
      const prior = targets.get(path); if (prior) { if(!prior.roles.includes(role))prior.roles.push(role); }
      else targets.set(path,{path,kind,id,roles:[role]});
    };
    let rootVerified = false, resourceUrl;
    for (const receipt of record.receipts) {
      if (!/^[a-f0-9]{64}\.ack$/.test(receipt.proofName??'')) fail('resource_inspection_registry_invalid');
      const proof = JSON.parse(readPrivateFile(root,receipt.proofName,12*1024*1024)), {mac,...core} = proof;
      if (mac !== store.digest('resource-provider-proof-v1',[JSON.stringify(core)])
        || core.operationId !== record.operationId || core.binding !== binding || core.origin !== origin
        || core.generationId !== revision.generationId || core.version !== revision.version || core.turnId !== record.turnId
        || core.callId !== receipt.callId || core.channelId !== receipt.channelId || core.intentHash !== receipt.intentHash
        || JSON.stringify(core.intent) !== JSON.stringify(receipt.intent)
        || typeof core.body!=='string' || Buffer.from(core.body,'base64').toString('base64')!==core.body
        || sha(Buffer.from(core.body,'base64')) !== receipt.sha256
        || !Number.isInteger(core.status) || core.status < 200 || core.status >= 300) fail('resource_inspection_registry_invalid');
      const url = new URL(core.intent.url), body = JSON.parse(Buffer.from(core.body,'base64'));
      if (url.origin !== origin || url.search || url.hash || url.username || url.password || body.code !== 0) fail('resource_inspection_registry_invalid');
      if (core.intent.method === 'POST' && url.pathname === collection) {
        const id = body.data?.base_token ?? body.data?.app_token;
        if (id !== record.resourceId) fail('resource_inspection_registry_invalid');
        rootVerified = true; add('base',id,'created_resource');
        try { const url=new URL(body.data.url);if(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)&&url.pathname==='/base/'+id)resourceUrl=url.href; }catch{}
      } else if (core.intent.method === 'POST' && url.pathname === basePath+'/tables') {
        add('table',body.data?.id ?? body.data?.table_id ?? body.data?.table?.id ?? body.data?.table?.table_id,'acknowledged_table');
      }
    }
    if (!rootVerified) fail('resource_inspection_registry_invalid');
    if (record.pending?.intent?.method === 'DELETE') {
      const url = new URL(record.pending.intent.url), prefix = basePath+'/tables/';
      if (url.origin !== origin || url.search || url.hash || url.username || url.password || !url.pathname.startsWith(prefix)
        || !token(url.pathname.slice(prefix.length))) fail('resource_inspection_registry_invalid');
      add('table',url.pathname.slice(prefix.length),'pending_target');
    }
    if(targets.size>12)fail('resource_inspection_limit_exceeded');
    const check = () => {
      store.assertMetadataVersion(identity, revision);
      if (!readPrivateFile(root,selected.name,1024*1024).equals(selected.bytes)) fail('resource_inspection_checkpoint_changed');
    };
    return {root,record,name:selected.name,bytes:selected.bytes,targets:[...targets.values()],resourceUrl,check};
}
