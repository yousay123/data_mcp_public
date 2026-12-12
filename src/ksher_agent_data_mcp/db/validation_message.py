"""Request-bound lexical masking before diagnostic text leaves the service."""

import re

_WORDS = frozenset("""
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
""".split())


def _quoted(source: str, start: int) -> tuple[int, str]:
    quote = source[start]
    text = ""
    index = start + 1
    while index < len(source):
        if source[index] == "\\":
            index += 2
            continue
        if source[index] == quote:
            if index + 1 < len(source) and source[index + 1] == quote:
                text += quote
                index += 2
                continue
            return index + 1, text
        text += source[index]
        index += 1
    return len(source), ""


def _identifiers(sql: str | None) -> set[str]:
    result: set[str] = set()
    if not isinstance(sql, str) or len(sql) > 262144:
        return result
    index = 0
    while index < len(sql):
        if sql.startswith("--", index) or sql[index] == "#":
            end = sql.find("\n", index + 1)
            index = len(sql) if end < 0 else end + 1
        elif sql.startswith("/*", index):
            depth = 1
            index += 2
            while index < len(sql) and depth:
                if sql.startswith("/*", index):
                    depth += 1
                    index += 2
                elif sql.startswith("*/", index):
                    depth -= 1
                    index += 2
                else:
                    index += 1
        elif sql[index] in "'\"`":
            quote = sql[index]
            index, text = _quoted(sql, index)
            if quote != "'" and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", text):
                result.add(text.lower())
        elif sql[index] == "$" and (match := re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", sql[index:])):
            end = sql.find(match[0], index + len(match[0]))
            index = len(sql) if end < 0 else end + len(match[0])
        elif re.match(r"[A-Za-z0-9_]", sql[index]):
            start = index
            while index < len(sql) and re.match(r"[A-Za-z0-9_]", sql[index]):
                index += 1
            token = sql[start:index]
            if re.match(r"[A-Za-z_]", token):
                result.add(token.lower())
        else:
            index += 1
    return result


def mask_validation_message(value: str, sql: str | None = None) -> str | None:
    if not isinstance(value, str) or not value or len(value) > 16384:
        return None
    allowed = _identifiers(sql)
    line = re.split(r"[\r\n\u2028\u2029]", value, maxsplit=1)[0]
    stack = re.search(r"\bstack\s+trace\b", line, re.IGNORECASE)
    if stack:
        line = line[:stack.start()]
    line = re.sub(r"^(?:[A-Za-z0-9_.-]+\s+)?HTTP\s+\d{3}\s*:\s*", "", line, flags=re.IGNORECASE)
    line = re.sub(r"^Code:\s*[+-]?\d+\.\s*", "", line, flags=re.IGNORECASE)
    line = re.sub(r"^[A-Za-z_][A-Za-z0-9_]*::(?:Exception|Error):\s*", "", line, flags=re.IGNORECASE)
    masked = ""
    index = 0
    while index < len(line):
        if line[index] in "'\"`":
            index, _ = _quoted(line, index)
            masked += "[redacted]"
        else:
            masked += line[index]
            index += 1
    sentence = re.search(r"[.!?](?=\s|$)|[。！？]", masked)
    if sentence:
        masked = masked[:sentence.end()]
    patterns = [
        r"[^\x00-\x7f]+",
        r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
        r"\b[0-9a-f]{8,}\b",
        r"(?<![A-Za-z0-9_])\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![A-Za-z0-9_])",
        r"(?<![A-Za-z0-9_])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?![A-Za-z0-9_])",
        r"(?<![A-Za-z0-9_])[+-]?(?:0x[0-9a-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?![A-Za-z0-9_])",
        r"\b(?:true|false|null|nan|inf(?:inity)?)\b",
    ]
    for pattern in patterns:
        masked = re.sub(pattern, "[redacted]", masked, flags=re.IGNORECASE)
    allowed.update(_WORDS)
    masked = re.sub(r"[A-Za-z0-9_]+", lambda m: m[0] if m[0].lower() in allowed else "[redacted]", masked)
    masked = re.sub(r"[\x00-\x1f\x7f]", " ", masked)
    return re.sub(r"\s+", " ", masked).strip()[:300] or None
