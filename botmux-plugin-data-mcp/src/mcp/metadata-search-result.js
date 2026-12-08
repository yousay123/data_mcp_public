const SAFE_METADATA_FIELDS = new Set([
  'priority', 'full_path', 'backend_name', 'type_classify', 'source_type',
  'biz_domain', 'database_name', 'table_name', 'table_comment', 'column_name',
  'column_comment', 'biz_definition', 'sensitive_level', 'ds',
]);

function candidateChoice(table) {
  const identity = ['source_type', 'backend_name', 'database_name'].map(key => table[key]);
  if (!identity.every(value => typeof value === 'string' && value.trim())) {
    return JSON.stringify([...identity, 'physical', table.table_name]);
  }
  const suffixed = /_(df|di|hi)$/i.test(table.table_name);
  return JSON.stringify([...identity, suffixed ? 'suffixed' : 'unsuffixed',
    table.table_name.replace(/_(df|di|hi)$/i, '')]);
}

function metadataRow(row) {
  const source = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
  const result = Object.fromEntries(Object.entries(source).filter(([key, value]) =>
    SAFE_METADATA_FIELDS.has(key) && ['string', 'number', 'boolean'].includes(typeof value)));
  if (Array.isArray(source.sibling_tables)) {
    result.sibling_tables = source.sibling_tables.filter(value => typeof value === 'string');
  }
  if (Array.isArray(source.sibling_metadata)) {
    result.sibling_metadata = source.sibling_metadata.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.table_name !== 'string') return [];
      return [Object.fromEntries(['table_name', 'table_comment', 'full_path'].flatMap(key =>
        typeof item[key] === 'string' || item[key] === null ? [[key, item[key]]] : []))];
    });
  }
  return result;
}

export function sanitizeMetadataSearchResult(body) {
  if (!body || body.status !== 'success') {
    return {
      status: body?.status === 'not_found' ? 'not_found' : 'error',
      error_code: body?.status === 'not_found' ? 'metadata_snapshot_no_match' : 'metadata_snapshot_unavailable',
    };
  }
  const result = {
    status: 'success',
    results: Array.isArray(body.results) ? body.results.map(metadataRow) : [],
    selection_status: 'candidates_only',
    // Fixed guidance: do not forward arbitrary service prose across this boundary.
    selection_guidance: '排序只用于发现候选，不证明业务口径正确或用户已确认。同优先级、同查询覆盖和同字段命中档位的多候选须核对指标、业务日期、粒度、单位和覆盖范围；未解决的差异先让用户确认，再执行 SQL。候选摘要截断时需缩小检索或展开结果，不能把摘要当作全集。等价兄弟表按族计，按已确认的流程规范选取，不单独重复确认；字段定义冲突仍须确认。已有明确确认的计划可沿用；单一候选也不等于业务语义已核实。',
  };
  for (const key of ['matched_rows', 'candidate_table_count']) {
    if (Number.isSafeInteger(body[key]) && body[key] >= 0) result[key] = body[key];
  }
  if (typeof body.candidate_priority === 'string' && /^[0-9]{1,16}$/.test(body.candidate_priority)) {
    result.candidate_priority = body.candidate_priority;
  }
  if (body.candidate_match_scope === 'best_priority_query_and_field_match') {
    result.candidate_match_scope = body.candidate_match_scope;
  }
  if (Array.isArray(body.candidate_tables)) {
    const candidates = body.candidate_tables.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.table_name !== 'string' || !item.table_name.trim()) return [];
      return [Object.fromEntries([
        'source_type', 'backend_name', 'database_name', 'table_name', 'table_comment',
      ].flatMap(key => typeof item[key] === 'string' || item[key] === null ? [[key, item[key]]] : []))];
    });
    result.candidate_tables = candidates.slice(0, 10);
    result.candidate_tables_truncated = body.candidate_tables_truncated === true
      || candidates.length > 10 || result.candidate_table_count > result.candidate_tables.length;
  }
  if (typeof body.candidate_definition_conflict === 'boolean') {
    result.candidate_definition_conflict = body.candidate_definition_conflict;
  }
  const visibleChoices = new Set((result.candidate_tables ?? []).map(candidateChoice)).size;
  if (result.candidate_table_count > 1 || visibleChoices > 1 || result.candidate_definition_conflict) {
    result.requires_confirmation = true;
  }
  else if (typeof body.requires_confirmation === 'boolean') {
    result.requires_confirmation = body.requires_confirmation;
  }
  return result;
}
