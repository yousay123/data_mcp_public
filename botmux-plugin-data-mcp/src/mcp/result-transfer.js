import { constants, mkdirSync, chmodSync, lstatSync, openSync, fstatSync, readFileSync, writeFileSync, writeSync, closeSync, unlinkSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeProtectedJson, decodeProtectedJson, MAX_DECODED_RESULT_BYTES } from '../result-agent/protected-payload.js';
import { RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';

const NAME = /^[a-f0-9-]{36}\.json$/;
const STALE_MS = RESULT_TOOL_TIMEOUT_MS + 5 * 60_000;
function directory(home) {
  if (typeof home !== 'string' || !home.trim()) throw new Error('result_agent_transfer_invalid');
  const path = resolve(home, 'result-transfers');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('result_agent_transfer_invalid');
  chmodSync(path, 0o700);
  return path;
}
export function prepareResultTransfer(result, home, inlineBytes = 5 * 1024 * 1024, options = {}) {
  let envelope;
  try { envelope = encodeProtectedJson(result, options.serialized); }
  catch { throw new Error('result_agent_transfer_too_large'); }
  const serialized = JSON.stringify(envelope);
  const metadata = { resultTransferRawBytes: envelope.rawBytes, resultTransferPackedBytes: Buffer.byteLength(serialized) };
  if (metadata.resultTransferPackedBytes <= inlineBytes) return { transfer: { inline: envelope }, metadata: { ...metadata, resultTransferMode: 'gzip_inline' }, cleanup() {} };
  if(options.anonymous===true&&process.platform==='win32')throw new Error('result_agent_transfer_fd_unavailable');
  const root = directory(home);
  // A parent crash may leave a file. Only expired, private transfer files are swept.
  for (const name of readdirSync(root)) {
    if (!NAME.test(name)) continue;
    const path = join(root, name);
    try { const s=lstatSync(path); if(s.isFile()&&!s.isSymbolicLink()&&Date.now()-s.mtimeMs>STALE_MS)unlinkSync(path); } catch { /* concurrent cleanup */ }
  }
  const name = `${randomUUID()}.json`, path = join(root, name);
  if(options.anonymous===true){
    let descriptor;
    try{
      descriptor=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      const info=fstatSync(descriptor),named=lstatSync(path);
      if(!info.isFile()||(info.mode&0o077)!==0||(process.getuid&&info.uid!==process.getuid())||info.ino!==named.ino||info.dev!==named.dev)throw new Error();
      unlinkSync(path); // Remove the name before writing any protected bytes.
      if(fstatSync(descriptor).nlink!==0)throw new Error();
      const packed=Buffer.from(serialized);let offset=0;
      // Positional writes leave the shared descriptor offset at zero for the
      // receiving worker. No reopen of a named file is necessary.
      while(offset<packed.length){const written=writeSync(descriptor,packed,offset,packed.length-offset,offset);if(written<=0)throw new Error();offset+=written;}
      if(fstatSync(descriptor).size!==packed.length)throw new Error();
    }catch{
      if(descriptor!==undefined){try{closeSync(descriptor);}catch{}try{unlinkSync(path);}catch{}}
      throw new Error('result_agent_transfer_write_failed');
    }
    let owned=descriptor;
    const cleanup=()=>{if(owned!==undefined){try{closeSync(owned);}catch{}owned=undefined;}};
    return {transfer:{descriptor:3},descriptor,metadata:{...metadata,resultTransferMode:'gzip_fd'},releaseDescriptor:cleanup,cleanup};
  }
  let fd;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, serialized);
  } catch { if(fd!==undefined)try { unlinkSync(path); } catch {} throw new Error('result_agent_transfer_write_failed'); }
  finally { if(fd!==undefined)closeSync(fd); }
  return { transfer: { file: name }, metadata: { ...metadata, resultTransferMode: 'gzip_file' }, cleanup() { try { unlinkSync(path); } catch {} } };
}
export function receiveResultTransfer(transfer, home) {
  try {
    if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer) || Object.keys(transfer).length!==1) throw new Error();
    if (Object.hasOwn(transfer,'inline')) return decodeProtectedJson(transfer.inline);
    if(Object.hasOwn(transfer,'descriptor')){
      if(transfer.descriptor!==3||!process.channel)throw new Error();
      let text;try{const info=fstatSync(3);if(!info.isFile()||info.nlink!==0||(info.mode&0o077)!==0||(process.getuid&&info.uid!==process.getuid())||info.size>MAX_DECODED_RESULT_BYTES*1.4)throw new Error();text=readFileSync(3,'utf8');}finally{closeSync(3);}
      return decodeProtectedJson(JSON.parse(text));
    }
    if (!NAME.test(transfer.file || '')) throw new Error();
    const root = directory(home), path = join(root, transfer.file);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text;
    try {
      const s=fstatSync(fd);
      if(!s.isFile()||(s.mode&0o077)!==0||(process.getuid&&s.uid!==process.getuid())||s.size>MAX_DECODED_RESULT_BYTES*1.4)throw new Error();
      text=readFileSync(fd,'utf8');
    } finally { closeSync(fd); }
    const result=decodeProtectedJson(JSON.parse(text));unlinkSync(path);return result;
  } catch { throw new Error('result_agent_transfer_invalid'); }
}
