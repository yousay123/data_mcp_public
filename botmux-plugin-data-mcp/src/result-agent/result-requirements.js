// Declarative completeness checks execute inside the result boundary. They
// never change the SQL, data or identity, and never return row values.
export const OUTPUT_ROW_COUNT_GUIDANCE = 'Set only when the SQL explicitly computes a dedicated total OUTPUT row-count column, such as count() OVER (). This is not each row/group/day source-row count. If uncertain, omit result_requirements.';
export const resultRequirementsSchema = {
  type: 'object', additionalProperties: false,
  description: 'Optional machine-checked completeness contract for a result that must be complete. Use column names/keys already defined by the approved SQL and user request, never values read back from results. Truncated/uncertain/LIMIT-bound results are rejected before model generation. This does not establish business semantics or database snapshot coverage.',
  properties: {
    expected_row_count_column: { type: 'string', minLength: 1, maxLength: 200, description: OUTPUT_ROW_COUNT_GUIDANCE },
    required_summary: { type: 'object', additionalProperties: false, properties: {
      type_column: { type: 'string', minLength: 1, maxLength: 200 },
      type_value: { type: 'string', minLength: 1, maxLength: 200 },
      key_column: { type: 'string', minLength: 1, maxLength: 200 },
      keys: { type: 'array', minItems: 1, maxItems: 1000, uniqueItems: true, items: {type:'string',minLength:1,maxLength:200} },
    }, required: ['type_column', 'type_value', 'key_column', 'keys'] },
  }, required: ['expected_row_count_column'],
};
function invalid() { throw new Error('result_agent_invalid_result_requirements'); }
function object(value, names) { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(name=>!names.includes(name))) invalid(); }
function text(value) { if(typeof value!=='string'||!value.trim()||value.length>200||/[\u0000-\u001f]/u.test(value)) invalid(); return value; }
export function normalizeResultRequirements(value) {
  if(value===undefined) return undefined;
  object(value,['expected_row_count_column','required_summary']);
  const out={expected_row_count_column:text(value.expected_row_count_column)};
  if(value.required_summary!==undefined){const s=value.required_summary;object(s,['type_column','type_value','key_column','keys']);
    if(!Array.isArray(s.keys)||!s.keys.length||s.keys.length>1000||new Set(s.keys).size!==s.keys.length) invalid();
    out.required_summary={type_column:text(s.type_column),type_value:text(s.type_value),key_column:text(s.key_column),keys:s.keys.map(text)};
  }
  return out;
}
export function checkResultRequirements(result,envelope,value) {
  const contract=normalizeResultRequirements(value);
  if(!contract) return {completenessStatus:'not_requested'};
  const audit={completenessStatus:'failed',inputRowCount:envelope.rows.length};
  function reject(reason='contract_mismatch'){audit.completenessFailure=reason;const error=new Error('result_agent_result_incomplete');error.resultAgentAudit=audit;throw error;}
  if(result.truncated===true) reject('result_truncated');
  if(result.truncation_uncertain===true) reject('truncation_uncertain');
  if(result.user_limit_reached===true) reject('sql_limit_reached');
  if(!envelope.rows.length||!envelope.columns.includes(contract.expected_row_count_column)) reject();
  const counts=envelope.rows.map(row=>row[contract.expected_row_count_column]);
  const parse=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?BigInt(value)
    :typeof value==='string'&&/^\d{1,20}$/u.test(value)?BigInt(value):null;
  const expected=parse(counts[0]);
  if(expected===null||expected!==BigInt(envelope.rows.length)||counts.some(value=>parse(value)!==expected)) reject();
  if(contract.required_summary){const s=contract.required_summary;
    if(![s.type_column,s.key_column].every(column=>envelope.columns.includes(column))) reject();
    const summaries=envelope.rows.filter(row=>row[s.type_column]===s.type_value);const observed=summaries.map(row=>row[s.key_column]);
    audit.expectedSummaryRows=s.keys.length;audit.actualSummaryRows=summaries.length;
    if(observed.length!==s.keys.length||new Set(observed).size!==observed.length||s.keys.some(key=>!observed.includes(key))) reject();
  }
  return {...audit,completenessStatus:'passed'};
}

export function safeCompletenessFailure(value) {
  return ['result_truncated','truncation_uncertain','sql_limit_reached','contract_mismatch'].includes(value) ? value : undefined;
}
