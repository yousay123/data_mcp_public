// A lexical diagnostic filter, independent of the upstream sanitizer. The SQL
// context is the current request, never a whitelist supplied by another layer.
const WORDS = new Set(`
a an and are as at be because been between both but by can cannot cast code column
columns comparison condition conversion convert converted could data database
datetime decimal defined does each else empty end equals error exception execute
executed executing expected expression expressions failed failure first for format
from function has have identifier illegal in incompatible incorrect input integer
into invalid is it key limit mismatch missing must name no non not null nullable
number of on only operator or out overflow parse parsed parsing position precision
provided query range read required result return row rows same scalar second select
size some sql statement string supertype syntax text than that the their them then there this
to too type types underflow unexpected unknown unsupported valid validation value
values was were when where which while with without would zero redacted
array bool date date32 datetime64 decimal32 decimal64 decimal128 decimal256
enum8 enum16 fixedstring float32 float64 int8 int16 int32 int64 int128 int256
uint8 uint16 uint32 uint64 uint128 uint256 ipv4 ipv6 lowcardinality map nothing
tuple uuid variant dynamic aggregatefunction simpleaggregatefunction
accuratecast accuratecastornull assumenotnull concat count dictget if ifnull
isnull length multiif notequals nullif or reinterpret replace splitbychar sum
throwif todate todatetime parsedatetime parsedatetimebesteffort todecimal32
todecimal64 todecimal128 todecimal256 tofloat32 tofloat64 tofloat64ornull
toint8 toint16 toint32 toint64 toint128 toint256 toint32ornull toint64ornull
touint8 touint16 touint32 touint64 tostring
`.trim().split(/\s+/));

function quoted(source, start) {
  const quote = source[start];
  let text = '';
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === '\\') { index++; continue; }
    if (source[index] === quote) {
      if (source[index + 1] === quote) { text += quote; index++; continue; }
      return { end: index + 1, text };
    }
    text += source[index];
  }
  return { end: source.length, text: '' };
}

function identifiers(sql) {
  const result = new Set();
  if (typeof sql !== 'string' || sql.length > 262144) return result;
  for (let index = 0; index < sql.length;) {
    if (sql.startsWith('--', index) || sql[index] === '#') {
      const end = sql.indexOf('\n', index + 2);
      index = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', index)) {
      let depth = 1; index += 2;
      while (index < sql.length && depth) {
        if (sql.startsWith('/*', index)) { depth++; index += 2; }
        else if (sql.startsWith('*/', index)) { depth--; index += 2; }
        else index++;
      }
    } else if ("'\"`".includes(sql[index])) {
      const part = quoted(sql, index);
      if (sql[index] !== "'" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(part.text)) {
        result.add(part.text.toLowerCase());
      }
      index = part.end;
    } else if (sql[index] === '$' && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(index))) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index))[0];
      const end = sql.indexOf(tag, index + tag.length);
      index = end < 0 ? sql.length : end + tag.length;
    } else if (/[A-Za-z0-9_]/.test(sql[index])) {
      const start = index++;
      while (index < sql.length && /[A-Za-z0-9_]/.test(sql[index])) index++;
      const token = sql.slice(start, index);
      if (/^[A-Za-z_]/.test(token)) result.add(token.toLowerCase());
    } else index++;
  }
  return result;
}

export function maskValidationMessage(value, sql) {
  if (typeof value !== 'string' || !value || value.length > 16384) return undefined;
  const allowed = identifiers(sql);
  let line = value.split(/[\r\n\u2028\u2029]/, 1)[0];
  const stack = /\bstack\s+trace\b/i.exec(line);
  if (stack) line = line.slice(0, stack.index);
  line = line.replace(/^(?:[A-Za-z0-9_.-]+\s+)?HTTP\s+\d{3}\s*:\s*/i, '')
    .replace(/^Code:\s*[+-]?\d+\.\s*/i, '')
    .replace(/^[A-Za-z_][A-Za-z0-9_]*::(?:Exception|Error):\s*/i, '');
  let masked = '';
  for (let index = 0; index < line.length;) {
    if ("'\"`".includes(line[index])) {
      const part = quoted(line, index);
      masked += '[redacted]'; index = part.end;
    } else masked += line[index++];
  }
  const sentence = /[.!?](?=\s|$)|[。！？]/.exec(masked);
  if (sentence) masked = masked.slice(0, sentence.index + 1);
  masked = masked.replace(/[^\x00-\x7f]+/g, '[redacted]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[redacted]')
    .replace(/\b[0-9a-f]{8,}\b/gi, '[redacted]')
    .replace(/(?<![A-Za-z0-9_])\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![A-Za-z0-9_])/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9_])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?![A-Za-z0-9_])/g, '[redacted]')
    .replace(/(?<![A-Za-z0-9_])[+-]?(?:0x[0-9a-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?![A-Za-z0-9_])/gi, '[redacted]')
    .replace(/\b(?:true|false|null|nan|inf(?:inity)?)\b/gi, '[redacted]');
  masked = masked.replace(/[A-Za-z0-9_]+/g, word =>
    WORDS.has(word.toLowerCase()) || allowed.has(word.toLowerCase()) ? word : '[redacted]');
  return masked.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || undefined;
}
