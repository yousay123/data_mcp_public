// Only a validated diagnostic category selects text; never echo upstream words.
const SUMMARIES = Object.freeze({
  sql_error: 'SQL expression is invalid',
  parse_error: 'SQL syntax is invalid',
  permission_denied: 'Query permission denied',
  datasource_error: 'Data source returned an error',
  datasource_unreachable: 'Data source connection failed',
  datasource_timeout: 'Data source request timed out',
  resource_limit_exceeded: 'Query resource limit exceeded',
  internal_error: 'Validation service internal error',
});
const FIELDS = new Set(['status', 'issue_codes', 'ck_error_name', 'ck_error_code', 'retryable', 'masked_message']);
const engineName = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
const unavailable = () => ({ status: 'validation_error' });

function projectFlat(body) {
  if (Object.keys(body).some(key => !FIELDS.has(key)) || body.status !== 'validation_error'
    || !Array.isArray(body.issue_codes) || !body.issue_codes.length || body.issue_codes.length > 32
    || body.issue_codes.some(code => typeof code !== 'string' || !Object.hasOwn(SUMMARIES, code)) || typeof body.retryable !== 'boolean'
    || (Object.hasOwn(body, 'ck_error_name') && !engineName(body.ck_error_name))
    || (Object.hasOwn(body, 'ck_error_code') && !Number.isSafeInteger(body.ck_error_code))
    || (Object.hasOwn(body, 'masked_message') && (typeof body.masked_message !== 'string' || body.masked_message.length > 300))) {
    return unavailable();
  }
  const codes = [...new Set(body.issue_codes)].sort();
  const message = codes.length === 1 ? SUMMARIES[codes[0]] : 'Validation failed with multiple issue classes';
  return {
    status: 'validation_error', issue_codes: codes,
    ...(Object.hasOwn(body, 'ck_error_name') ? { ck_error_name: body.ck_error_name } : {}),
    ...(Object.hasOwn(body, 'ck_error_code') ? { ck_error_code: body.ck_error_code } : {}),
    retryable: body.retryable, masked_message: message,
  };
}

export function protectedValidationFailure(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.status !== 'validation_error') return unavailable();
  if (Object.hasOwn(body, 'issue_codes')) return projectFlat(body);
  const issues = Array.isArray(body.issues) ? body.issues : [];
  if (!issues.length || issues.length > 32 || body.omitted_issue_count > 0) return unavailable();
  for (const issue of issues) {
    if (!issue || typeof issue.code !== 'string' || !Object.hasOwn(SUMMARIES, issue.code)
      || (issue.ck_error_name != null && !engineName(issue.ck_error_name))
      || (issue.ck_error_code != null && !Number.isSafeInteger(issue.ck_error_code))
      || (issue.retryable != null && typeof issue.retryable !== 'boolean')
      || (issue.masked_message != null && (typeof issue.masked_message !== 'string' || issue.masked_message.length > 300))) {
      return unavailable();
    }
  }
  const common = key => {
    const values = [...new Set(issues.map(issue => issue[key]).filter(value => value != null))];
    return values.length === 1 ? values[0] : undefined;
  };
  const name = common('ck_error_name');
  const code = common('ck_error_code');
  return projectFlat({
    status: 'validation_error', issue_codes: issues.map(issue => issue.code),
    ...(name !== undefined ? { ck_error_name: name } : {}),
    ...(code !== undefined ? { ck_error_code: code } : {}),
    retryable: issues.every(issue => issue.retryable === true),
  });
}
