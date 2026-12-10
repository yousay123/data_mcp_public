"""Task-local numeric-source matching, deliberately without sentence semantics.

Display numbers are checked outside known metadata. A match is evidence of a value's
presence, never proof of its label, unit, date, scope or interpretation.
"""
from bisect import bisect_left
import decimal
import re
import unicodedata
from decimal import Decimal, localcontext

NUMBER = re.compile(
    r'(?<![A-Za-z0-9_.])(?P<value>[+-]?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)'
    r'(?P<suffix>[ \t]*(?:[KM万亿](?:元)?|[%％]|元))?(?![A-Za-z0-9_.])')
DATE_OR_REFERENCE = re.compile(
    r'(?<![0-9])[0-9]{4}[-/.][0-9]{1,2}[-/.][0-9]{1,2}(?:[ T][0-9]{2}:[0-9]{2}(?::[0-9]{2})?)?(?![0-9])'
    r'|[0-9]{4}[ \t]*年(?:[0-9]{1,2}月(?:[0-9]{1,2}日)?)?'
    r'|(?<![0-9])(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12][0-9]|3[01])(?![0-9])'
    r'|[0-9]+[ \t]*(?:天|日|周|月|年|号)|(?:年份|年度)[：: \t]*[0-9]{4}'
    r'|第[0-9]+[行列项]|^[ \t]*[0-9]+[.)、](?=[ \t])', re.M)
SCALES = {'K': Decimal(1000), 'M': Decimal(1000000), '万': Decimal(10000), '亿': Decimal(100000000)}
OMISSION = '\ufdd0numeric_omission\ufdd1'


def remove_omissions(text, preserved=()):
    """Drop unavailable sentences/list items; keep table-row behavior."""
    if OMISSION not in text: return text
    # Artifact references are separate display nodes, not numeric claims.
    if preserved:
        pattern = '(' + '|'.join(re.escape(node) for node in preserved) + ')'
        return ''.join(part if part in preserved else remove_omissions(part)
                       for part in re.split(pattern, text))
    lines = text.splitlines(keepends=True)
    code_rows, fence = set(), None
    for index, line in enumerate(lines):
        if fence:
            code_rows.add(index)
            if re.fullmatch(r'[ \t]{0,3}' + re.escape(fence[0]) + '{' + str(len(fence)) + r',}[ \t]*\r?\n?', line): fence = None
        else:
            opening = re.match(r'^[ \t]{0,3}(`{3,}|~{3,})', line)
            if opening:
                fence = opening[1]
                code_rows.add(index)
    code_mask, offset = bytearray(len(text)), 0
    for index, line in enumerate(lines):
        if index in code_rows: code_mask[offset:offset + len(line)] = b'\x01' * len(line)
        offset += len(line)
    # Track original delimiter pairs across sentence cuts; a surviving half
    # must not pair with an unrelated paragraph's otherwise valid bold span.
    bold = []
    def protect_bold(match):
        if not match['bold'] or code_mask[match.start()]: return match[0]
        marker = '\ufdd2' + chr(0x10000 + len(bold)) + '\ufdd3'
        bold.append(marker)
        return marker
    text = re.sub(
        r'(?<!`)(?P<ticks>`+)(?!`)[\s\S]*?(?<!`)(?P=ticks)(?!`)'
        r'|(?P<bold>(?<![\\*])\*\*(?!\*))', protect_bold, text, flags=re.M)
    lines, kept, at = text.splitlines(keepends=True), [], 0
    table_rows, sparse_tables = set(), {}
    for index, line in enumerate(lines):
        cells = line.strip().strip('|').split('|')
        if index not in code_rows and index and '|' in line and '|' in lines[index - 1] and all(re.fullmatch(r'\s*:?-{3,}:?\s*', cell) for cell in cells):
            table_rows.update((index - 1, index))
            following = index + 1
            data_rows = []
            while following < len(lines) and '|' in lines[following] and lines[following].strip():
                table_rows.add(following)
                data_rows.append(lines[following])
                following += 1
            def is_total(row):
                first = row.strip().strip('|').split('|')[0].strip()
                first = re.sub(r'\ufdd2.\ufdd3|[\*__`]', '', first).strip().casefold()
                return first in ('合计', '总计', '总合计', '小计', 'total', 'grand total', 'subtotal')
            data_rows = [row for row in data_rows if not is_total(row)]
            if data_rows and sum(OMISSION in row for row in data_rows) * 2 > len(data_rows):
                sparse_tables[index - 1] = following
    while at < len(lines):
        line = lines[at]
        if at in sparse_tables:
            kept.append('此表数字未能核验，已省略\n')
            at = sparse_tables[at]
            continue
        if at in code_rows:
            # Keep fence/code formatting verbatim. Unmatched numbers still
            # follow the existing source check; this is not an evidence bypass.
            if OMISSION not in line: kept.append(line)
            at += 1
            continue
        item = re.match(r'^(\s*)(?:[-+*]|[0-9]+[.)、])[ \t]+', line)
        if item:
            # A wrapped/nested list is one item through its indented continuation.
            end, indent = at + 1, len(item[1])
            while end < len(lines):
                following = lines[end]
                if not following.strip():
                    # Blank lines belong only when followed by a continuation.
                    next_line = end + 1
                    while next_line < len(lines) and not lines[next_line].strip(): next_line += 1
                    if next_line == len(lines) or len(lines[next_line]) - len(lines[next_line].lstrip(' \t')) <= indent: break
                elif len(following) - len(following.lstrip(' \t')) <= indent:
                    # CommonMark allows unindented lazy paragraph continuations.
                    # A new block/list/table ends that item instead.
                    if end in table_rows or re.match(r'^[ \t]*(?:#{1,6}[ \t]|>|`{3,}|~{3,}|(?:[-+*]|[0-9]+[.)、])[ \t]+|(?:[-*_][ \t]*){3,}$)', following.rstrip('\r\n')): break
                end += 1
            block = ''.join(lines[at:end])
            if OMISSION not in block: kept.append(block)
            at = end
            continue
        if at in table_rows:
            if OMISSION not in line: kept.append(line)
        else:
            # Commas and enumeration commas are never sentence boundaries.
            retained = ''.join(part for part in re.findall(r'[^。！？；\n]*[。！？；\n]|[^。！？；\n]+$', line)
                               if OMISSION not in part)
            if retained != line:
                retained = re.sub(r'[，、,]+([ \t]*(?:\ufdd2[^\ufdd3]\ufdd3)?[ \t]*)(?=\r?\n|$)', r'\1', retained)
            kept.append(retained)
        at += 1
    text = ''.join(kept)
    for index in range(0, len(bold), 2):
        pair = bold[index:index + 2]
        replacement = '**' if len(pair) == 2 and all(marker in text for marker in pair) else ''
        for marker in pair: text = text.replace(marker, replacement)
    return text.strip()


def numeric(value):
    if isinstance(value, bool) or value is None or not isinstance(value, (str, int, float, Decimal)):
        return None
    text = str(value)
    if len(text) > 4096 and not isinstance(value, Decimal): return None
    try:
        n = Decimal(text)
        return n if n.is_finite() and abs(n.adjusted()) <= 2000 else None
    except decimal.DecimalException:
        return None


def rounded(value, places, scale):
    with localcontext() as ctx:
        ctx.prec = max(80, len(value.as_tuple().digits) + abs(value.adjusted()) + places + 32)
        return (value / scale).quantize(Decimal(1).scaleb(-places), rounding=decimal.ROUND_HALF_UP)


class NumericSources:
    def __init__(self, rows):
        self.values, self.ordered, self.checked = set(), None, 0
        self.omitted_types = dict.fromkeys(('amount', 'percentage', 'count', 'other'), 0)
        self.add(rows)

    def add(self, value):
        if isinstance(value, dict):
            for item in value.values(): self.add(item)
        elif isinstance(value, (list, tuple)):
            for item in value: self.add(item)
        elif (n := numeric(value)) is not None:
            self.values.add(n)
        elif isinstance(value, str) and (match := NUMBER.fullmatch(value.strip())):
            self.add_match(match)
        self.ordered = None

    def add_match(self, match):
        n = numeric(match['value'].replace(',', ''))
        if n is None: return
        suffix = (match['suffix'] or '').strip()
        scale = Decimal('0.01') if suffix in ('%', '％') else SCALES.get(suffix.removesuffix('元'), Decimal(1))
        with localcontext() as ctx:
            ctx.prec = max(80, len(n.as_tuple().digits) + 32)
            self.values.add(n * scale)
        self.ordered = None

    def add_output(self, text):
        if isinstance(text, str):
            for match in NUMBER.finditer(text): self.add_match(match)

    def matches(self, match):
        text = match['value'].replace(',', '')
        n = numeric(text)
        if n is None: return False
        places = len(text.partition('.')[2])
        suffix = (match['suffix'] or '').strip()
        scale = Decimal('0.01') if suffix in ('%', '％') else SCALES.get(suffix.removesuffix('元'), Decimal(1))
        if self.ordered is None: self.ordered = sorted(self.values)
        with localcontext() as ctx:
            ctx.prec = max(80, len(n.as_tuple().digits) + 32)
            center = n * scale
        at = bisect_left(self.ordered, center)
        # Rounding is monotonic: only the nearest values on either side of the
        # displayed center can round to it. No O(values * formats) cache.
        return any(rounded(value, places, scale) == n
                   for value in self.ordered[max(0, at-1):at+1])



def replace_unmatched(text, sources, resources=()):
    """Mark unmatched formatted numbers for clause omission."""
    # Dates and protocol references are metadata. Resource strings have already
    # passed the caller's URL allowlist and must not be rewritten bytewise.
    protected = [(m.start(), m.end()) for m in DATE_OR_REFERENCE.finditer(text)]
    for resource in resources:
        start = 0
        while resource and (at := text.find(resource, start)) >= 0:
            protected.append((at, at + len(resource)))
            start = at + len(resource)
    unmatched = 0
    def replace(match):
        nonlocal unmatched
        if any(match.start() < end and match.end() > start for start, end in protected): return match[0]
        # Small unformatted integers commonly describe list sizes/ranks. Keep
        # currency, scale, percentage, decimal and grouped formats in scope.
        before, after = match.start() - 1, match.end()
        while before >= 0 and text[before] in ' \t': before -= 1
        while after < len(text) and text[after] in ' \t': after += 1
        currency = (before >= 0 and unicodedata.category(text[before]) == 'Sc'
                    or after < len(text) and unicodedata.category(text[after]) == 'Sc')
        if not currency and not (match['suffix'] or '').strip() and re.fullmatch(r'[+-]?[0-9]+', match['value']):
            value = numeric(match['value'])
            if value is not None and abs(value) < 100: return match[0]
        sources.checked += 1
        if match['value'] is not None and sources.matches(match): return match[0]
        unmatched += 1
        suffix = (match['suffix'] or '').strip()
        if suffix in ('%', '％'): kind = 'percentage'
        elif currency or suffix.endswith('元') or (suffix in ('万', '亿') and not re.match(r'[ \t]*[笔单人户]', text[match.end():])): kind = 'amount'
        elif re.match(r'[ \t]*(?:笔|单)(?![A-Za-z])', text[match.end():]): kind = 'count'
        else: kind = 'other'
        sources.omitted_types[kind] += 1
        return OMISSION
    return NUMBER.sub(replace, text), unmatched
