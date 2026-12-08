const SAFE_METADATA_FIELDS = new Set([
  'priority', 'full_path', 'backend_name', 'type_classify', 'source_type',
  'biz_domain', 'database_name', 'table_name', 'table_comment', 'column_name',
  'column_comment', 'biz_definition', 'sensitive_level', 'ds',
]);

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
    selection_guidance: '排序只用于发现候选，不证明业务口径正确或用户已确认。同级多候选须核对指标、业务日期、粒度、单位和覆盖范围；未解决的差异先让用户确认，再执行 SQL。已有明确确认的计划可沿用；单一候选也不等于业务语义已核实。',
  };
  for (const key of ['matched_rows', 'candidate_table_count']) {
    if (Number.isSafeInteger(body[key]) && body[key] >= 0) result[key] = body[key];
  }
  if (typeof body.candidate_priority === 'string') result.candidate_priority = body.candidate_priority;
  if (result.candidate_table_count > 1) result.requires_confirmation = true;
  else if (typeof body.requires_confirmation === 'boolean') {
    result.requires_confirmation = body.requires_confirmation;
  }
  return result;
}
