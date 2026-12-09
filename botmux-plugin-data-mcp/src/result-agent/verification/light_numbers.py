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
    """Drop clauses containing unavailable numbers, never edit letters/units."""
    if OMISSION not in text: return text
    # Artifact references are separate display nodes, not numeric claims.
    if preserved:
        pattern = '(' + '|'.join(re.escape(node) for node in preserved) + ')'
        return ''.join(part if part in preserved else remove_omissions(part)
                       for part in re.split(pattern, text))
    paragraphs = []
    for paragraph in re.split(r'\n[ \t]*\n', text):
        kept, start, depth = [], 0, 0
        for at, char in enumerate(paragraph):
            if char in '(（': depth += 1
            elif char in ')）': depth = max(0, depth - 1)
            # Keep a parenthesized phrase together, so dropping one clause
            # cannot leave a dangling closing bracket in another clause.
            if char == '\n' or (char in '，；、。' and not depth):
                clause = paragraph[start:at + 1]
                if OMISSION not in clause: kept.append(clause)
                start = at + 1
                if char == '\n': depth = 0
        tail = paragraph[start:]
        if OMISSION not in tail: kept.append(tail)
        retained = ''.join(kept).rstrip()
        if retained.endswith(('，', '；', '、')):
            retained = retained[:-1] + ('。' if paragraph.rstrip().endswith('。') else '')
        if retained.strip(): paragraphs.append(retained)
    return '\n\n'.join(paragraphs)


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
        return OMISSION
    return NUMBER.sub(replace, text), unmatched
