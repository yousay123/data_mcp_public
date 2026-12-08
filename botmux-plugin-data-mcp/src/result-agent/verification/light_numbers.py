"""Task-local numeric-source matching, deliberately without sentence semantics.

Only explicit numeric formats are checked. A match is evidence of a value's
presence, never proof of its label, unit, date, scope or interpretation.
"""
from bisect import bisect_left
import decimal
import re
from decimal import Decimal, localcontext

NUMBER = re.compile(
    r'(?<![0-9_.])(?P<value>[+-]?(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+\.[0-9]+|[0-9]+(?=[ \t]*[%％元万亿])))'
    r'(?P<suffix>[ \t]*(?:[KM万亿](?:元)?|[%％]|元))?(?![0-9.eE])')
DATE_OR_REFERENCE = re.compile(
    r'(?<![0-9])[0-9]{4}[-/.][0-9]{1,2}[-/.][0-9]{1,2}(?![0-9])'
    r'|\{\{(?:fact|table|chart):[a-zA-Z][a-zA-Z0-9_]{0,63}\}\}')
SCALES = {'K': Decimal(1000), 'M': Decimal(1000000), '万': Decimal(10000), '亿': Decimal(100000000)}
OMISSION = '\ufdd0numeric_omission\ufdd1'
FORMAT_OR_MARKER = re.compile(r'（未核验）|\(未核验\)|' + NUMBER.pattern)


def remove_omissions(text):
    """Remove only omitted numeric slots and their now-empty local wrappers."""
    marker = re.escape(OMISSION)
    empty = marker + r'(?:[ \t]*(?:[,，、;；][ \t]*)?' + marker + r')*'
    previous = None
    while text != previous:
        previous = text
        text = re.sub(marker + r'[ \t]*(?:[%％]|[万亿KM](?:元)?|元)', OMISSION, text)
        text = re.sub(r'([(（]+)[ \t]*' + empty + r'[ \t]*([)）]+)',
                      lambda m: m[1][:-min(len(m[1]), len(m[2]))] + OMISSION
                      + m[2][min(len(m[1]), len(m[2])):], text)
        text = re.sub(r'(\*\*|__|\*|_)[ \t]*' + empty + r'[ \t]*\1', OMISSION, text)
    def drop(match):
        left = text[match.start()-1:match.start()] if match.start() else ''
        right = text[match.end():match.end()+1]
        # Keep English words apart; do not consume paragraph breaks.
        return ' ' if match[0] != OMISSION and left.isascii() and left.isalnum() and right.isascii() and right.isalnum() else ''
    return re.sub(r'[ \t]*' + marker + r'[ \t]*', drop, text)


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
        self.ordered = None

    def matches(self, match):
        text = match['value'].replace(',', '')
        n = numeric(text)
        if n is None: return False
        places = len(text.partition('.')[2])
        suffix = (match['suffix'] or '').strip()
        scale = SCALES.get(suffix.removesuffix('元'), Decimal(1))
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
    """Mark unmatched formatted numbers for local omission, retaining prose."""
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
        sources.checked += 1
        if match['value'] is not None and sources.matches(match): return match[0]
        unmatched += 1
        return OMISSION
    return FORMAT_OR_MARKER.sub(replace, text), unmatched
