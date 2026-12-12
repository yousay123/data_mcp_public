import { maskValidationMessage } from './validation-message-mask.js';

export function safeValidationDiagnostics(issue, sql) {
  const result = {};
  if (issue?.failure_stage === 'query_access_probe') result.failure_stage = issue.failure_stage;
  if (typeof issue?.probe_query_id === 'string'
    && /^metadata_probe_query_[a-f0-9]{32}$/.test(issue.probe_query_id)) {
    result.probe_query_id = issue.probe_query_id;
  }
  if (Number.isInteger(issue?.http_status) && issue.http_status >= 400 && issue.http_status <= 599) {
    result.http_status = issue.http_status;
  }
  if (Number.isSafeInteger(issue?.ck_error_code)) {
    result.ck_error_code = issue.ck_error_code;
  }
  if (typeof issue?.ck_error_name === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(issue.ck_error_name)) result.ck_error_name = issue.ck_error_name;
  if (typeof issue?.retryable === 'boolean') result.retryable = issue.retryable;
  if (Number.isSafeInteger(issue?.elapsed_ms) && issue.elapsed_ms >= 0 && issue.elapsed_ms <= 86400000) {
    result.elapsed_ms = issue.elapsed_ms;
  }
  const masked = maskValidationMessage(issue?.masked_message, sql);
  if (masked) result.masked_message = masked;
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

export { protectedValidationFailure as validationFailureReceipt } from './protected-validation-failure.js';
