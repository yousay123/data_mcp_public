import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync, fsyncSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { userFailureMarkdown } from './user-failure-delivery.js';
import { isBoundScheduleCaller } from './scheduled-caller.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');

function privateDirectory(path) {
  if (!isAbsolute(path)) throw new Error('export_directory_invalid');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(path) !== resolve(path)
    || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new Error('export_directory_invalid');
  return path;
}

function agentExportDirectory(root, caller, sessionId) {
  if (!root || !isAbsolute(root)) throw new Error('export_agent_directory_not_configured');
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(root) !== resolve(root)
    || stat.uid !== process.getuid?.() || (stat.mode & 0o022)) throw new Error('export_directory_invalid');
  let directory = resolve(root);
  const segments = [caller.requestLarkAppId, 'u', caller.requestUserOpenId, 'data-mcp-exports', digest(sessionId)];
  for (const [index, segment] of segments.entries()) {
    directory = join(directory, segment);
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const segmentStat = lstatSync(directory);
    if (!segmentStat.isDirectory() || segmentStat.isSymbolicLink() || realpathSync(directory) !== directory
      || segmentStat.uid !== process.getuid?.() || (segmentStat.mode & (index >= 3 ? 0o077 : 0o022))) throw new Error('export_directory_invalid');
  }
  return directory;
}

function readBounded(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || stat.uid !== process.getuid?.()
      || (stat.mode & 0o077)) throw new Error('export_file_invalid');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size || length > limit || fstatSync(fd).size !== stat.size) throw new Error('export_file_invalid');
    const bytes = buffer.subarray(0, length);
    return bytes;
  } finally { closeSync(fd); }
}

function stageExport(body, { caller, args, sessionId, exportRoot, outbound, outboundStat, scheduled, agentAttachmentsRoot }) {
  if (agentAttachmentsRoot && agentExportDirectory(agentAttachmentsRoot, caller, sessionId) !== outbound) throw new Error('export_directory_changed');
  privateDirectory(outbound);
  const current = lstatSync(outbound);
  if (current.dev !== outboundStat.dev || current.ino !== outboundStat.ino) throw new Error('export_directory_changed');
  const file = body?.file;
  if (!file || !Number.isSafeInteger(file.bytes) || file.bytes < 1
    || !Number.isSafeInteger(file.row_count) || file.row_count < 0
    || !/^[a-f0-9]{64}$/.test(file.sha256 || '') || !/^export-[a-f0-9]{32}$/.test(file.export_id || '')
    || typeof file.filename !== 'string' || basename(file.filename) !== file.filename
    || /[\\\x00-\x1f]/.test(file.filename) || !file.filename.endsWith('.xlsx')) throw new Error('export_file_invalid');
  if (file.bytes > MAX_FILE_BYTES) throw new Error('export_delivery_file_too_large');
  const root = privateDirectory(resolve(exportRoot));
  const directory = join(root, file.export_id);
  privateDirectory(directory);
  const path = join(directory, file.filename);
  const receiptPath = join(directory, 'receipt.json');
  if (file.path !== path || body.receipt?.path !== receiptPath || dirname(path) !== directory
    || !path.startsWith(root + sep)) throw new Error('export_file_invalid');
  const receipt = JSON.parse(readBounded(receiptPath, 256 * 1024));
  if (receipt.status !== 'complete' || receipt.schema_version !== 1 || receipt.truncated !== false
    || receipt.export_id !== file.export_id || receipt.filename !== file.filename
    || receipt.file_bytes !== file.bytes || receipt.file_sha256 !== file.sha256 || receipt.row_count !== file.row_count
    || receipt.union_id !== caller.requestUserUnionId || receipt.lark_app_id !== caller.requestLarkAppId
    || receipt.session_id !== sessionId || receipt.turn_id !== caller.turnId || receipt.sender_type !== caller.senderType
    || (scheduled ? receipt.task_id !== caller.taskId || receipt.caller_source !== 'schedule_creator'
      : !!receipt.task_id || !!receipt.caller_source)
    || receipt.requested_sql_sha256 !== digest(args.sql)
    || !Number.isFinite(Date.parse(file.expires_at)) || Date.parse(file.expires_at) <= Date.now()
    || receipt.file_expires_at !== file.expires_at
    || (args.expected_source_version !== undefined && receipt.source_version !== args.expected_source_version)) throw new Error('export_receipt_mismatch');
  const bytes = readBounded(path, MAX_FILE_BYTES);
  if (bytes.length !== file.bytes || digest(bytes) !== file.sha256) throw new Error('export_file_invalid');
  const target = join(outbound, `data-mcp-export-${randomUUID()}.xlsx`);
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  catch (error) { try { unlinkSync(target); } catch {} throw error; }
  finally { closeSync(fd); }
  return { path: target, filename: file.filename, rowCount: file.row_count, bytes: bytes.length };
}

export async function prepareQueryExcelExport({ caller, args, sessionId, pluginHome, exportRoot, protectedDelivery, execute,
  handoff = 'host', agentAttachmentsRoot }) {
  caller = caller ? { ...caller, hostCapabilities: caller.hostCapabilities ? [...caller.hostCapabilities] : [] } : caller;
  args = args ? { ...args } : args;
  const failure = (code, message) => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'failed', error_code: code, message }) }] });
  const agentHandoff = handoff === 'agent';
  const scheduled = isBoundScheduleCaller(caller)
    && (!agentHandoff || ['user', 'bot'].includes(caller.senderType))
    && typeof caller.taskId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(caller.taskId)
    && typeof caller.turnId === 'string' && caller.turnId.startsWith(`schedule:${caller.taskId}:`)
    && caller.turnId.length > `schedule:${caller.taskId}:`.length && caller.turnId.length <= 400;
  const human = caller?.senderType === 'user' && !caller.taskId && !caller.callerSource
    && /^om_[A-Za-z0-9_-]{3,200}$/.test(caller.turnId || '');
  if (!['host', 'agent'].includes(handoff) || (agentHandoff && protectedDelivery)
    || caller?.source !== 'gateway_meta' || !(human || scheduled)
    || !/^cli_[A-Za-z0-9_-]{3,200}$/.test(caller.requestLarkAppId || '')
    || !/^on_[A-Za-z0-9_-]{3,200}$/.test(caller.requestUserUnionId || '')
    || !sessionId || (agentHandoff && !/^ou_[A-Za-z0-9_-]{3,200}$/.test(caller.requestUserOpenId || ''))
    || (!agentHandoff && !caller.hostCapabilities?.includes('result_delivery_v1'))
    || (protectedDelivery && !caller.hostCapabilities.includes('result_delivery_receipt_only_v1'))) {
    return failure('export_host_identity_required', agentHandoff
      ? '导出需要宿主认证的本人身份或任务创建人身份及其应用内 open_id，未执行查询。'
      : '导出需要可信真人身份和宿主文件投递能力，未执行查询。');
  }
  if (!args || Object.keys(args).some(key => !['sql', 'datasource', 'query_plan_id', 'filename', 'expected_source_version'].includes(key))
    || typeof args.sql !== 'string' || !args.sql.trim() || typeof args.query_plan_id !== 'string' || !args.query_plan_id.trim()
    || (args.filename !== undefined && (typeof args.filename !== 'string' || args.filename.length > 180 || /[\\/\x00-\x1f]/.test(args.filename)))
    || (args.expected_source_version !== undefined && (typeof args.expected_source_version !== 'string' || !args.expected_source_version))) {
    return failure('export_input_invalid', '请先校验 SQL，使用原文和 query_plan_id 导出。');
  }
  let outbound;
  let ledger;
  let outboundStat;
  const deliveryId = `data-export-${randomUUID()}`;
  const envelope = (markdown, files = []) => agentHandoff ? failure('export_failed', markdown) : ({
    content: [{ type: 'text', text: JSON.stringify({ status: 'submitted' }) }],
    _meta: { botmuxHostDelivery: { schemaVersion: 1, deliveryId, markdown, responseKind: 'final',
      ...(protectedDelivery ? { readPolicy: 'receipt-only' } : {}), ...(files.length ? { files } : {}) } },
  });
  if (!pluginHome || !exportRoot || !isAbsolute(exportRoot)) return envelope(userFailureMarkdown({
    error_code: 'export_outbox_not_configured', message: '服务端导出目录未配置，未执行查询。请维护方配置私有 DATA_MCP_EXPORT_OUTBOX_DIR。',
  }));
  if (agentHandoff && (!agentAttachmentsRoot || !isAbsolute(agentAttachmentsRoot))) return failure(
    'export_agent_directory_not_configured', '未配置绝对路径 DATA_MCP_EXPORT_AGENT_ATTACHMENTS_DIR，未执行查询。请维护方配置宿主现有的附件根目录，不要填写会话工作目录或个人子桶。');
  try {
    const home = lstatSync(pluginHome);
    if (!home.isDirectory() || home.isSymbolicLink() || realpathSync(pluginHome) !== resolve(pluginHome)
      || home.uid !== process.getuid?.() || (home.mode & 0o022)) throw new Error('export_directory_invalid');
    outbound = agentHandoff ? agentExportDirectory(agentAttachmentsRoot, caller, sessionId)
      : privateDirectory(join(resolve(pluginHome), 'outbound'));
    outboundStat = lstatSync(outbound);
    const directory = privateDirectory(join(resolve(pluginHome), 'export-attempts-v1'));
    ledger = join(directory, digest(JSON.stringify([caller.requestLarkAppId, caller.requestUserUnionId, sessionId, args.query_plan_id])) + '.json');
    const fd = openSync(ledger, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify({ state: 'reserved', createdAt: new Date().toISOString() })); fsyncSync(fd); } finally { closeSync(fd); }
    const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch (error) {
    if (error.code === 'EEXIST') return failure('export_delivery_state_unconfirmed',
      '未重跑或重发。请先检查原会话中的文件卡片；如已失败，重新校验后发起新的导出。');
    const message = userFailureMarkdown({ error_code: 'export_private_storage_unavailable',
      message: '导出私有目录或预约账本写入失败，未执行查询、未生成文件。请联系维护方检查磁盘和目录权限；不要重复未知状态的导出。' });
    return agentHandoff ? failure('export_private_storage_unavailable', message) : envelope(message);
  }
  let staged;
  try {
    const body = await execute();
    if (agentHandoff && body?.status !== 'success') return failure(
      typeof body?.error_code === 'string' ? body.error_code : 'export_query_failed', userFailureMarkdown(body));
    if (body?.status !== 'success') return envelope(userFailureMarkdown(body));
    staged = stageExport(body, { caller, args, sessionId, exportRoot, outbound, outboundStat, scheduled,
      ...(agentHandoff ? { agentAttachmentsRoot } : {}) });
    if (agentHandoff) return { content: [{ type: 'text', text: JSON.stringify({ status: 'ready', path: staged.path,
      filename: staged.filename, row_count: staged.rowCount, bytes: staged.bytes }) }] };
    return envelope(`Excel 导出完成。\n\n文件名：${staged.filename.replace(/[<>`*\[\]\\]/g, '_')}\n\n数据行数：${staged.rowCount}\n\n文件字节数：${staged.bytes}`, [{ path: staged.path, name: staged.filename }]);
  } catch (error) {
    if (staged) { try { unlinkSync(staged.path); } catch {} }
    const tooLarge = error.message === 'export_delivery_file_too_large';
    const code = tooLarge ? error.message : 'export_preparation_failed';
    const message = userFailureMarkdown({ error_code: code,
      message: tooLarge ? 'Excel 超过单文件 8MiB 投递上限，未投递文件。请缩小范围或分批导出，每批需分别校验 SQL。' : '导出请求或文件校验失败，未投递文件。请检查导出服务配置、身份与文件凭证。' });
    return agentHandoff ? failure(code, message) : envelope(message);
  }
}
