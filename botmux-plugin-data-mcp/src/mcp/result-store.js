import { safeQuantitativeAudit } from '../result-agent/quantitative-audit.js';
import { safeAnalysisHelperUsage } from '../result-agent/analysis-helper-usage.js';
import {safeStorageOutcome} from './storage-outcome.js';
import { nativeTimingAudit } from '../result-agent/native-timing.js';
import {encodeProtectedJson,encodeProtectedJsonAsync,decodeProtectedJson} from '../result-agent/protected-payload.js';
import { safeCompletenessFailure } from '../result-agent/result-requirements.js';
import { safePlanningAudit, safeCompressionOutcome } from './planning-audit.js';
import {
  chmodSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  closeSync,
  appendFileSync,
  fsyncSync,
  constants,
} from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

const SCHEMA_VERSION = 1;
function matchesRevision(record, expected) {
  return expected && typeof expected === 'object'
    ? record.version === expected.version && record.generationId === expected.generationId
    : record.version === expected;
}
const DEFAULT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ABSOLUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RESULT_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 320 * 1024 * 1024;
const DEFAULT_MAX_OWNER_BYTES = 64 * 1024 * 1024;

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('result_store_unsafe_directory');
  chmodSync(path, 0o700);
}

function safeUnlink(path) {
  try { unlinkSync(path); } catch { /* already removed */ }
}

export class ResultStore {
  constructor({ pluginHome, secret, config = {} }) {
    if (typeof pluginHome !== 'string' || !pluginHome.trim()) throw new Error('result_store_home_required');
    if (typeof secret !== 'string' || secret.length < 32) throw new Error('result_store_hmac_key_required');
    this.secret = secret;
    this.root = resolve(pluginHome, 'active-results-v1');
    this.records = join(this.root, 'records');
    this.turns = join(this.root, 'turns');
    this.effects = join(this.root, 'external-effects');
    this.auditPath = join(this.root, 'audit.jsonl');
    this.idleTtlMs = positiveInteger(config.idleTtlMs, DEFAULT_IDLE_TTL_MS);
    this.absoluteTtlMs = positiveInteger(config.absoluteTtlMs, DEFAULT_ABSOLUTE_TTL_MS);
    this.maxResultBytes = positiveInteger(config.maxResultBytes, DEFAULT_MAX_RESULT_BYTES);
    this.maxTotalBytes = positiveInteger(config.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
    this.resourceAuditMaxBytes = positiveInteger(config.resourceAuditMaxBytes, DEFAULT_MAX_TOTAL_BYTES);
    this.maxOwnerBytes = positiveInteger(config.maxOwnerBytes, DEFAULT_MAX_OWNER_BYTES);
    privateDirectory(this.root);
    privateDirectory(this.records);
    privateDirectory(this.turns);
    privateDirectory(this.effects);
    this.cleanup();
  }

  digest(label, values) {
    const hmac = createHmac('sha256', this.secret);
    hmac.update(label);
    for (const value of values) {
      hmac.update('\0');
      hmac.update(String(value));
    }
    return hmac.digest('hex');
  }

  binding(identity) {
    const unionId = identity?.unionId;
    const appId = identity?.appId;
    const sessionId = identity?.sessionId;
    if (![unionId, appId, sessionId].every(value => typeof value === 'string' && value.trim())) {
      throw new Error('result_store_identity_required');
    }
    return {
      bindingKey: this.digest('binding-v1', [unionId, appId, sessionId]),
      ownerKey: this.digest('owner-v1', [unionId, appId]),
    };
  }

  recordPath(bindingKey) {
    return join(this.records, `${bindingKey}.json`);
  }

  async preparePayload(payload) {
    const raw = JSON.stringify(payload);
    if (!raw || Buffer.byteLength(raw) < 32768) return { payload };
    let packed;
    try { packed = await encodeProtectedJsonAsync(payload, raw); }
    catch { throw new Error('result_store_decoded_result_too_large'); }
    return Buffer.byteLength(JSON.stringify(packed)) < Buffer.byteLength(raw)
      ? { payload: packed, payloadEncoding: 'gzip-json-v1' } : { payload };
  }

  serializeRecord(record, prepared) {
    const plain={...record};delete plain.payloadEncoding;
    if (prepared) return `${JSON.stringify({ ...plain, ...prepared })}\n`;
    const raw=JSON.stringify(plain.payload);
    if(raw && Buffer.byteLength(raw)>=32768){
      let packed;
      try{packed=encodeProtectedJson(plain.payload,raw);}catch{throw new Error('result_store_decoded_result_too_large');}
      if(Buffer.byteLength(JSON.stringify(packed))<Buffer.byteLength(raw)){
        plain.payload=packed;plain.payloadEncoding='gzip-json-v1';
      }
    }
    return `${JSON.stringify(plain)}\n`;
  }

  readRecord(path, metadataOnly=false) {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('result_store_unsafe_record');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (record?.schemaVersion !== SCHEMA_VERSION) throw new Error('result_store_schema_mismatch');
      if (metadataOnly === 'encoded') return record;
      if(metadataOnly){delete record.payload;return record;}
      if(record.payloadEncoding!==undefined){
        if(record.payloadEncoding!=='gzip-json-v1')throw new Error('result_store_payload_invalid');
        try{record.payload=decodeProtectedJson(record.payload);}catch{throw new Error('result_store_payload_invalid');}
        delete record.payloadEncoding;
      }
      return record;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  read(identity, now = Date.now(), metadataOnly=false) {
    const { bindingKey } = this.binding(identity);
    const path = this.recordPath(bindingKey);
    const record = this.readRecord(path,metadataOnly);
    if (!record) return { status: 'no_active_result' };
    if (record.absoluteExpiresAt <= now || record.idleExpiresAt <= now) {
      safeUnlink(path);
      return { status: 'expired' };
    }
    return { status: 'active', record };
  }

  put(identity, payload, now = Date.now()) {
    const { bindingKey, ownerKey } = this.binding(identity);
    const path = this.recordPath(bindingKey);
    this.cleanup(now);
    const previous = this.readRecord(path,true);
    const createdAt = now;
    const record = {
      schemaVersion: SCHEMA_VERSION,
      bindingKey,
      ownerKey,
      generationId: randomUUID(),
      version: (previous?.version ?? 0) + 1,
      createdAt,
      updatedAt: now,
      idleExpiresAt: now + this.idleTtlMs,
      absoluteExpiresAt: Math.min(createdAt + this.absoluteTtlMs, now + this.absoluteTtlMs),
      payload,
    };
    const serialized = this.serializeRecord(record);
    const bytes = Buffer.byteLength(serialized);
    if (bytes > this.maxResultBytes){const error=new Error('result_store_result_too_large');error.storageAudit={storagePayloadBytes:bytes,storageLimitBytes:this.maxResultBytes};throw error;}
    this.enforceQuota(ownerKey, bytes, previous ? statSync(path).size : 0);
    this.atomicWrite(path, serialized);
    return record;
  }

  replaceIfVersion(identity, expectedVersion, payload, now = Date.now(), prepared) {
    const current = this.read(identity, now, true);
    if (current.status !== 'active' || !matchesRevision(current.record, expectedVersion)) {
      throw new Error('result_store_version_changed');
    }
    const record = {
      ...current.record,
      version: current.record.version + 1,
      updatedAt: now,
      idleExpiresAt: Math.min(current.record.absoluteExpiresAt, now + this.idleTtlMs),
      payload,
    };
    const serialized = this.serializeRecord(record, prepared);
    const bytes = Buffer.byteLength(serialized);
    if (bytes > this.maxResultBytes){const error=new Error('result_store_result_too_large');error.storageAudit={storagePayloadBytes:bytes,storageLimitBytes:this.maxResultBytes};throw error;}
    const path = this.recordPath(current.record.bindingKey);
    this.enforceQuota(current.record.ownerKey, bytes, statSync(path).size);
    this.atomicWrite(path, serialized);
    return record;
  }

  clear(identity) {
    const { bindingKey } = this.binding(identity);
    safeUnlink(this.recordPath(bindingKey));
  }

  clearIfVersion(identity, expectedVersion, now = Date.now()) {
    const current = this.read(identity, now, true);
    if (current.status !== 'active' || !matchesRevision(current.record, expectedVersion)) return false;
    safeUnlink(this.recordPath(current.record.bindingKey));
    return true;
  }

  assertVersion(identity, expectedVersion, now = Date.now(), metadataOnly = false) {
    const current = this.read(identity, now, metadataOnly);
    if (current.status !== 'active' || !matchesRevision(current.record, expectedVersion)) {
      throw new Error('result_store_version_changed');
    }
    return current.record;
  }

  // Delivery authority needs the bound generation/version and lifetime, not
  // another decompression of the already-processed protected result payload.
  assertMetadataVersion(identity, expectedVersion, now = Date.now()) {
    return this.assertVersion(identity, expectedVersion, now, true);
  }

  effectPath(identity, record) {
    return join(this.effects, this.digest('external-effects-v1', [this.binding(identity).bindingKey]) + '.json');
  }

  readEffectState(path) {
    let fd;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || stat.mode & 0o077
        || process.getuid && stat.uid !== process.getuid()) throw new Error('result_store_effect_state_invalid');
      const state = JSON.parse(readFileSync(fd, 'utf8'));
      if (state.version !== 1 || typeof state.pending !== 'boolean' || typeof state.leaseId !== 'string'
        || !state.leaseId || state.leaseId.length > 200) throw new Error('result_store_effect_state_invalid');
      return state;
    } finally { closeSync(fd); }
  }

  effectState(identity, revision) {
    const current = this.assertMetadataVersion(identity, revision);
    const path = this.effectPath(identity, current);
    if (existsSync(path + '.lock')) return { pending: true };
    return this.readEffectState(path);
  }

  legacyExternalEffectsUnknown(identity, revision, { strict = true } = {}) {
    const current = this.assertMetadataVersion(identity, revision);
    const key = this.binding(identity).bindingKey;
    try {
      if (statSync(this.auditPath).size > 1024 * 1024) return true;
      let observed = false;
      for (const line of readFileSync(this.auditPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.binding === key.slice(0, 16) && (event.status === 'result_agent_external_tool_outcome_unknown'
          || event.error_code === 'result_agent_external_tool_outcome_unknown')) return true;
        if (event.receipt_binding !== key) continue;
        observed = true;
        if (event.analysis_outcome?.error_code === 'result_agent_external_tool_outcome_unknown') return true;
      }
      return !observed && strict;
    } catch (error) { return error.code === 'ENOENT' ? strict : true; }
  }

  withEffectLock(identity, revision, action) {
    const current = this.assertMetadataVersion(identity, revision);
    const path = this.effectPath(identity, current), lock = path + '.lock';
    let fd;
    try { fd = openSync(lock, 'wx', 0o600); }
    catch { throw new Error('result_agent_external_tool_outcome_unknown'); }
    try {
      // State lives beside the result, never overwrites the result record.
      // Recheck after every durable commit and again in the execution guard.
      this.assertMetadataVersion(identity, revision);
      const value = action(path, current);
      this.assertMetadataVersion(identity, revision);
      return value;
    } finally { closeSync(fd); safeUnlink(lock); }
  }

  claimExternalEffects(identity, revision, leaseId) {
    return this.withEffectLock(identity, revision, (path, record) => {
      const previous = this.readEffectState(path);
      if (previous?.pending === true && previous.leaseId !== leaseId) throw new Error('result_agent_external_tool_outcome_unknown');
      if (previous?.pending === true) return;
      this.atomicWrite(path, `${JSON.stringify({ version: 1, pending: true, leaseId, generationId: record.generationId, expiresAt: record.absoluteExpiresAt })}\n`, true);
    });
  }

  settleExternalEffects(identity, revision, leaseId) {
    return this.withEffectLock(identity, revision, (path, record) => {
      const previous = this.readEffectState(path);
      if (previous?.pending === true && previous.leaseId !== leaseId) return true;
      this.atomicWrite(path, `${JSON.stringify({ version: 1, pending: false, leaseId, generationId: record.generationId, expiresAt: record.absoluteExpiresAt })}\n`, true);
      return false;
    });
  }

  touch(identity, expectedVersion, now = Date.now()) {
    const current = this.read(identity, now, 'encoded');
    if (current.status !== 'active' || !matchesRevision(current.record, expectedVersion)) {
      throw new Error('result_store_version_changed');
    }
    const updated = {
      ...current.record,
      updatedAt: now,
      idleExpiresAt: Math.min(current.record.absoluteExpiresAt, now + this.idleTtlMs),
    };
    // Preserve the existing encoded payload byte-for-byte; a lease refresh is
    // not another decode/recompression of the user's protected result.
    this.atomicWrite(this.recordPath(updated.bindingKey), `${JSON.stringify(updated)}\n`);
    const { payload, payloadEncoding, ...metadata } = updated;
    return metadata;
  }

  reserveTurn(identity, turnId, now = Date.now(), scopes = ['all']) {
    if (typeof turnId !== 'string' || !turnId.trim()) throw new Error('result_store_turn_required');
    const { bindingKey } = this.binding(identity);
    const acquired = [];
    try {
      for (const scope of [...new Set(scopes)].sort()) {
        const turnKey = this.digest('turn-v2', [bindingKey, turnId, scope]);
        const path = join(this.turns, `${turnKey}.lock`);
        const fd = openSync(path, 'wx', 0o600);
        acquired.push(path);
        try { writeFileSync(fd, `${now}\n`); } finally { closeSync(fd); }
      }
      return true;
    } catch (error) {
      for (const path of acquired) safeUnlink(path);
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  }

  audit(identity, turnId, question, version, status, now = Date.now(), detail = {}) {
    const { bindingKey } = this.binding(identity);
    const safeDetail = {};
    if (['result_processing_started', 'result_processing_failed', 'delivery_requested'].includes(status)
      && /^[a-f0-9-]{36}$/.test(detail.generationId ?? '')) {
      safeDetail.attempt_binding = bindingKey;
      safeDetail.attempt_generation = detail.generationId;
      if (status === 'result_processing_failed'
        && ['result_agent_external_tool_outcome_unknown', 'delivery_failed'].includes(detail.processingFailure?.error_code)) {
        safeDetail.attempt_error_code = detail.processingFailure.error_code;
      }
    }
    Object.assign(safeDetail, nativeTimingAudit(detail));
    const numeric = safeQuantitativeAudit(detail);
    if (numeric.numericStatus) safeDetail.numeric_verification = numeric;
    const planning = safePlanningAudit(detail);
    for(const [source,target]of [['resultTransferMode','result_transfer_mode'],['resultTransferRawBytes','result_transfer_raw_bytes'],['resultTransferPackedBytes','result_transfer_packed_bytes'],['storagePayloadBytes','storage_payload_bytes'],['storageLimitBytes','storage_limit_bytes']])if(planning[source]!==undefined)safeDetail[target]=planning[source];
    const failure=safeCompletenessFailure(detail.completenessFailure);if(failure)safeDetail.completeness_failure=failure;
    for(const [source,target] of [['chunkPlanningStatus','chunk_planning_status'],['chunkLimitMode','chunk_limit_mode'],['chunkMaxChunks','chunk_max_chunks'],['chunkTargetTokens','chunk_target_tokens'],['chunkSummaryTokens','chunk_summary_tokens'],['chunkConcurrency','chunk_concurrency'],['chunkPlanCandidates','chunk_plan_candidates'],['chunkPlanRecords','chunk_plan_records'],['chunkPlanRecordsDropped','chunk_plan_records_dropped'],['contextCompressionStrategy','context_compression_strategy'],['contextCompressionComparison','context_compression_comparison'],['contextCompressionBeforeBytes','context_compression_before_bytes'],['contextCompressionAfterBytes','context_compression_after_bytes'],['contextCompressionBeforeTokens','context_compression_before_tokens'],['contextCompressionAfterTokens','context_compression_after_tokens'],['contextCompressionPreflights','context_compression_preflights'],['contextStateCompactions','context_state_compactions'],['contextStateBeforeTokens','context_state_before_tokens'],['contextStateAfterTokens','context_state_after_tokens'],['dataViewCalls','data_view_calls'],['dataViewRejectedCalls','data_view_rejected_calls'],['dataViewFacts','data_view_facts'],['dataViewMaxReplyBytes','data_view_max_reply_bytes'],['dataViewRowsScanned','data_view_rows_scanned'],['dataViewRecords','data_view_records'],['dataViewRecordsDropped','data_view_records_dropped'],['dataViewBudgetUsed','data_view_budget_used'],['dataViewCallsRequested','data_view_calls_requested'],['dataViewBlockedCalls','data_view_blocked_calls'],['dataViewLastBatchSize','data_view_last_batch_size'],['dataViewCallLimit','data_view_call_limit'],['contextSelectionInputBytes','context_selection_input_bytes'],['contextSelectionInputTokens','context_selection_input_tokens'],['contextSelectionTargetTokens','context_selection_target_tokens'],['contextSelectionPreflights','context_selection_preflights'],['contextSelectionReason','context_selection_reason'],['analysisSchemaLayout','analysis_schema_layout']]) {
      if(planning[source]!==undefined) safeDetail[target]=planning[source];
    }
    if (['completed', 'degraded'].includes(detail.analysisOutcome?.status)) {
      safeDetail.analysis_outcome = { status: detail.analysisOutcome.status };
      const storage=safeStorageOutcome(detail.analysisOutcome.storage);if(storage)safeDetail.analysis_outcome.storage=storage;
      const failure=safeCompletenessFailure(detail.analysisOutcome.completeness_failure);if(failure)safeDetail.analysis_outcome.completeness_failure=failure;
      const compression=safeCompressionOutcome(detail.analysisOutcome.compression);if(compression)safeDetail.analysis_outcome.compression=compression;
      if(['single','chunked','on_demand','direct'].includes(detail.analysisOutcome.strategy)) safeDetail.analysis_outcome.strategy=detail.analysisOutcome.strategy;
      if(Number.isSafeInteger(detail.analysisOutcome.chunk_count)&&detail.analysisOutcome.chunk_count>0&&detail.analysisOutcome.chunk_count<=Number.MAX_SAFE_INTEGER) safeDetail.analysis_outcome.chunk_count=detail.analysisOutcome.chunk_count;
      if(Number.isSafeInteger(detail.analysisOutcome.chunk_succeeded)&&detail.analysisOutcome.chunk_succeeded>=0&&detail.analysisOutcome.chunk_succeeded<=Number.MAX_SAFE_INTEGER) safeDetail.analysis_outcome.chunk_succeeded=detail.analysisOutcome.chunk_succeeded;
      if(['passed','failed','not_requested','unknown'].includes(detail.analysisOutcome.completeness)) safeDetail.analysis_outcome.completeness=detail.analysisOutcome.completeness;
      if(['passed','blocked','unavailable','interrupted','not_run','not_configured'].includes(detail.analysisOutcome.budget)) safeDetail.analysis_outcome.budget=detail.analysisOutcome.budget;
      if (/^result_agent_[a-z0-9_]{1,80}$/.test(detail.analysisOutcome.errorCode || '')) safeDetail.analysis_outcome.error_code = detail.analysisOutcome.errorCode;
      if (['context_length', 'tool_schema', 'invalid_parameter', 'authentication', 'result_incomplete', 'budget_unavailable', 'budget_interrupted', 'input_transfer', 'planning_limit', 'external_tool_outcome_unknown', 'unknown'].includes(detail.analysisOutcome.reason)) safeDetail.analysis_outcome.reason = detail.analysisOutcome.reason;
    }
    if (['plain', 'lossless-value-refs-v1','lossless-columns-v2','chunked-evidence-v1','result-catalog-v1'].includes(detail.inputEncoding)) safeDetail.input_encoding = detail.inputEncoding;
    if (['context_length', 'tool_schema', 'invalid_parameter', 'authentication', 'result_incomplete', 'budget_unavailable', 'budget_interrupted', 'input_transfer', 'planning_limit', 'unknown'].includes(detail.providerErrorCategory)) safeDetail.provider_error_category = detail.providerErrorCategory;

    if(['single','chunked','on_demand','direct'].includes(detail.executionStrategy)) safeDetail.execution_strategy=detail.executionStrategy;
    if (['not_requested','passed','failed'].includes(detail.completenessStatus)) safeDetail.completeness_status=detail.completenessStatus;
    if (['checked','interrupted','unavailable'].includes(detail.tokenBudgetStatus)) safeDetail.token_budget_status=detail.tokenBudgetStatus;
    if (detail.deliveryReceipt && typeof detail.deliveryReceipt === 'object') {
      const receipt = detail.deliveryReceipt;
      if (!/^data-(?:result(?:-error)?|followup)-[a-f0-9-]{36}$/.test(receipt.deliveryId ?? '')
        || !['pending', 'delivered', 'failed', 'unknown'].includes(receipt.status)) {
        throw new Error('result_store_invalid_delivery_receipt');
      }
      const ids = [receipt.messageId, ...(receipt.attachmentMessageIds || [])].filter(value => value !== undefined);
      if (ids.length > 7 || ids.some(value => typeof value !== 'string' || !/^om_[A-Za-z0-9_-]{1,200}$/.test(value))) {
        throw new Error('result_store_invalid_delivery_receipt');
      }
      safeDetail.receipt_binding = bindingKey;
      safeDetail.receipt_generation = /^[a-f0-9-]{36}$/.test(detail.generationId ?? '') ? detail.generationId : null;
      safeDetail.delivery_receipt = {
        deliveryId: receipt.deliveryId, status: receipt.status,
        ...(receipt.authority === 'host' ? { authority: 'host' } : {}),
        ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
        attachmentMessageIds: [...(receipt.attachmentMessageIds || [])],
        attachmentCount: receipt.attachmentMessageIds?.length || 0,
      };
    }
    if (detail?.stage === 'result_agent') safeDetail.stage = detail.stage;
    if (typeof detail?.action === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(detail.action)) {
      safeDetail.action = detail.action;
    }
    if (typeof detail?.errorCode === 'string'
      && /^(?:result_agent_[a-z0-9_]{1,80}|result_store_[a-z0-9_]{1,80}|result_model_network_not_private)$/.test(detail.errorCode)) {
      safeDetail.error_code = detail.errorCode;
    }
    if (typeof detail?.queryId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(detail.queryId)) {
      safeDetail.query_id = detail.queryId;
    }
    if (typeof detail?.providerTaskId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(detail.providerTaskId)) {
      safeDetail.provider_task_id = detail.providerTaskId;
    }
    if (typeof detail?.modelId === 'string' && /^[A-Za-z0-9._:/-]{1,160}$/.test(detail.modelId)) {
      safeDetail.model_id = detail.modelId;
    }
    if (typeof detail?.responseModel === 'string' && /^[A-Za-z0-9._:/-]{1,160}$/.test(detail.responseModel)) {
      safeDetail.response_model = detail.responseModel;
    }
    if (typeof detail?.endpointHost === 'string' && detail.endpointHost.trim()) {
      safeDetail.endpoint_host_hash = this.digest('model-endpoint-host-v1', [detail.endpointHost]).slice(0, 16);
    }
    if (typeof detail?.requestId === 'string' && detail.requestId.trim()) {
      safeDetail.request_id_hash = this.digest('model-request-id-v1', [detail.requestId]).slice(0, 16);
    }
    if (typeof detail?.promptTemplateVersion === 'string'
      && /^[A-Za-z0-9._-]{1,80}$/.test(detail.promptTemplateVersion)) {
      safeDetail.prompt_template_version = detail.promptTemplateVersion;
    }
    for (const [source, target] of [
      ['sourceInputHash','source_input_hash'],['chunkCoverageHash','chunk_coverage_hash'],
      ['promptTemplateHash', 'prompt_template_hash'],
      ['inputHash', 'input_hash'],
      ['outputHash', 'output_hash'],
    ]) {
      if (typeof detail?.[source] === 'string' && /^[a-f0-9]{64}$/.test(detail[source])) {
        safeDetail[target] = detail[source];
      }
    }
    if (typeof detail?.analysisRedactionUsed === 'boolean') {
      safeDetail.analysis_redaction_used = detail.analysisRedactionUsed;
    }
    if (Number.isSafeInteger(detail?.inputRowCount) && detail.inputRowCount >= 0) {
      safeDetail.input_row_count = detail.inputRowCount;
    }
    if (Number.isSafeInteger(detail?.latencyMs) && detail.latencyMs >= 0) {
      safeDetail.latency_ms = detail.latencyMs;
    }
    if (Number.isSafeInteger(detail?.httpStatus) && detail.httpStatus >= 100 && detail.httpStatus <= 599) {
      safeDetail.http_status = detail.httpStatus;
    }
    for (const [source, target] of [
      ['originalInputBytes','original_input_bytes'],['originalInputTokens','original_input_tokens'],
      ['chunkCount','chunk_count'],['chunkSucceeded','chunk_succeeded'],['chunkRetries','chunk_retries'],
      ['chunkSourceUnits','chunk_source_units'],['chunkCoveredUnits','chunk_covered_units'],['chunkPlanPreflights','chunk_plan_preflights'],
      ['chunkWallTimeMs','chunk_wall_time_ms'],['chunkEvidenceRounds','chunk_evidence_rounds'],
      ['tokenBudgetMargin','token_budget_margin'], ['modelBudgetPreflights','model_budget_preflights'],
      ['expectedSummaryRows','expected_summary_rows'], ['actualSummaryRows','actual_summary_rows'],
      ['inputBytes', 'input_bytes'], ['contextLimitTokens', 'context_limit_tokens'], ['inputTokens', 'input_tokens'],
      ['modelBudgetReductions', 'model_budget_reductions'],
      ['modelAttemptCount', 'model_attempt_count'],
      ['modelRetriesUsed', 'model_retries_used'],
      ['modelRepairCount', 'model_repair_count'],
      ['modelBudgetExpansions', 'model_budget_expansions'],
      ['modelPlanningRounds', 'model_planning_rounds'],
      ['modelMaxTokens', 'model_max_tokens'], ['modelTokenCap', 'model_token_cap'],
      ['promptTokens', 'prompt_tokens'], ['completionTokens', 'completion_tokens'],
      ['cachedPromptTokens', 'cached_prompt_tokens'],
      ['reasoningTokens', 'reasoning_tokens'],
    ]) {
      if (Number.isSafeInteger(detail?.[source]) && detail[source] >= 0) {
        safeDetail[target] = detail[source];
      }
    }
    if (detail?.analysisHelperUsage !== undefined) safeDetail.analysis_helper_usage = safeAnalysisHelperUsage(detail.analysisHelperUsage);
    if (typeof detail?.modelEnableThinking === 'boolean') safeDetail.model_enable_thinking = detail.modelEnableThinking;
    if (Number.isFinite(detail?.modelTemperature) && detail.modelTemperature >= 0 && detail.modelTemperature <= 2) {
      safeDetail.model_temperature = detail.modelTemperature;
    }
    if (typeof detail?.finishReason === 'string' && /^[a-z_]{1,32}$/.test(detail.finishReason)) safeDetail.finish_reason = detail.finishReason;
    const event = {
      at: new Date(now).toISOString(),
      binding: bindingKey.slice(0, 16),
      turn: this.digest('audit-turn-v1', [turnId]).slice(0, 16),
      question: this.digest('audit-question-v1', [question]).slice(0, 16),
      version,
      status,
      ...safeDetail,
    };
    appendFileSync(this.auditPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(this.auditPath, 0o600);
  }

  deliveryStatus(identity, now = Date.now()) {
    const active = this.read(identity, now,true);
    if (active.status !== 'active') return { status: active.status };
    if (!/^[a-f0-9-]{36}$/.test(active.record.generationId ?? '')) return { status: 'delivery_status_unknown' };
    const { bindingKey } = this.binding(identity);
    let descriptor;
    try {
      descriptor = openSync(this.auditPath, 'r');
      const size = fstatSync(descriptor).size;
      const start = Math.max(0, size - 1024 * 1024);
      const buffer = Buffer.alloc(size - start);
      const bytes = readSync(descriptor, buffer, 0, buffer.length, start);
      const lines = buffer.subarray(0, bytes).toString('utf8').split('\n');
      if (start) lines.shift();
      const records = lines.filter(line => line.trim()).map(line => JSON.parse(line));
      const attemptMatches = record => record.attempt_binding === bindingKey
        && record.version === active.record.version && record.attempt_generation === active.record.generationId;
      const receiptMatches = record => record.receipt_binding === bindingKey
        && record.version === active.record.version && record.receipt_generation === active.record.generationId;
      const starts = new Map(), requested = new Map(), firstReceipts = new Map();
      records.forEach((record, index) => {
        if (attemptMatches(record) && record.status === 'result_processing_started' && !starts.has(record.turn)) starts.set(record.turn, index);
        if (attemptMatches(record) && record.status === 'delivery_requested' && !requested.has(record.turn)) requested.set(record.turn, index);
        if (receiptMatches(record) && record.delivery_receipt && !firstReceipts.has(record.turn)) firstReceipts.set(record.turn, index);
      });
      const order = (record, index) => starts.get(record.turn) ?? requested.get(record.turn) ?? firstReceipts.get(record.turn) ?? index;
      const failures = records.map((record, index) => ({ record, index }))
        .filter(({ record }) => attemptMatches(record) && record.status === 'result_processing_failed'
          && ['result_agent_external_tool_outcome_unknown', 'delivery_failed'].includes(record.attempt_error_code)
          && typeof record.at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(record.at))
        .sort((a, b) => order(b.record, b.index) - order(a.record, a.index) || b.index - a.index);
      const failure = failures[0];
      const withAttempt = (value, receipt) => {
        // A late update of an old delivery is not a newer processing attempt.
        // Without a retained start marker, conservatively keep the warning.
        if (!failure || receipt && starts.has(receipt.turn)
          && starts.get(receipt.turn) > order(failure.record, failure.index)) return value;
        return { ...value, latestAttempt: { status: 'failed', stage: 'result_processing', delivery_attempted: false,
          error_code: failure.record.attempt_error_code, observedAt: failure.record.at } };
      };
      const receipts = records.map((record, index) => ({ record, index }))
        .filter(({ record }) => receiptMatches(record) && record.delivery_receipt)
        .sort((a, b) => order(b.record, b.index) - order(a.record, a.index) || b.index - a.index);
      for (const { record } of receipts) {
        if (record.receipt_binding !== bindingKey || record.version !== active.record.version
          || record.receipt_generation !== active.record.generationId) continue;
        const receipt = record.delivery_receipt;
        if (!receipt) continue;
        // Reconstruct the allowlist; never return arbitrary persisted fields.
        if (!/^data-(?:result(?:-error)?|followup)-[a-f0-9-]{36}$/.test(receipt.deliveryId ?? '')
          || typeof record.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(record.at)
          || !['pending', 'delivered', 'failed', 'unknown'].includes(receipt.status)
          || !Array.isArray(receipt.attachmentMessageIds) || receipt.attachmentMessageIds.length > 6
          || [receipt.messageId, ...receipt.attachmentMessageIds].filter(value => value !== undefined)
            .some(value => typeof value !== 'string' || !/^om_[A-Za-z0-9_-]{1,200}$/.test(value))) {
          return { status: 'delivery_status_unavailable' };
        }
        const analysis = ['completed', 'degraded'].includes(record.analysis_outcome?.status)
          ? { status: record.analysis_outcome.status,
              ...(safeStorageOutcome(record.analysis_outcome.storage)?{storage:safeStorageOutcome(record.analysis_outcome.storage)}:{}),
              ...(safeCompletenessFailure(record.analysis_outcome.completeness_failure)?{completeness_failure:safeCompletenessFailure(record.analysis_outcome.completeness_failure)}:{}),
              ...(safeCompressionOutcome(record.analysis_outcome.compression)?{compression:safeCompressionOutcome(record.analysis_outcome.compression)}:{}),
              ...(['single','chunked','on_demand','direct'].includes(record.analysis_outcome.strategy)?{strategy:record.analysis_outcome.strategy}:{}),
              ...(Number.isSafeInteger(record.analysis_outcome.chunk_count)&&record.analysis_outcome.chunk_count>0&&record.analysis_outcome.chunk_count<=Number.MAX_SAFE_INTEGER?{chunk_count:record.analysis_outcome.chunk_count}:{}),
              ...(Number.isSafeInteger(record.analysis_outcome.chunk_succeeded)&&record.analysis_outcome.chunk_succeeded>=0&&record.analysis_outcome.chunk_succeeded<=Number.MAX_SAFE_INTEGER?{chunk_succeeded:record.analysis_outcome.chunk_succeeded}:{}),
              ...(['passed','failed','not_requested','unknown'].includes(record.analysis_outcome.completeness)?{completeness:record.analysis_outcome.completeness}:{}),
              ...(['passed','blocked','unavailable','interrupted','not_run','not_configured'].includes(record.analysis_outcome.budget)?{budget:record.analysis_outcome.budget}:{}),
              ...(/^result_agent_[a-z0-9_]{1,80}$/.test(record.analysis_outcome.error_code || '') ? { error_code: record.analysis_outcome.error_code } : {}),
              ...(['context_length', 'tool_schema', 'invalid_parameter', 'authentication', 'result_incomplete', 'budget_unavailable', 'budget_interrupted', 'input_transfer', 'planning_limit', 'external_tool_outcome_unknown', 'unknown'].includes(record.analysis_outcome.reason) ? { reason: record.analysis_outcome.reason } : {}),
            } : { status: 'unknown' };
        if (receipt.authority === 'host') return withAttempt({
          analysis,
          status: 'host_status_required', pluginId: 'data-mcp', deliveryId: receipt.deliveryId,
          next_action: 'botmux_result_delivery_status', observedAt: record.at,
        }, record);
        return withAttempt({
          status: receipt.status, deliveryId: receipt.deliveryId, analysis,
          ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
          attachmentMessageIds: receipt.attachmentMessageIds,
          attachmentCount: receipt.attachmentMessageIds.length,
          observedAt: record.at,
        }, record);
      }
      return withAttempt({ status: 'delivery_status_unknown' });
    } catch {
      return { status: 'delivery_status_unavailable' };
    } finally { if (descriptor !== undefined) closeSync(descriptor); }
  }

  auditModelEndpointException(hostname, now = Date.now()) {
    if (typeof hostname !== 'string' || !hostname.trim()) {
      throw new Error('result_model_exception_host_required');
    }
    const event = {
      at: new Date(now).toISOString(),
      host: this.digest('model-endpoint-host-v1', [hostname]).slice(0, 16),
      status: 'model_endpoint_exception_used',
    };
    appendFileSync(this.auditPath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(this.auditPath, 0o600);
  }

  enforceQuota(ownerKey, incomingBytes, replacedBytes) {
    let total = 0;
    let ownerTotal = 0;
    for (const name of readdirSync(this.records)) {
      if (!name.endsWith('.json')) continue;
      const path = join(this.records, name);
      const record = this.readRecord(path,true);
      if (!record) continue;
      const bytes = statSync(path).size;
      total += bytes;
      if (record.ownerKey === ownerKey) ownerTotal += bytes;
    }
    const nextTotal = total - replacedBytes + incomingBytes;
    const nextOwnerTotal = ownerTotal - replacedBytes + incomingBytes;
    if (nextTotal > this.maxTotalBytes) throw new Error('result_store_global_quota_exceeded');
    if (nextOwnerTotal > this.maxOwnerBytes) throw new Error('result_store_owner_quota_exceeded');
  }

  cleanup(now = Date.now()) {
    for (const name of readdirSync(this.records)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(this.records, name);
      try {
        const record = this.readRecord(path,true);
        if (record && (record.absoluteExpiresAt <= now || record.idleExpiresAt <= now)) safeUnlink(path);
      } catch {
        safeUnlink(path);
      }
    }
    for (const name of readdirSync(this.turns)) {
      if (!/^[a-f0-9]{64}\.lock$/.test(name)) continue;
      const path = join(this.turns, name);
      try {
        if (now - statSync(path).mtimeMs > this.idleTtlMs) safeUnlink(path);
      } catch { safeUnlink(path); }
    }
  }

  atomicWrite(path, content, durable = false) {
    const temporary = join(this.root, `.${randomUUID()}.partial`);
    try {
      writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      chmodSync(temporary, 0o600);
      if (durable) {
        const fd = openSync(temporary, 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      renameSync(temporary, path);
      if (durable && process.platform !== 'win32') {
        const fd = openSync(dirname(path), 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
      chmodSync(path, 0o600);
    } finally {
      if (existsSync(temporary)) safeUnlink(temporary);
    }
  }
}
