const CODES=new Set(['result_store_result_too_large','result_store_decoded_result_too_large',
  'result_store_global_quota_exceeded','result_store_owner_quota_exceeded','result_store_payload_invalid','result_store_write_failed']);
export function storageFailureCode(error){return CODES.has(error?.message)?error.message:'result_store_write_failed';}
export function safeStorageOutcome(value){
  if(!value||!['available','unavailable'].includes(value.status))return;
  return {status:value.status,can_continue:value.status==='available',
    ...(value.status==='unavailable'&&CODES.has(value.error_code)?{error_code:value.error_code}:{})};
}
