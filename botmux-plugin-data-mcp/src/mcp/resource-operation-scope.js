import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, lstatSync, openSync, closeSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivateFile } from './private-paths.js';
import { LARK_RESOURCE_RULES } from './lark-resource-rules.js';
import { ResourceAuditBudget } from './resource-audit-budget.js';
import { destructiveLarkRequest } from './lark-destructive-policy.js';
import { registeredResourceAuthority, resourceApprovalRequest, assertResourceHistory } from './registered-resource-authority.js';

const fail = code => { throw new Error(`protected_tool_${code}`); };
const sha = value => createHash('sha256').update(value).digest('hex');
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{4,200}$/.test(value);
const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Runs only in the trusted private parent. The model supplies no operation
 * ID, resource proof, policy, ACK or approval fact. The real transport does. */
export class ResourceOperationScope {
  constructor({ store, identity, revision, caller, approve, assertAuthority, assertLive, channelId, rules = LARK_RESOURCE_RULES, brand = 'feishu', resourceIdentity = 'user' }) {
    if (caller?.unionId !== identity.unionId || caller?.appId !== identity.appId || caller?.sessionId !== identity.sessionId
      || !/^om_[A-Za-z0-9_-]+$/.test(caller?.turnId || '')) fail('identity_required');
    this.store = store; this.identity = { ...identity }; this.revision = { ...revision }; this.caller = { ...caller };
    if (!['user', 'bot'].includes(resourceIdentity)) fail('configuration_invalid');
    this.resourceIdentity = resourceIdentity;
    this.approve = approve; this.authority = assertAuthority; this.rules = rules;
    this.live = assertLive;
    if (!['feishu', 'lark'].includes(brand)) fail('configuration_invalid');
    this.origin = brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    if (!/^[a-f0-9]{64}$/.test(channelId || '')) fail('control_configuration');
    this.channelId = channelId;
    this.root = join(store.root, 'resource-operations');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077
      || process.getuid && stat.uid !== process.getuid()) fail('unsafe_storage');
    this.name = store.digest('resource-operation-v1', [store.binding(identity).bindingKey, revision.generationId, revision.version, caller.turnId]) + '.json';
    this.path = join(this.root, this.name); this.possibleEffects = false;
    this.readCalls = new Set();
    this.seenCalls = new Set();
    this.budget = new ResourceAuditBudget({ root: this.root, store, maxBytes: store.resourceAuditMaxBytes ?? store.maxTotalBytes });
  }
  check() { this.authority(); this.store.assertMetadataVersion(this.identity, this.revision); this.registered?.checkpoint.check(); }
  read() {
    try {
      const value = JSON.parse(readPrivateFile(this.root, this.name, 1024 * 1024).toString('utf8'));
      const { mac, ...core } = value;
      if (mac !== this.store.digest('resource-operation-record-v1', [JSON.stringify(core)])) fail('operation_state_invalid');
      if (value.schemaVersion !== 1 || value.binding !== this.store.binding(this.identity).bindingKey
        || value.generationId !== this.revision.generationId || value.version !== this.revision.version
        || value.turnId !== this.caller.turnId || value.origin !== this.origin || value.resourceIdentity !== this.resourceIdentity
        || value.ownerOpenId !== this.caller.openId || !token(value.operationId)
        || !Array.isArray(value.receipts) || !this.rules.some(rule => rule.kind === value.rule && rule.revision === value.ruleRevision)
        || !['awaiting_approval', 'active', 'unknown', 'denied', 'transferred'].includes(value.state)) fail('operation_state_invalid');
      return value;
    } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  save(value) {
    const { mac: _previousMac, ...core } = value;
    const text = JSON.stringify({ ...core, mac: this.store.digest('resource-operation-record-v1', [JSON.stringify(core)]) });
    if (Buffer.byteLength(text) > 1024 * 1024) fail('operation_storage_capacity');
    this.store.atomicWrite(this.path, text, true);
  }
  locked(run) {
    const lock = this.path + '.lock'; let fd;
    try { fd = openSync(lock, 'wx', 0o600); } catch { fail('outcome_unknown'); }
    try { return run(); } finally { closeSync(fd); unlinkSync(lock); }
  }
  request(frame) {
    if (!frame || !/^[a-f0-9]{48}$/.test(frame.callId || '') || typeof frame.command !== 'string'
      || !['GET', 'HEAD', ...writeMethods].includes(frame.method)) fail('invalid_request');
    let url;
    try { url = new URL(frame.url); } catch { fail('invalid_request'); }
    if (url.origin !== this.origin
      || url.username || url.password || url.hash || !/^\/open-apis\/[A-Za-z0-9/_-]+$/.test(url.pathname)) fail('invalid_request');
    const body = Buffer.from(frame.body || '', 'base64');
    if (body.length > 8 * 1024 * 1024 || body.toString('base64') !== (frame.body || '')) fail('invalid_request');
    if (/^\/open-apis\/(?:auth|authen|application)(?:\/|$)/.test(url.pathname)
      && !(frame.method === 'GET' && url.pathname === '/open-apis/authen/v1/user_info')) fail('credential_operation_denied');
    return { url, body, intentHash: sha(JSON.stringify([frame.command, frame.method, url.href, sha(body)])) };
  }
  async begin(frame) {
    this.check();
    const request = this.request(frame);
    // Creating/writing a resource grants no authority to delete within it.
    // Enforce at the actual HTTP boundary; raw API calls and a model's --yes
    // cannot turn a namespace proof into destructive-operation permission.
    if (destructiveLarkRequest(frame.method, request.url.pathname)) fail('destructive_operation_denied');
    const previous = this.read();
    if (this.seenCalls.has(frame.callId) || previous?.pending?.callId === frame.callId
      || previous?.receipts.some(receipt => receipt.callId === frame.callId)) fail('already_attempted');
    this.seenCalls.add(frame.callId);
    if (!writeMethods.has(frame.method)) {
      this.readCalls.add(frame.callId);
      return { allowed: true, capture: false };
    }
    // Subsequent writes need a fresh host-current actor check, rather than
    // treating a previously approved root as a perpetual identity lease.
    if (previous?.state === 'active' && previous.resourceId) {
      if (typeof this.live !== 'function') fail('live_authority_required');
      await this.live(); this.check();
    }
    const rootRule = this.rules.find(rule => (frame.command === rule.command || frame.command === 'api') && frame.method === rule.method
      && request.url.pathname === rule.collection && !request.url.search);
    if ((!previous && !rootRule) || previous?.continuation) {
      this.registered ??= registeredResourceAuthority({store: this.store, identity: this.identity, revision: this.revision,
        caller: this.caller, brand: this.origin.includes('larksuite') ? 'lark' : 'feishu', resourceIdentity: this.resourceIdentity});
      this.registered.check(this.name, {method: frame.method, ...request});
      if (previous?.continuation && JSON.stringify(previous.continuation) !== JSON.stringify(this.registered.continuation)) fail('operation_state_invalid');
      if (typeof this.live !== 'function') fail('live_authority_required');
      await this.live(); this.check();
    }
    const intent = { command: frame.command, method: frame.method, url: request.url.href, bodySha256: sha(request.body) };
    const reserved = this.locked(() => {
      this.check();
      let record = this.read();
      if (!record) {
        if ((!rootRule && !this.registered) || typeof this.approve !== 'function') fail('new_resource_authorization_required');
        const base = this.registered?.checkpoint.record;
        record = { schemaVersion: 1, operationId: `resource-op-${randomUUID()}`, binding: this.store.binding(this.identity).bindingKey,
          generationId: this.revision.generationId, version: this.revision.version, turnId: this.caller.turnId,
          origin: this.origin, resourceIdentity: this.resourceIdentity, ownerOpenId: this.caller.openId, state: 'awaiting_approval', rule: rootRule?.kind ?? base.rule, ruleRevision: rootRule?.revision ?? base.ruleRevision,
          ...(base ? {resourceId: base.resourceId, continuation: this.registered.continuation} : {}),
          rootIntent: request.intentHash, receipts: [], pending: { callId: frame.callId, channelId: this.channelId, intentHash: request.intentHash, root: !base, requiresApproval: true } };
        if (base) record.pending.transfer = this.assertDestination(record, frame, request);
        record.pending.intent = intent;
        record.pending.approval = resourceApprovalRequest({frame, request, record, revision: this.revision, caller: this.caller, resourceIdentity: this.resourceIdentity});
        record.pending.reservation = this.reserve(record);
        try { this.save(record); }
        catch (error) { this.budget.release(record.pending.reservation, { operationId: record.operationId, ...record.pending }); throw error; }
        return { record, needsApproval: true };
      }
      if (record.state !== 'active' || record.pending) fail('outcome_unknown');
      this.checkHistory(record, frame, request);
      const transfer = this.assertDestination(record, frame, request);
      if (record.receipts.some(receipt => (receipt.intent?.method === frame.method && receipt.intent?.url === request.url.href
        && receipt.intent?.bodySha256 === sha(request.body)) || receipt.callId === frame.callId)) fail('already_attempted');
      record.pending = { callId: frame.callId, channelId: this.channelId, intentHash: request.intentHash, root: false, transfer };
      record.pending.intent = intent;
      record.pending.reservation = this.reserve(record);
      try { this.save(record); }
      catch (error) { this.budget.release(record.pending.reservation, { operationId: record.operationId, ...record.pending }); throw error; }
      return { record, needsApproval: false };
    });
    try {
      if (reserved.needsApproval) {
        const approved = await this.approve(reserved.record.pending.approval ?? { operationId: reserved.record.operationId, caller: { ...this.caller },
          revision: { ...this.revision }, resourceIdentity: this.resourceIdentity, command: frame.command, method: frame.method, url: request.url.href,
          body: request.body.toString('utf8'), intentHash: request.intentHash });
        this.locked(() => {
          this.check(); const record = this.read();
          if (record?.operationId !== reserved.record.operationId || record.state !== 'awaiting_approval') fail('outcome_unknown');
          if (approved !== true) {
            const pending = record.pending; this.save({ ...record, state: 'denied', pending: null, cleanup: pending });
            this.budget.release(pending.reservation, { operationId: record.operationId, ...pending }); fail('operation_denied');
          }
          record.state = 'active';
          this.save(record);
        });
      }
      this.checkHistory(reserved.record, frame, request);
      // The durable pending step precedes the permission to send an HTTP write.
      this.check(); this.possibleEffects = true;
      return { allowed: true, capture: true };
    } catch (error) {
      this.locked(() => {
        const record = this.read(), pending = record?.pending;
        if (pending?.callId !== frame.callId || pending.channelId !== this.channelId
          || !['awaiting_approval', 'active'].includes(record.state)) return;
        this.save({ ...record, state: pending.requiresApproval || pending.root ? 'denied' : 'active', pending: null, cleanup: pending });
        this.budget.release(pending.reservation, { operationId: record.operationId, ...pending });
      });
      throw error;
    }
  }
  checkHistory(record, frame, request) {
    if (this.registered) this.registered.check(this.name, {method: frame.method, ...request});
    else if (record.resourceId) assertResourceHistory({store: this.store, root: this.root, origin: record.origin,
      resourceId: record.resourceId, currentName: this.name, request: {method: frame.method, ...request}});
  }
  assertDestination(record, frame, request) {
      const rule = this.rules.find(rule => rule.kind === record.rule);
      const transfer = this.resourceIdentity === 'bot' && frame.method === 'POST'
        && request.url.pathname === `/open-apis/drive/v1/permissions/${record.resourceId}/members/transfer_owner`;
      if (transfer) {
        let body; try { body = JSON.parse(request.body.toString('utf8')); } catch { fail('resource_outside_operation'); }
        const query = request.url.searchParams;
        const required = { type: 'bitable', old_owner_perm: 'edit' };
        // Official CLI 1.0.69 omits false boolean flags. The provider's
        // documented defaults are false; omission has the same safe meaning.
        // Keep explicit edit mandatory (the provider defaults to full_access).
        const defaultFalse = ['remove_old_owner', 'stay_put'];
        if (!body || Object.keys(body).length !== 2 || body.member_type !== 'openid' || body.member_id !== record.ownerOpenId
          || Object.entries(required).some(([key, value]) => query.getAll(key).length !== 1 || query.get(key) !== value)
          || defaultFalse.some(key => query.getAll(key).length > 1 || query.has(key) && query.get(key) !== 'false')
          || [...query.keys()].some(key => ![...Object.keys(required), ...defaultFalse, 'need_notification'].includes(key))
          || query.getAll('need_notification').length > 1) fail('resource_outside_operation');
      } else {
        if (!rule || !token(record.resourceId) || !request.url.pathname.startsWith(`${rule.collection}/${record.resourceId}/`)) fail('resource_outside_operation');
        const segments = request.url.pathname.slice(`${rule.collection}/${record.resourceId}/`.length).split('/');
        if (segments.some(segment => !token(segment)) || !rule.within(frame.method, segments)) fail('resource_outside_operation');
        if (record.continuation && (segments.length < 2 || !record.continuation.tableIds.includes(segments[1]))) fail('resource_outside_operation');
      }
      // Parent identity must not be overridden through a query argument.
      for (const key of ['base_token', 'app_token']) {
        const values = request.url.searchParams.getAll(key);
        if (values.length > 1 || values.some(value => value !== record.resourceId)) fail('resource_outside_operation');
      }
      return transfer;
  }
  acknowledge(frame) {
    if (!frame || !/^[a-f0-9]{48}$/.test(frame.callId || '')) fail('invalid_request');
    // Keep the request category for this channel's whole lifetime. A repeated
    // read ACK must never fall through into another channel's write ACK.
    if (this.readCalls.has(frame.callId)) return { allowed: true, capture: false };
    return this.acknowledgeForChannel(frame, this.channelId);
  }
  acknowledgeForChannel(frame, channelId) {
    return this.locked(() => {
      const record = this.read();
      const bytes = Buffer.from(frame.body || '', 'base64');
      if (record && !record.pending) {
        const prior = record.receipts.find(receipt => receipt.callId === frame.callId && receipt.channelId === channelId);
        if (prior && (frame.failed === undefined || frame.failed === false) && Number.isInteger(frame.status)
          && frame.status >= 200 && frame.status < 300
          && prior.sha256 === sha(bytes) && bytes.toString('base64') === frame.body) {
          this.budget.release(prior.reservation, { operationId: record.operationId, ...prior });
          return { allowed: true, capture: false };
        }
      }
      if (!record?.pending || record.pending.callId !== frame.callId || record.pending.channelId !== channelId) fail('operation_ack_mismatch');
      // An uncertain/denied/unapproved step cannot be settled by a later new
      // ACK. Only an active step or its already-signed identical proof may
      // complete; unknown reservations and pending evidence stay untouched.
      if (record.state !== 'active') fail('outcome_unknown');
      let ack;
      try { ack = JSON.parse(bytes.toString('utf8')); } catch {}
      if (frame.failed !== undefined && frame.failed !== false || !Number.isInteger(frame.status)
        || frame.status < 200 || frame.status >= 300 || bytes.length > 8 * 1024 * 1024
        || bytes.toString('base64') !== frame.body || ack?.code !== 0) {
        // Diagnostics never settle a pending write or grant retry authority.
        // Rejected bodies/messages stay inside the transport, not this record.
        const category = frame.failed !== undefined && frame.failed !== false ? 'transport'
          : !Number.isInteger(frame.status) || frame.status < 200 || frame.status >= 300 ? 'http_status'
          : bytes.length > 8 * 1024 * 1024 ? 'body_limit'
          : bytes.toString('base64') !== frame.body ? 'body_encoding'
          : !ack || typeof ack !== 'object' ? 'response_json'
          : !Number.isSafeInteger(ack.code) ? 'provider_code_missing' : 'provider_error';
        this.save({ ...record, state: 'unknown', lastAckFailure: {
          category, observedAt: Date.now(),
          ...(Number.isInteger(frame.status) && frame.status >= 100 && frame.status <= 599 ? { httpStatus: frame.status } : {}),
          ...(Number.isSafeInteger(ack?.code) && ack.code >= 0 && ack.code <= 2147483647 ? { providerCode: ack.code } : {}),
        } }); fail('outcome_unknown');
      }
      if (record.pending.root) {
        const rule = this.rules.find(rule => rule.kind === record.rule);
        const ids = rule.responseIds.map(key => ack.data?.[key]).filter(value => value !== undefined);
        if (!ids.length || ids.some(id => !token(id) || id !== ids[0])) {
          this.save({ ...record, state: 'unknown', lastAckFailure: {
            category: 'resource_identity', observedAt: Date.now(), httpStatus: frame.status, providerCode: 0,
          } }); fail('resource_ack_required');
        }
        record.resourceId = ids[0];
      }
      // A proof file may have committed before the record update. Identical
      // evidence is recoverable; different bytes must never overwrite it.
      const proofName = this.store.digest('resource-ack-v1', [record.operationId, frame.callId, channelId]) + '.ack';
      const proofPath = join(this.root, proofName);
      const proof = { schemaVersion: 1, operationId: record.operationId, binding: record.binding, origin: record.origin,
        generationId: record.generationId, version: record.version, turnId: record.turnId,
        callId: frame.callId, channelId, intentHash: record.pending.intentHash, intent: record.pending.intent, status: frame.status, body: frame.body };
      const signedProof = JSON.stringify({ ...proof, mac: this.store.digest('resource-provider-proof-v1', [JSON.stringify(proof)]) });
      if (existsSync(proofPath)) {
        if (readPrivateFile(this.root, proofName, 12 * 1024 * 1024).toString('utf8') !== signedProof) fail('outcome_unknown');
      } else this.store.atomicWrite(proofPath, signedProof, true);
      const pending = record.pending;
      record.receipts.push({ callId: frame.callId, channelId, intentHash: pending.intentHash, intent: pending.intent,
        reservation: pending.reservation, sha256: sha(bytes), proofName });
      record.pending = null;
      if (pending.transfer) record.state = 'transferred';
      this.save(record);
      this.budget.release(pending.reservation, { operationId: record.operationId, ...pending });
      return { allowed: true, capture: false };
    });
  }
  recoverTerminalReservations(record) {
    if (record?.cleanup) this.budget.release(record.cleanup.reservation, { operationId: record.operationId, ...record.cleanup });
    for (const receipt of record?.receipts ?? []) {
      if (!existsSync(join(this.root, receipt.reservation))) continue;
      const evidence = JSON.parse(readPrivateFile(this.root, receipt.proofName, 12 * 1024 * 1024).toString('utf8'));
      const { mac, ...core } = evidence;
      if (mac !== this.store.digest('resource-provider-proof-v1', [JSON.stringify(core)])
        || core.operationId !== record.operationId || core.binding !== record.binding || core.origin !== record.origin
        || core.generationId !== record.generationId || core.version !== record.version || core.turnId !== record.turnId
        || core.callId !== receipt.callId || core.channelId !== receipt.channelId || core.intentHash !== receipt.intentHash
        || sha(Buffer.from(core.body, 'base64')) !== receipt.sha256) fail('resource_ack_required');
      this.budget.release(receipt.reservation, { operationId: record.operationId, ...receipt });
    }
  }
  reserve(record) {
    // Reclaim only signed terminal evidence, including another turn's
    // cleanup interrupted after commit. Pending/unknown writes never qualify.
    for (const name of readdirSync(this.root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const value = JSON.parse(readPrivateFile(this.root, name, 1024 * 1024).toString('utf8'));
      const { mac, ...core } = value;
      if (mac !== this.store.digest('resource-operation-record-v1', [JSON.stringify(core)])) fail('operation_state_invalid');
      this.recoverTerminalReservations(value);
    }
    return this.budget.reserve({ operationId: record.operationId, ...record.pending,
      ...(record.resourceId ? {namespace: this.store.digest('resource-destination-v1', [record.origin, this.identity.appId, record.resourceId])} : {}) });
  }
  recoverStoredAcknowledgement() {
    this.check();
    const record = this.read();
    this.recoverTerminalReservations(record);
    if (record?.state !== 'active' || !record.pending) return false;
    const pending = record.pending;
    const name = this.store.digest('resource-ack-v1', [record.operationId, pending.callId, pending.channelId]) + '.ack';
    let proof;
    try { proof = JSON.parse(readPrivateFile(this.root, name, 12 * 1024 * 1024).toString('utf8')); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    const { mac, ...core } = proof;
    if (mac !== this.store.digest('resource-provider-proof-v1', [JSON.stringify(core)])
      || core.operationId !== record.operationId || core.binding !== record.binding || core.origin !== record.origin
      || core.generationId !== record.generationId || core.version !== record.version || core.turnId !== record.turnId
      || core.callId !== pending.callId || core.channelId !== pending.channelId || core.intentHash !== pending.intentHash
      || JSON.stringify(core.intent) !== JSON.stringify(pending.intent)) fail('resource_ack_required');
    // Local proof repair does not dispatch a request or accept a new channel's
    // claim about an old response. Only the signed, already stored evidence.
    this.acknowledgeForChannel({ callId: core.callId, status: core.status, body: core.body }, core.channelId);
    return true;
  }
}
