import { encodeColumnRows, decodeColumn } from './lossless-columns.js';
// A lossless wire representation for repeated nested evidence. Artifact tools
// continue to read the original rows, never these references.
function encodeReferenceRows(rows) {
  const original = JSON.stringify(rows);
  if (original.length < 32768) return { rows };
  const entries = []; const known = new Map();
  function encode(value) {
    if (value === null || typeof value !== 'object') return value;
    const key = JSON.stringify(value);
    if (known.has(key)) return { $value_ref: known.get(key) };
    const id = entries.length; known.set(key, id); entries.push(null);
    entries[id] = Array.isArray(value)
      ? { array: value.map(encode) }
      : { object: Object.entries(value).map(([name, item]) => [name, encode(item)]) };
    return { $value_ref: id };
  }
  const encoded = rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encode(value)])));
  const candidate = { rows: encoded, complex_value_dictionary: entries,
    rows_encoding: 'lossless-value-refs-v1: In rows, objects containing $value_ref reference complex_value_dictionary[index]. Each dictionary entry is either {array:[encoded items]} or {object:[[original key, encoded value],...]}. Recursively resolve references to recover EVERY original value, in original order and types. No rows or nested items have been sampled or removed. Artifact tools always use original rows/column names.' };
  return JSON.stringify(candidate).length < original.length * 0.85 ? candidate : { rows };
}

export function encodeModelRows(rows) {
  const reference=encodeReferenceRows(rows);
  const columns=encodeColumnRows(rows);
  const selected=columns && Buffer.byteLength(JSON.stringify(columns))<Buffer.byteLength(JSON.stringify(reference)) ? columns : reference;
  if(selected.rows_encoding && JSON.stringify(decodeModelRows(selected))!==JSON.stringify(rows)) throw new Error('result_agent_lossless_compression_invalid');
  return selected;
}

export function decodeModelRows(payload) {
  if(!payload.rows_encoding)return payload.rows;
  if(payload.rows_encoding.startsWith('lossless-columns-v2'))return decodeColumn(payload.rows);
  const decode=value=>{
    if(!value||typeof value!=='object')return value;
    const entry=payload.complex_value_dictionary[value.$value_ref];
    return entry.array?entry.array.map(decode):Object.fromEntries(entry.object.map(([key,item])=>[key,decode(item)]));
  };
  return payload.rows.map(row=>Object.fromEntries(Object.entries(row).map(([key,value])=>[key,decode(value)])));
}

// Provider text can echo prompts or credentials. Only fixed categories and
// unambiguous token budget quantities leave this function.
export function providerFailureDiagnostic(body) {
  let parsed; try { parsed = JSON.parse(body); } catch { return { providerErrorCategory: 'unknown' }; }
  const error = parsed?.error;
  const text = [typeof error === 'string' ? error : error?.message, error?.code, error?.type]
    .filter(value => typeof value === 'string').join(' ').slice(0, 16000).toLowerCase();
  const category = /context.{0,30}(?:length|window)|context_length_exceeded|too many.{0,20}tokens/u.test(text) ? 'context_length'
    : /tool.{0,40}schema|schema.{0,40}tool/u.test(text) ? 'tool_schema'
    : /invalid.{0,30}(?:parameter|argument)|unsupported.{0,30}(?:parameter|argument)/u.test(text) ? 'invalid_parameter'
    : /unauthorized|invalid.{0,10}api.{0,10}key/u.test(text) ? 'authentication'
    : 'unknown';
  const out = { providerErrorCategory: category };
  if (category === 'context_length') {
    for (const [key, regex] of [
      ['contextLimitTokens', /maximum context length is\s+(\d+)\s+tokens/u],
      ['inputTokens', /(?:request has|resulted in|messages resulted in)\s+(\d+)\s+(?:input\s+)?tokens/u],
    ]) {
      const value = Number(text.match(regex)?.[1]);
      if (Number.isSafeInteger(value) && value > 0 && value <= 100000000) out[key] = value;
    }
  }
  return out;
}
