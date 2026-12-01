// Only numeric planning metadata is allowed across the protected boundary.
const INTEGER_FIELDS = ['resultTransferRawBytes','resultTransferPackedBytes','storagePayloadBytes','storageLimitBytes','chunkMaxChunks','chunkTargetTokens','chunkSummaryTokens','chunkConcurrency',
  'chunkPlanCandidates','chunkPlanRecordsDropped','contextCompressionBeforeBytes','contextCompressionAfterBytes','contextCompressionBeforeTokens','contextCompressionAfterTokens','contextCompressionPreflights','contextStateCompactions','contextStateBeforeTokens','contextStateAfterTokens'];
const RECORD_FIELDS = ['candidate','depth','sourceUnits','inputBytes','inputTokens',
  'contextLimitTokens','outputReserveTokens','targetTokens'];
const integer = value => Number.isSafeInteger(value) && value >= 0;
export function safePlanningAudit(detail = {}) {
  const out = {};
  if(['context_budget'].includes(detail.contextFallbackReason))out.contextFallbackReason=detail.contextFallbackReason;
  if(['plain','gzip_inline','gzip_file','gzip_fd'].includes(detail.resultTransferMode))out.resultTransferMode=detail.resultTransferMode;
  if(['none','lossless_columns','lossless_value_refs'].includes(detail.contextCompressionStrategy))out.contextCompressionStrategy=detail.contextCompressionStrategy;
  if(['measured','not_counted','plain_payload_limit','unavailable'].includes(detail.contextCompressionComparison))out.contextCompressionComparison=detail.contextCompressionComparison;
  if (['planning','complete','failed'].includes(detail.chunkPlanningStatus)) out.chunkPlanningStatus=detail.chunkPlanningStatus;
  if (['deadline','configured'].includes(detail.chunkLimitMode)) out.chunkLimitMode=detail.chunkLimitMode;
  for (const key of INTEGER_FIELDS) if (integer(detail[key])) out[key]=detail[key];
  if (Array.isArray(detail.chunkPlanRecords)) {
    const records=[]; let bytes=0, dropped=0;
    for(const item of detail.chunkPlanRecords) {
      if(!item||typeof item!=='object'||Array.isArray(item)) {dropped++;continue;}
      const record=Object.fromEntries(RECORD_FIELDS.filter(key=>integer(item[key])).map(key=>[key,item[key]]));
      for(const key of ['fits','countFailed']) if(typeof item[key]==='boolean') record[key]=item[key];
      const size=Buffer.byteLength(JSON.stringify(record));
      if(bytes+size>128*1024){dropped++;continue;}
      records.push(record);bytes+=size;
    }
    out.chunkPlanRecords=records;
    out.chunkPlanRecordsDropped=Math.min(Number.MAX_SAFE_INTEGER,(out.chunkPlanRecordsDropped||0)+dropped);
  }
  return out;
}

export function safeCompressionOutcome(value) {
  if(!value||typeof value!=='object'||!['none','lossless_columns','lossless_value_refs'].includes(value.mode))return;
  const out={mode:value.mode};
  for(const key of ['before_bytes','after_bytes','before_tokens','after_tokens','state_compactions'])if(integer(value[key]))out[key]=value[key];
  return out;
}
