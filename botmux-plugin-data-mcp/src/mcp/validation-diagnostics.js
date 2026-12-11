// Engine error names are protocol constants, never arbitrary upstream text.
const CK_ERROR_NAMES = new Set([
  'ACCESS_DENIED', 'AUTHENTICATION_FAILED', 'IP_ADDRESS_NOT_ALLOWED', 'UNKNOWN_USER',
  'AMBIGUOUS_COLUMN_NAME', 'BAD_ARGUMENTS', 'CANNOT_PARSE_DATE', 'CANNOT_PARSE_DATETIME',
  'CANNOT_PARSE_TEXT', 'DUPLICATE_COLUMN', 'ILLEGAL_AGGREGATION', 'ILLEGAL_COLUMN',
  'ILLEGAL_TYPE_OF_ARGUMENT', 'INVALID_JOIN_ON_EXPRESSION', 'MISSING_COLUMNS',
  'MULTIPLE_EXPRESSIONS_FOR_ALIAS', 'NOT_AN_AGGREGATE', 'NO_COMMON_TYPE',
  'NO_SUCH_COLUMN_IN_TABLE', 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'SYNTAX_ERROR',
  'TYPE_MISMATCH', 'UNKNOWN_AGGREGATE_FUNCTION', 'UNKNOWN_DATABASE', 'UNKNOWN_FORMAT',
  'UNKNOWN_FUNCTION', 'UNKNOWN_IDENTIFIER', 'UNKNOWN_STORAGE', 'UNKNOWN_TABLE',
  'UNKNOWN_TYPE', 'UNSUPPORTED_JOIN_KEYS', 'UNSUPPORTED_METHOD',
  'MEMORY_LIMIT_EXCEEDED', 'TOO_MANY_SIMULTANEOUS_QUERIES',
  'TIMEOUT_EXCEEDED', 'TOO_SLOW', 'QUOTA_EXCEEDED', 'TOO_MANY_ROWS_OR_BYTES',
]);

export function safeValidationDiagnostics(issue) {
  const result = {};
  if (issue?.failure_stage === 'query_access_probe') result.failure_stage = issue.failure_stage;
  if (typeof issue?.probe_query_id === 'string'
    && /^metadata_probe_query_[a-f0-9]{32}$/.test(issue.probe_query_id)) {
    result.probe_query_id = issue.probe_query_id;
  }
  if (Number.isInteger(issue?.http_status) && issue.http_status >= 400 && issue.http_status <= 599) {
    result.http_status = issue.http_status;
  }
  if (Number.isInteger(issue?.ck_error_code) && issue.ck_error_code >= 0 && issue.ck_error_code <= 999999) {
    result.ck_error_code = issue.ck_error_code;
  }
  if (CK_ERROR_NAMES.has(issue?.ck_error_name)) result.ck_error_name = issue.ck_error_name;
  if (typeof issue?.retryable === 'boolean') result.retryable = issue.retryable;
  if (Number.isSafeInteger(issue?.elapsed_ms) && issue.elapsed_ms >= 0 && issue.elapsed_ms <= 86400000) {
    result.elapsed_ms = issue.elapsed_ms;
  }
  return result;
}

const GUIDANCE = {
  permission_denied: {
    message: '当前用户未通过 SQL 只读权限预检',
    suggested_action: '核对当前身份对 SQL 涉及表和字段的 SELECT 权限，完成授权后重新校验',
  },
  sql_error: {
    message: 'SQL 未通过数据引擎校验',
    suggested_action: '按已确认的表字段、语法和聚合规则修正 SQL 后重新校验，勿原样重试',
  },
  parse_error: {
    message: 'SQL 解析失败',
    suggested_action: '核对原 SQL 的语法和方言后重新校验，勿原样重试',
  },
  datasource_error: {
    message: '只读预检收到 HTTP 错误，具体原因未确定',
    suggested_action: '联系维护方按预检请求标识核对 CK 或代理日志，勿原样连续重试',
  },
  datasource_unreachable: {
    message: '只读预检连接失败',
    suggested_action: '检查数据源网络、地址和服务状态后重新校验',
  },
  datasource_timeout: {
    message: '只读预检等待响应超时',
    suggested_action: '检查网络、服务负载和查询开销后重新校验，勿原样连续重试',
  },
  internal_error: {
    message: 'SQL 预检发生内部错误',
    suggested_action: '联系数据服务维护方根据内部审计检查预检服务',
  },
  resource_limit_exceeded: {
    message: '查询触发资源限制',
    suggested_action: '检查查询开销、配额及限制配置后重新校验，勿原样重试',
  },
};

export function validationExceptionGuidance(issue) {
  if (!Object.hasOwn(GUIDANCE, issue?.code)) return undefined;
  const diagnostics = safeValidationDiagnostics(issue);
  const result = { ...GUIDANCE[issue.code], retryable: false };
  if (issue.code === 'sql_error' && diagnostics.ck_error_name === 'NO_COMMON_TYPE') {
    result.message = 'SQL 类型不兼容';
    result.suggested_action = '核对比较、UNION 等表达式两侧的类型，按业务精度要求修正后重新校验，勿原样重试';
  }
  if (['datasource_unreachable', 'datasource_timeout'].includes(issue.code)) {
    result.retryable = diagnostics.retryable === true;
  }
  if (issue.code === 'resource_limit_exceeded') {
    const messages = {
      MEMORY_LIMIT_EXCEEDED: '查询触发内存限制',
      TIMEOUT_EXCEEDED: '查询触发执行时间限制',
      TOO_SLOW: '查询触发执行速度限制',
      QUOTA_EXCEEDED: '查询触发配额限制',
      TOO_MANY_ROWS_OR_BYTES: '查询触发数据规模限制',
    };
    if (Object.hasOwn(messages, diagnostics.ck_error_name)) result.message = messages[diagnostics.ck_error_name];
  }
  if (issue.code === 'resource_limit_exceeded'
    && diagnostics.ck_error_name === 'TOO_MANY_SIMULTANEOUS_QUERIES') {
    result.message = '查询触发并发限制';
    result.suggested_action = '等待并发下降后重新校验，避免连续重试';
    result.retryable = diagnostics.retryable === true;
  }
  const identity = [diagnostics.ck_error_code, diagnostics.ck_error_name]
    .filter(value => value !== undefined).join(' / ');
  if (identity) result.message += `（CK ${identity}）`;
  if (diagnostics.probe_query_id) result.suggested_action += `；预检请求：${diagnostics.probe_query_id}`;
  return result;
}

// Receipt-only callers get the same fixed guidance and allowlisted diagnostic
// scalars, without schema, raw driver/parser text or arbitrary issue classes.
export function validationFailureReceipt(body) {
  const incoming = Array.isArray(body?.issues) ? body.issues : [];
  const previouslyOmitted = Number.isSafeInteger(body?.omitted_issue_count)
    && body.omitted_issue_count >= 0 && body.omitted_issue_count <= 1000000
    ? body.omitted_issue_count : 0;
  const total = incoming.length + previouslyOmitted;
  const issues = incoming.slice(0, 20).flatMap(issue => {
    const guidance = validationExceptionGuidance(issue);
    return guidance ? [{ code: issue.code, severity: 'error', ...safeValidationDiagnostics(issue), ...guidance }] : [];
  });
  if (!issues.length) return {
    status: 'validation_error',
    ...(previouslyOmitted || incoming.length > 20 ? { omitted_issue_count: total } : {}),
  };
  return {
    status: 'validation_error',
    error_code: total === 1 ? issues[0].code : 'sql_validation_failed',
    message: total === 1 ? issues[0].message : 'SQL 校验失败，请按安全问题码逐项处理',
    ...(total > issues.length ? { omitted_issue_count: total - issues.length } : {}),
    issues,
  };
}
