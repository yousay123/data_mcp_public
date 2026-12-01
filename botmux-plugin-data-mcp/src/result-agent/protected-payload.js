import { gzip, gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

// A decompression/memory boundary, independent of model context or SQL row caps.
export const MAX_DECODED_RESULT_BYTES = 128 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function checkedBytes(serialized) {
  const raw = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized);
  if (raw.length > MAX_DECODED_RESULT_BYTES) throw new Error('protected_payload_too_large');
  return raw;
}
function packedEnvelope(raw, packed) {
  return { codec: 'gzip-json-v1', rawBytes: raw.length, sha256: hash(raw), data: packed.toString('base64') };
}
export function encodeProtectedJson(value, serialized = JSON.stringify(value)) {
  const raw = checkedBytes(serialized);
  return packedEnvelope(raw, gzipSync(raw));
}
/** Compression uses the runtime's bounded native work queue, not the MCP event loop. */
export function encodeProtectedJsonAsync(value, serialized = JSON.stringify(value)) {
  const raw = checkedBytes(serialized);
  return new Promise((resolve, reject) => gzip(raw, (error, packed) => {
    if (error) reject(error); else resolve(packedEnvelope(raw, packed));
  }));
}
export function decodeProtectedJson(envelope) {
  try {
    if (!envelope || envelope.codec !== 'gzip-json-v1'
      || !Number.isSafeInteger(envelope.rawBytes) || envelope.rawBytes < 1 || envelope.rawBytes > MAX_DECODED_RESULT_BYTES
      || typeof envelope.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.sha256)
      || typeof envelope.data !== 'string' || envelope.data.length > Math.ceil(MAX_DECODED_RESULT_BYTES / 3) * 4
      || envelope.data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(envelope.data)) throw new Error();
    const packed = Buffer.from(envelope.data, 'base64');
    if (packed.toString('base64') !== envelope.data) throw new Error();
    const raw = gunzipSync(packed, { maxOutputLength: envelope.rawBytes });
    if (raw.length !== envelope.rawBytes || hash(raw) !== envelope.sha256) throw new Error();
    return JSON.parse(raw.toString('utf8'));
  } catch { throw new Error('protected_payload_invalid'); }
}
