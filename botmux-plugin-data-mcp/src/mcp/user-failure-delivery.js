function diagnosticText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\u001b\[[0-9;]*m/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/(Bearer\s+)\S+/gi, '$1[redacted]')
    .replace(/((?:password|passwd|access_token|refresh_token|api_key|secret)\s*[=:]\s*)\S+/gi, '$1[redacted]')
    .slice(0, 4000).trim();
}

export function userFailureMarkdown(failure = {}) {
  const code = typeof failure?.error_code === 'string' ? failure.error_code : '';
  const issues = Array.isArray(failure?.issues) ? failure.issues.slice(0, 8) : [];
  const warnings = Array.isArray(failure?.quality_warnings) ? failure.quality_warnings.slice(0, 8) : [];
  const detail = [failure?.message, failure?.diagnostic_summary,
    ...warnings, ...issues.map(issue => issue?.message)].map(diagnosticText).filter(Boolean).join('\n').slice(0, 6000);
  const signature = [code, failure?.error_name, failure?.result_class, ...issues.map(issue => issue?.code), detail].join(' ');
  let category = 'request_failed';
  let reason = '数据请求未完成';
  let action = '请引用本卡片并说明需要排查的问题，或联系服务维护方。';
  if (/outcome_unknown|delivery_unknown|delivery_uncertain|delivery_pending/i.test(code)) {
    category = 'delivery_uncertain'; reason = '投递状态未确认';
    action = '请先检查原会话，勿重复提交。';
  } else if (/timeout|timed.out|超时/i.test(signature)) {
    category = 'timeout'; reason = '查询或加工超时';
    action = '建议缩短时间范围、增加过滤条件或先汇总后查询。';
  } else if (/too_large|limit_exceeded|truncated|incomplete|memory_limit|too_many_rows|数据量|截断/i.test(signature)) {
    category = 'result_limit'; reason = '数据量或结果完整性超出处理范围';
    action = '建议缩小查询范围或先汇总，确认完整性后再发起请求。';
  } else if (/permission|access.denied|not.enough.privileges|授权|权限/i.test(signature)) {
    category = 'permission_denied'; reason = '执行人没有所需权限';
    action = '请按下方库表或权限信息申请权限；不会使用机器人权限替代本人权限。';
  } else if (/^result_agent_numeric_/.test(code)) {
    category = 'numeric_verification'; reason = '本次定量内容未能完成程序核验';
    action = '未交付未通过的数字内容；请引用本卡片排查具体核验限制。';
  } else if (/result_agent|result_processing|delivery_failed/i.test(code) || failure?.stage === 'result_processing') {
    category = 'processing_failed'; reason = '内网模型加工环节未完成';
    action = '请引用本卡片排查加工配置或模型服务，不要重复发送未知状态的外部写入。';
  } else if (/query_failed|query_execution|ck_query_error|syntax|unknown.column|unknown.identifier|sql|字段|语法/i.test(signature)) {
    category = 'sql_error'; reason = '数据库查询未完成';
    action = '请引用本卡片并要求检查 SQL、字段名或语法。';
  }
  const lines = ['# 数据请求未完成', `原因类别：${category}`, reason];
  if (detail) lines.push('诊断信息（仅向用户交付）：', ...detail.split('\n').map(line =>
    `> ${line.replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\`[\]()!]/g, '\\$&')}`));
  if (/^[A-Za-z0-9_.-]{1,128}$/.test(code)) lines.push(`错误编号：${code}`);
  lines.push(action);
  return lines.join('\n\n');
}
