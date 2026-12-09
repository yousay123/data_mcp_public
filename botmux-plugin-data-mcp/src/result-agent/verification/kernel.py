"""Trusted, task-local quantitative evaluation. No model code, SQL, imports or paths.

The caller supplies an immutable source and a declarative candidate over stdin.
Expressions are data; this module never evals/execs them. Labels are derived from
operators and source column names, rather than model-authored metric titles.
"""
import datetime
import decimal
import hashlib
import json
import math
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from decimal import Decimal, localcontext

POLICY = 'quantitative-v1'
MAX_NODES = 4096
MAX_TEXT = 50000
MAX_CELLS = 50000
NUMERIC_NOTICE = '数字轻检查只核对数值来源或程序计算，不证明用法正确'
OMISSION_NOTICE = '部分数字未能核验，已省略'
AUDIT_OPERATIONS = frozenset('source filter select aggregate sort limit and or eq ne gt ge lt le is_null not_null sum count count_distinct min max mean stddev range argmin argmax value add subtract multiply divide percent field weekday literal'.split())


def definition_operations(definition):
    """Inspect expression structure only; never inspect literals or format data."""
    pending = [definition.get(key) for key in ('expression', 'input')] if isinstance(definition, dict) else []
    operations = set()
    while pending:
        node = pending.pop()
        if type(node) in (int, float, Decimal):
            operations.add('literal')
        if not isinstance(node, dict):
            continue
        if 'op' in node:
            op = node['op']
            operations.add(op if isinstance(op, str) and op in AUDIT_OPERATIONS else 'unknown')
        pending.extend(node.get(key) for key in ('input', 'left', 'right', 'condition'))
        if isinstance(node.get('conditions'), list):
            pending.extend(node['conditions'])
        if isinstance(node.get('columns'), dict):
            pending.extend(node['columns'].values())
    return sorted(operations)


def source_audit(kinds, entries):
    entries = list(dict.fromkeys(entries))
    digest = hashlib.sha256(json.dumps(entries, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
    return {'kinds': sorted(set(kinds)), 'count': len(entries), 'hash': digest}

class Invalid(ValueError):
    pass

@dataclass
class Value:
    value: object
    label: str
    unit: str = ''
    text: bool = False
    shown_unit: str = None
    places: int = None
    scopes: tuple = ()

@dataclass
class Table:
    rows: list
    labels: dict
    units: dict
    scope: str = '本次查询返回范围'
    numeric: set = field(default_factory=set)
    kinds: dict = field(default_factory=dict)
    places: dict = field(default_factory=dict)
    filters: tuple = ()


def require(ok):
    if not ok:
        raise Invalid('unsupported_expression')


def number(value):
    require(not isinstance(value, bool) and isinstance(value, (int, float, str, Decimal)))
    text = str(value)
    # JSON numeric tokens and source strings are bounded at ingress. Internal
    # Decimal results may contain a long recurring expansion, not a new input.
    require(isinstance(value, Decimal) or len(text) <= 4096)
    try:
        n = Decimal(text)
    except decimal.InvalidOperation:
        raise Invalid('non_numeric')
    require(n.is_finite() and abs(n.adjusted()) <= 2000)
    return n


def arithmetic_precision(values, multiply=False):
    """Size work from actual operands, never narrative/JSON request length."""
    if multiply:
        digits = sum(len(v.as_tuple().digits) for v in values)
    else:
        digits = max(v.adjusted() + 1 for v in values) - min(v.as_tuple().exponent for v in values)
        digits += len(str(len(values)))
    precision = max(80, digits + 32)
    require(precision <= 100000)
    return precision


def sum_numbers(values):
    with localcontext() as ctx:
        ctx.prec = arithmetic_precision(values)
        return sum(values, Decimal(0))


def quotient(x, y, percent=False):
    require(y != 0)
    with localcontext() as ctx:
        # Preserve operand precision and enough absolute places for display.
        # A nonterminating quotient has a bounded, operand-owned precision.
        ctx.prec = max(arithmetic_precision([x, y]), arithmetic_precision([x, y], True))
        return (x / y) * (100 if percent else 1)


def standard_deviation(values, sample=False):
    # Two-pass Decimal variance avoids float conversion and cancellation from
    # subtracting E[x]^2 from E[x^2], including large offsets with small spread.
    require(len(values) >= 2)
    precision = 2 * arithmetic_precision(values)
    require(precision <= 100000)
    with localcontext() as ctx:
        ctx.prec = precision
        mean = sum(values, Decimal(0)) / Decimal(len(values))
        squared = sum(((value - mean) * (value - mean) for value in values), Decimal(0))
        variance = squared / Decimal(len(values) - (1 if sample else 0))
        return variance.sqrt()


def clean(value):
    """Protect table structure and source tokens without escaping underscores/stars."""
    s = str(value).replace('\n', ' ').replace('\r', ' ')
    for char in '\\`{}[]<>|!#':
        s = s.replace(char, '\\' + char)
    return s


def plain(value):
    if value is None:
        return '空值'
    if isinstance(value, Decimal):
        # Explicit source precision is retained. Never abbreviate by guessing units.
        return format(value, 'f')
    if isinstance(value, bool):
        return '是' if value else '否'
    return str(value)


def same(a, b):
    # No coercion of string identifiers (001 vs 1) or dimension types.
    return type(a) == type(b) and a == b


def literal_kind(value):
    if isinstance(value, bool): return 'boolean'
    if isinstance(value, (int, float, Decimal)): return 'number'
    if isinstance(value, str): return 'string'
    return 'unsupported'


def safe_id(value):
    require(isinstance(value, str) and re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_]{0,63}', value))
    return value


def sql_family(type_name):
    if not isinstance(type_name, str): return ''
    text = type_name.strip()
    while True:
        wrapper = re.fullmatch(r'(?:Nullable|LowCardinality)\((.*)\)', text, re.I)
        if not wrapper: break
        text = wrapper[1].strip()
    if re.fullmatch(r'U?Int(?:8|16|32|64|128|256)|TINYINT|SMALLINT|INT|INTEGER|BIGINT|HUGEINT', text, re.I): return 'integer'
    if re.fullmatch(r'Float(?:32|64)|BFloat16|Decimal(?:32|64|128|256)?\([^)]*\)|NUMERIC(?:\([^)]*\))?|NUMBER(?:\([^)]*\))?|REAL|FLOAT|DOUBLE(?: PRECISION)?', text, re.I): return 'decimal'
    return ''


class Engine:
    def __init__(self, envelope):
        rows = envelope['rows']
        columns = envelope['manifest']['columns']
        names = [c if isinstance(c, str) else c['name'] for c in columns]
        require(len(names) == len(set(names)) and all(isinstance(x, str) for x in names))
        require(isinstance(rows, list) and all(isinstance(r, dict) for r in rows))
        # SQL representation is used for reading values, never as an arithmetic
        # compatibility gate. No unit-family or business quantity inference.
        declared = {c['name']: c.get('type','') for c in columns if isinstance(c, dict)}
        context = envelope['manifest'].get('context') or envelope.get('result_context') or {}
        for c in context.get('returned_columns', []):
            if isinstance(c, dict) and c.get('name') in names and not declared.get(c['name']) and c.get('type'):
                declared[c['name']] = c['type']
        numeric = {k for k,t in declared.items() if sql_family(t)}
        units = {k: '' for k in names}
        self.text_columns = {k for k,t in declared.items() if re.search(r'String|VARCHAR|TEXT|CHAR|Date', str(t), re.I)}
        self.source_places = {k: min(12, int(match[1])) for k,t in declared.items() if (match := re.search(r'(?:Decimal(?:32|64|128|256)?|NUMERIC)\(\s*(?:\d+\s*,\s*)?(\d+)\s*\)', str(t), re.I))}
        kinds = {}
        for k in names:
            t = declared.get(k, '')
            if k in numeric: kinds[k] = {'number'}
            elif isinstance(t, str) and re.fullmatch(r'(?:Nullable\(|LowCardinality\()*(?:String|FixedString\(\d+\)|VARCHAR(?:\(\d+\))?|TEXT|CHAR(?:\(\d+\))?|Date|Date32|DateTime(?:64)?(?:\([^)]*\))?)\)*', t.strip(), re.I): kinds[k] = {'string'}
            elif isinstance(t, str) and re.fullmatch(r'(?:Nullable\()*(?:Bool|Boolean)\)*', t.strip(), re.I): kinds[k] = {'boolean'}
            else: kinds[k] = {literal_kind(r[k]) for r in rows if r.get(k) is not None}
        manifest = envelope['manifest']
        self.incomplete = any(manifest.get(k) is True for k in ('truncated', 'truncation_uncertain', 'user_limit_reached'))
        self.incomplete |= isinstance(manifest.get('rows_before_limit_at_least'), int) and manifest['rows_before_limit_at_least'] > len(rows)
        self.incomplete |= isinstance(manifest.get('row_count'), int) and manifest['row_count'] != len(rows)
        scope = '结果不完整或完整性未确认，仅计算已返回行，不能代表全量' if self.incomplete else '本次查询返回范围'
        self.source = Table([{k: r.get(k) for k in names} for r in rows],
                            {k: k for k in names}, units, scope, numeric, kinds)
        self.nodes = 0

    def table(self, expr):
        require(isinstance(expr, dict))
        self.nodes += 1
        require(self.nodes <= MAX_NODES)
        op = expr.get('op')
        if op == 'source':
            require(set(expr) == {'op'})
            return self.source
        allowed = {'filter': {'op','input','condition'}, 'select': {'op','input','columns'}, 'aggregate': {'op','input','group_by','columns'}, 'sort': {'op','input','by'}, 'limit': {'op','input','count'}}
        require(op in allowed and set(expr) <= allowed[op])
        parent = self.table(expr['input'])
        if op == 'filter':
            cond = expr['condition']
            # Predicate is independently applied; its precise meaning is kept
            # on all resulting facts/tables rather than called "all data".
            scope = parent.scope + '，筛选：' + self.describe_predicate(cond, parent)
            return Table([r for r in parent.rows if self.predicate(cond, r, parent)], parent.labels, parent.units, scope, parent.numeric, parent.kinds, parent.places, parent.filters + (self.describe_predicate(cond, parent),))
        if op == 'select':
            definitions = expr['columns']
            require(isinstance(definitions, dict) and definitions)
            definitions = {key: self.normalize_scalar(value) for key, value in definitions.items()}
            labels, units = {}, {}
            rows = []
            for key, val in definitions.items():
                safe_id(key)
                label, unit = self.scalar_metadata(val, parent)
                labels[key], units[key] = label, unit
            for row in parent.rows:
                rows.append({key: self.scalar(val, row, parent).value for key, val in definitions.items()})
            numeric = {k for k,e in definitions.items() if e.get('op') not in ('weekday','field') or e.get('op')=='field' and e.get('column') in parent.numeric}
            return Table(rows, labels, units, parent.scope, numeric, {k: parent.kinds.get(e.get('column'), set()) if e.get('op') == 'field' else {'string'} if e.get('op') == 'weekday' else {'number'} for k,e in definitions.items()},
                         {k:places for k,e in definitions.items() if (places := self.scalar_places(e, parent)) is not None}, parent.filters)
        if op == 'aggregate':
            groups = expr.get('group_by', [])
            definitions = expr['columns']
            require(isinstance(groups, list) and len(groups) == len(set(groups)))
            require(all(g in parent.labels for g in groups) and isinstance(definitions, dict) and definitions)
            require(not set(groups) & set(definitions))
            buckets = {}
            for row in parent.rows:
                key = tuple(('numeric', number(row[g])) if g in parent.numeric and row[g] is not None else ('typed',json.dumps(row[g], ensure_ascii=False, default=plain, sort_keys=True)) for g in groups)
                buckets.setdefault(key, []).append(row)
            if not groups and not buckets:
                buckets[()] = []
            labels = {g: parent.labels[g] for g in groups}
            units = {g: parent.units[g] for g in groups}
            for key, definition in definitions.items():
                safe_id(key)
                label, unit = self.aggregate_metadata(definition, parent)
                labels[key], units[key] = label, unit
            rows = []
            for bucket in buckets.values():
                result = {g: bucket[0][g] for g in groups}
                for key, definition in definitions.items():
                    result[key] = self.aggregate(definition, Table(bucket, parent.labels, parent.units, parent.scope, parent.numeric, parent.kinds, parent.places, parent.filters)).value
                rows.append(result)
            computed_numeric = {k for k,d in definitions.items() if d['op'] in ('sum','count','count_distinct','mean','stddev')
                                or d.get('column') in parent.numeric or rows and all(r[k] is None or isinstance(r[k], (int,float,Decimal)) for r in rows)}
            kinds = {k: parent.kinds.get(k, set()) for k in groups}
            kinds.update({k: {'number'} if k in computed_numeric else {literal_kind(r[k]) for r in rows if r[k] is not None}
                          or parent.kinds.get(d.get('column'), set()) for k,d in definitions.items()})
            return Table(rows, labels, units, parent.scope + ('，按 ' + '、'.join(parent.labels[g] for g in groups) + ' 分组' if groups else ''),
                         {k for k in groups if k in parent.numeric} | computed_numeric, kinds,
                         {**{k:parent.places[k] for k in groups if k in parent.places},
                          **{k:max(2, parent.places.get(d.get('column'), self.source_places.get(d.get('column'), 2))) if d['op'] in ('mean', 'stddev') else parent.places[d['column']]
                             for k,d in definitions.items() if d['op'] in ('mean', 'stddev') or d.get('column') in parent.places}}, parent.filters)
        if op == 'sort':
            cols = expr['by']
            require(isinstance(cols, list) and cols)
            rows = list(parent.rows)
            for item in reversed(cols):
                col = item['column']
                require(set(item) <= {'column','descending','numeric'} and col in parent.labels and type(item.get('descending', False)) is bool and type(item.get('numeric',False)) is bool)
                # Keep nulls last in either direction; mixed-type dimensions are
                # unsupported rather than coerced into misleading order.
                present = [r for r in rows if r[col] is not None]
                empty = [r for r in rows if r[col] is None]
                numeric = col in parent.numeric or item.get('numeric') is True and parent.kinds.get(col) != {'string'}
                rows = sorted(present, key=lambda r: number(r[col]) if numeric else r[col], reverse=item.get('descending', False)) + empty
            scope=parent.scope+'，排序：'+'、'.join(parent.labels[i['column']]+(' 按数值' if i['column'] in parent.numeric or i.get('numeric') and parent.kinds.get(i['column']) != {'string'} else ' 按原始值')+(' 降序' if i.get('descending') else ' 升序') for i in cols)
            return Table(rows, parent.labels, parent.units, scope, parent.numeric, parent.kinds, parent.places, parent.filters)
        if op == 'limit':
            n = expr['count']
            require(type(n) is int and 0 < n <= MAX_CELLS)
            return Table(parent.rows[:n], parent.labels, parent.units, parent.scope + f'，取当前顺序前 {n} 行', parent.numeric, parent.kinds, parent.places, parent.filters)
        raise Invalid('unsupported_relation')

    def describe_predicate(self, e, table):
        require(isinstance(e, dict))
        op = e.get('op')
        require(set(e) <= ({'op','conditions'} if op in ('and','or') else {'op','column','value','numeric'}))
        require(type(e.get('numeric', False)) is bool)
        if op in ('and', 'or'):
            require(isinstance(e['conditions'], list) and e['conditions'])
            return '(' + (' 且 ' if op == 'and' else ' 或 ').join(self.describe_predicate(c, table) for c in e['conditions']) + ')'
        require(op in ('eq', 'ne', 'gt', 'ge', 'lt', 'le', 'is_null', 'not_null'))
        col = e['column']
        require(col in table.labels)
        symbol = {'eq': '=', 'ne': '≠', 'gt': '>', 'ge': '≥', 'lt': '<', 'le': '≤', 'is_null': '为空', 'not_null': '不为空'}[op]
        if op in ('is_null','not_null'): return table.labels[col]+' '+symbol
        numeric=col in table.numeric or e.get('numeric') is True and table.kinds.get(col) != {'string'}
        if numeric: number(e['value'])
        literal=plain(e['value']) if numeric else json.dumps(e['value'],ensure_ascii=False,default=plain)
        return table.labels[col]+' '+symbol+' '+literal+('（按数值）' if numeric else '（按原始类型）')

    def predicate(self, e, row, table):
        op = e['op']
        if op in ('and', 'or'):
            values = [self.predicate(c, row, table) for c in e['conditions']]
            return all(values) if op == 'and' else any(values)
        a = row[e['column']]
        if op == 'is_null': return a is None
        if op == 'not_null': return a is not None
        b = e['value']
        if (e['column'] in table.numeric or e.get('numeric') is True and table.kinds.get(e['column']) != {'string'}) and a is not None and b is not None:
            a, b = number(a), number(b)
        if a is None or b is None: return False
        if op == 'eq': return same(a, b)
        if op == 'ne': return not same(a, b)
        # Numeric comparisons require an explicit numeric predicate. String
        # comparisons retain lexicographic/ISO-date semantics, not guesswork.
        if e['column'] in table.numeric or e.get('numeric') is True and table.kinds.get(e['column']) != {'string'}:
            a, b = number(a), number(b)
        require(type(a) == type(b))
        return {'gt': lambda: a > b, 'ge': lambda: a >= b, 'lt': lambda: a < b, 'le': lambda: a <= b}[op]()

    def aggregate_metadata(self, e, table):
        op = e['op']
        require(set(e) <= ({'op','column','input','dimensions','row'} | ({'sample'} if op == 'stddev' else set())))
        if op == 'stddev': require(type(e.get('sample', False)) is bool)
        require(op in ('sum', 'count', 'count_distinct', 'min', 'max', 'mean', 'stddev', 'range', 'argmin', 'argmax', 'value'))
        if op == 'count': return '返回行数', '行'
        col = e['column']
        require(col in table.labels)
        label = table.labels[col]
        names = {'sum': '合计', 'count_distinct': '去重计数', 'min': '最小值', 'max': '最大值', 'mean': '均值', 'stddev': '样本标准差' if e.get('sample', False) else '总体标准差', 'range': '取值区间', 'argmin': '最小值及对应维度', 'argmax': '最大值及对应维度', 'value': '原值'}
        return label + ' ' + names[op], '个' if op == 'count_distinct' else table.units[col]

    def aggregate(self, e, table):
        label, unit = self.aggregate_metadata(e, table)
        op = e['op']
        if op == 'count': return Value(Decimal(len(table.rows)), label, unit)
        col = e['column']
        if op == 'value':
            index = e.get('row', 0)
            require(type(index) is int and 0 <= index < len(table.rows))
            require('row' in e or len(table.rows) == 1)
            dimensions = e.get('dimensions', [k for k in table.labels if k != col and k not in table.numeric][:3])
            require(isinstance(dimensions, list) and len(dimensions) == len(set(dimensions)) and all(k in table.labels and k != col for k in dimensions))
            context = '、'.join(table.labels[k] + '=' + plain(table.rows[index][k]) for k in dimensions)
            return Value(table.rows[index][col], (context + ' · ' if context else f'第 {index+1} 行 ') + label, unit, col not in table.numeric,
                         places=table.places.get(col), scopes=(table.scope + f'，当前顺序第 {index+1} 行',))
        raw = [r[col] for r in table.rows if r[col] is not None]
        if op == 'count_distinct':
            return Value(Decimal(len(set(number(v) if col in table.numeric else json.dumps(v, default=plain, ensure_ascii=False, sort_keys=True) for v in raw))), label, unit)
        require(raw)  # Empty sum is not silently represented as a known zero.
        text_values = False
        if col not in table.numeric and table.kinds.get(col) == {'string'} and op in ('min', 'max', 'range'):
            text_values = col in self.text_columns
            if not text_values:
                try: [number(v) for v in raw]
                except (Invalid, decimal.DecimalException): text_values = True
        values = raw if text_values else [number(v) for v in raw]
        if op == 'sum': value = sum_numbers(values)
        elif op == 'mean': value = quotient(sum_numbers(values), Decimal(len(values)))
        elif op == 'stddev': value = standard_deviation(values, e.get('sample', False))
        elif op == 'min': value = min(values)
        elif op == 'max': value = max(values)
        elif op == 'range': value = [min(values), max(values)]
        else:
            dimensions = e['dimensions']
            require(isinstance(dimensions, list) and dimensions and all(k in table.labels for k in dimensions))
            target = min(values) if op == 'argmin' else max(values)
            matches = [{table.labels[k]: r[k] for k in dimensions} for r in table.rows if r[col] is not None and number(r[col]) == target]
            value = {'value': target, 'dimensions': matches}
        if len(raw) != len(table.rows): label += '（忽略空值）'
        return Value(value, label, unit, text_values, places=max(2, table.places.get(col, self.source_places.get(col, 2))) if op in ('mean', 'stddev') else table.places.get(col))

    def normalize_scalar(self, e):
        # JSON numeric literals only; booleans and strings are not constants.
        if type(e) in (int, float, Decimal):
            return {'op': 'literal', 'value': number(e)}
        require(isinstance(e, dict))
        if e.get('op') in ('add', 'subtract', 'multiply', 'divide', 'percent'):
            require(set(e) == {'op', 'left', 'right'})
            return {**e, 'left': self.normalize_scalar(e['left']), 'right': self.normalize_scalar(e['right'])}
        return e

    def scalar_places(self, e, table):
        if e['op'] == 'literal': return None
        if e['op'] == 'field': return table.places.get(e['column'])
        if e['op'] == 'weekday': return None
        if e['op'] in ('divide','percent'): return 2
        places = [self.scalar_places(e[key], table) for key in ('left','right')]
        return max(p for p in places if p is not None) if any(p is not None for p in places) else None

    def scalar_metadata(self, e, table):
        require(isinstance(e, dict))
        if e.get('op') == 'literal':
            require(set(e) == {'op', 'value'} and type(e['value']) in (int, float, Decimal))
            return plain(number(e['value'])), ''
        require(set(e) <= ({'op','column'} if e.get('op') in ('field','weekday') else {'op','left','right'}))
        if e.get('op') == 'field':
            col = e['column']
            require(col in table.labels)
            return table.labels[col], table.units[col]
        # A dummy row validates column references without inventing values.
        if e.get('op') == 'weekday':
            col = e['column']; require(col in table.labels)
            return table.labels[col] + ' 星期', ''
        op = e.get('op')
        require(op in ('add', 'subtract', 'multiply', 'divide', 'percent'))
        a, au = self.scalar_metadata(e['left'], table)
        b, bu = self.scalar_metadata(e['right'], table)
        return self.binary_metadata(op, a, au, b, bu)

    def binary_metadata(self, op, a, au, b, bu):
        name = {'add': '加', 'subtract': '减', 'multiply': '乘', 'divide': '比值', 'percent': '比值'}[op]
        return '(' + a + ' ' + name + ' ' + b + ')', '%' if op == 'percent' else ''

    def binary(self, op, a, b):
        label, unit = self.binary_metadata(op, a.label, a.unit, b.label, b.unit)
        x, y = number(a.value), number(b.value)
        if op in ('divide', 'percent'): require(y != 0)
        if op in ('divide', 'percent'):
            value = quotient(x, y, op == 'percent')
        else:
            with localcontext() as ctx:
                ctx.prec = arithmetic_precision([x, y], op == 'multiply')
                value = {'add': lambda: x+y, 'subtract': lambda: x-y, 'multiply': lambda: x*y}[op]()
        places = 2 if op in ('divide','percent') else max(v for v in [a.places,b.places] if v is not None) if a.places is not None or b.places is not None else None
        scopes = a.scopes if a.scopes == b.scopes else tuple('左项：' + scope for scope in a.scopes) + tuple('右项：' + scope for scope in b.scopes)
        return Value(value, label, unit,  places=places, scopes=scopes)

    def scalar(self, e, row, table):
        if e['op'] == 'literal': return Value(number(e['value']), plain(e['value']))
        if e['op'] == 'field':
            col = e['column']; require(col in table.labels)
            return Value(row[col], table.labels[col], table.units[col], col not in table.numeric and table.kinds.get(col) == {'string'}, places=table.places.get(col))
        if e['op'] == 'weekday':
            col = e['column']; require(col in table.labels)
            day = datetime.date.fromisoformat(row[col])
            return Value('星期' + '一二三四五六日'[day.weekday()], table.labels[col] + ' 星期')
        return self.binary(e['op'], self.scalar(e['left'], row, table), self.scalar(e['right'], row, table))

    def fact(self, e, context=None):
        require(isinstance(e, dict))
        op = e.get('op')
        if op in ('add', 'subtract', 'multiply', 'divide', 'percent'):
            require(set(e) == {'op','left','right'})
            # The left branch always resolves through fact, so every accepted
            # expression still reaches a data aggregate/value, never constants
            # alone. Only a direct right numeric operand gets this exception.
            left = self.fact(e['left'], context)
            if type(e['right']) in (int, float, Decimal):
                require(op in ('multiply', 'divide', 'percent'))
                constant = number(e['right'])
                require(constant == constant.to_integral_value())
                right = Value(constant, plain(constant))
            else:
                right = self.fact(e['right'], context)
            return self.binary(op, left, right)
        if op == 'aggregate':
            table = self.table(e)
            require(len(table.rows) == 1 and len(table.labels) == 1)
            e = {'op': 'value', 'column': next(iter(table.labels))}
        elif op == 'field':
            require(set(e) == {'op', 'column'} and context is not None and len(context.rows) == 1)
            table = context
            e = {'op': 'value', 'column': e['column']}
        else:
            table = self.table(e['input'])
        val = self.aggregate(e, table)
        qualifier = '、'.join(table.filters).replace('（按原始类型）','').replace('（按数值）','')
        return Value(val.value, (qualifier + ' · ' if qualifier else '') + val.label, val.unit, val.text, None, val.places, val.scopes or (table.scope,))


def display(val, formatting=None):
    formatting = formatting or {}
    require(set(formatting) <= {'places', 'scale'})
    places = formatting.get('places')
    scale = formatting.get('scale', 'raw')
    require(scale in ('raw', 'K', 'M', '万', '亿'))
    require(places is None or type(places) is int and 0 <= places <= 12)
    if scale in ('万', '亿'): places = min(2, places) if places is not None else 2
    n = number(val)
    with localcontext() as ctx:
        ctx.prec = max(arithmetic_precision([n]), n.adjusted() + 1 + (places or 0) + 32)
        if scale != 'raw': n /= {'K': Decimal(1000), 'M': Decimal(1000000), '万': Decimal(10000), '亿': Decimal(100000000)}[scale]
        if places is not None: n = n.quantize(Decimal(1).scaleb(-places), rounding=decimal.ROUND_HALF_UP)
    return format(n, ',f') + (scale if scale != 'raw' else '')


def render_fact(value, formatting):
    formatting = dict(formatting or {})
    if formatting.get('places') is None and value.places is not None: formatting['places'] = value.places
    v = value.value
    if v is None:
        rendered = '空值'
    elif value.text:
        rendered = ' ～ '.join(clean(plain(x)) for x in v) if isinstance(v, list) else clean(plain(v))
    elif isinstance(v, dict):
        dims = '；'.join('、'.join(clean(plain(x)) for x in r.values()) for r in v['dimensions'])
        rendered = display(v['value'], formatting) + ('（并列：' if len(v['dimensions']) > 1 else '（') + dims + '）'
    elif isinstance(v, list): rendered = ' ～ '.join(display(x, formatting) for x in v)
    else: rendered = display(v, formatting)
    # Inline placeholders supply a value, not an expression label or an
    # inferred business unit. Count nouns belong to the surrounding prose.
    return rendered + ('%' if value.unit == '%' else '')


def render_table(table, columns=None, formatting=None, *, max_chars=MAX_TEXT, include_scope=True, stats=None):
    columns = columns or list(table.labels)
    require(isinstance(columns, list) and columns and len(columns) == len(set(columns)) and all(c in table.labels for c in columns))
    formatting = formatting or {}
    require(isinstance(formatting, dict) and set(formatting) <= set(columns))
    for settings in formatting.values():
        require(isinstance(settings, dict) and set(settings) <= {'places','scale'})
        require(settings.get('scale','raw') in ('raw','K','M','万','亿'))
        require(settings.get('places') is None or type(settings['places']) is int and 0 <= settings['places'] <= 12)
    def cell(v, col):
        if v is None: return '空值'
        settings = dict(formatting.get(col, {}))
        if settings.get('places') is None and col in table.places: settings['places'] = table.places[col]
        return clean(display(v, settings)) if col in table.numeric else clean(plain(v))
    # Validate requested typed cells inside the definition's error boundary,
    # including rows later omitted by presentation capacity.
    for col in columns:
        if col in table.numeric:
            for row in table.rows:
                if row[col] is not None: number(row[col])
    def heading(cols):
        headers = [table.labels[k] + ('（' + table.units[k] + '）' if table.units[k] and not table.units[k].startswith('原字段单位：') else '') for k in cols]
        return ('> ' + clean(table.scope) + '\n\n' if include_scope else '') + '| ' + ' | '.join(clean(h) for h in headers) + ' |\n| ' + ' | '.join('---' for _ in cols) + ' |'
    # Reserve room for a truthful omission notice. Never cut an individual cell,
    # row, or Markdown header and never invalidate unrelated prose or facts.
    budget = max(0, max_chars - 160)
    shown_columns = []
    for col in columns:
        if len(heading(shown_columns + [col])) > budget: break
        shown_columns.append(col)
    lines = [heading(shown_columns)] if shown_columns else []
    size, shown = sum(map(len, lines)), 0
    if shown_columns:
        for row in table.rows:
            if (shown + 1) * len(shown_columns) > MAX_CELLS: break
            line = '| ' + ' | '.join(cell(row[c], c) for c in shown_columns) + ' |'
            if size + len(line) + 1 > budget: break
            lines.append(line); size += len(line) + 1; shown += 1
    omitted = shown < len(table.rows) or len(shown_columns) < len(columns)
    if stats is not None: stats.update(omitted=omitted)
    if omitted:
        notice = f'正文容量有限，表格仅展示 {shown} / {len(table.rows)} 行、{len(shown_columns)} / {len(columns)} 列；其余内容未展示，不能从展示部分推断全量。'
        if len(notice) + 2 > max_chars: return '> 表格因正文容量限制未展示。'
        lines += ['', '> ' + notice]
    return '\n'.join(lines)


# Explicit decimal/grouped/percent/currency formats only. This checks numeric
# provenance, not the truth of a sentence, metric, date, currency or conclusion.
from light_numbers import NumericSources, replace_unmatched, remove_omissions, OMISSION
SINGLE_REFERENCE = re.compile(r'(?<!\{)\{(fact|table|chart):([^{}\r\n]{1,256})\}(?!\})')
TOKEN = re.compile(r'\{\{(fact|table|chart):([a-zA-Z][a-zA-Z0-9_]{0,63})\}\}')
REFERENCE = re.compile(r'\{\{(fact|table|chart):([^{}\r\n]{1,256})\}\}')


def narrative_segments(text, resource_urls, split_blocks=()):
    """Conservative sentence boundaries outside Markdown nodes and URLs.

    Keep bracket/parenthesis and code spans intact so punctuation in a link,
    image or fenced block cannot turn a rejected node into accepted fragments.
    This is segmentation only, not a general Markdown or semantic validator.
    """
    start, i, brackets, parentheses, ticks = 0, 0, 0, 0, 0
    emphasis = set()
    while i < len(text):
        resource = next((url for url in resource_urls if text.startswith(url, i)), None)
        if resource:
            i += len(resource); continue
        url = re.match(r'https?://[^\s<>"`\\\])}。；！？]+', text[i:], re.I)
        if url:
            i += len(url[0]); continue
        block = TOKEN.match(text, i)
        if block and (block[1],block[2]) in split_blocks and not (ticks or brackets or parentheses or emphasis):
            if start < i: yield text[start:i]
            yield block[0]
            i = block.end(); start = i
            continue
        char = text[i]
        if char == '\\':
            i += 2; continue
        if char == '`':
            end = i
            while end < len(text) and text[end] == '`': end += 1
            count = end - i
            if not ticks: ticks = count
            elif ticks == count: ticks = 0
            i = end; continue
        if not ticks:
            marker = text[i:i+2]
            if marker in ('**', '__') and not brackets and not parentheses:
                if marker in emphasis: emphasis.remove(marker)
                else:
                    # Strong emphasis cannot span a Markdown paragraph. An
                    # unmatched delimiter falls back to ordinary segmentation,
                    # instead of swallowing every later valid paragraph.
                    end = text.find('\n\n', i+2)
                    tail = text[i+2:end if end >= 0 else len(text)]
                    tail = re.sub(r'(`+).*?\1', '', tail, flags=re.S)
                    if re.search(r'(?<!\\)' + re.escape(marker), tail): emphasis.add(marker)
                i += 2
                continue
            if text[i:i+2] == '\n\n' and not emphasis:
                # Inline Markdown nodes cannot span a paragraph. A malformed
                # node must not swallow a later independent safe paragraph.
                yield text[start:i+1]
                start = i+1
                brackets = parentheses = 0
                i += 1
                continue
            if char == '[': brackets += 1
            elif char == ']': brackets = max(0, brackets - 1)
            elif char == '(': parentheses += 1
            elif char == ')': parentheses = max(0, parentheses - 1)
            boundary = char in '。！？?；;' or char == '!' and text[i:i+2] != '!['
            ordered_prefix = char == '.' and re.fullmatch(r'[ \t]*\d{1,4}', text[text.rfind('\n', 0, i)+1:i])
            boundary |= char == '.' and i+1 < len(text) and text[i+1].isspace() and not ordered_prefix
            boundary |= char == '\n'
            if boundary and not brackets and not parentheses and not emphasis:
                yield text[start:i+1]
                start = i+1
        i += 1
    if start < len(text): yield text[start:]


def evaluate_candidate(envelope, candidate, partial=False, resource_urls=()):
    require(isinstance(candidate, dict) and candidate.get('schema_version') == 1)
    require(set(candidate) <= {'schema_version', 'markdown', 'facts', 'tables', 'charts'})
    text = candidate.get('markdown')
    require(isinstance(text, str) and bool(text.strip()) and len(text) <= MAX_TEXT)
    text = SINGLE_REFERENCE.sub(lambda m: '{{' + m[1] + ':' + m[2] + '}}', text)
    engine = Engine(envelope)
    values, errors, tables, charts, scopes, fact_suffixes = {}, [], {}, [], {}, {}
    numeric_sources = NumericSources(engine.source.rows)
    for kind, definitions in [('fact', candidate.get('facts', {})), ('table', candidate.get('tables', {})), ('chart', candidate.get('charts', {}))]:
        require(isinstance(definitions, dict) and len(definitions) <= 128)
        for key, definition in definitions.items():
            safe_id(key)
            try:
                require(isinstance(definition, dict))
                if kind == 'fact':
                    require(set(definition) <= {'expression', 'format', 'input', 'column'})
                    expression = definition['expression']
                    require(isinstance(expression, dict))
                    if 'column' in definition and 'column' not in expression:
                        expression = {**expression, 'column': definition['column']}
                    context = engine.table(definition['input']) if 'input' in definition else None
                    value = engine.fact(expression, context)
                    values[(kind, key)] = render_fact(value, definition.get('format', {}))
                    numeric_sources.add(value.value)
                    scopes[(kind, key)] = value.scopes
                    scale = (definition.get('format') or {}).get('scale', 'raw')
                    fact_suffixes[key] = '%' if value.unit == '%' else scale if scale != 'raw' and not value.text else ''
                else:
                    allowed = {'expression', 'columns', 'format'} if kind == 'table' else {'expression', 'x', 'series'}
                    require(set(definition) <= allowed)
                    table = engine.table(definition['expression'])
                    if kind == 'table':
                        # Validate independently before choosing a body budget.
                        render_table(table, definition.get('columns'), definition.get('format'), max_chars=0, include_scope=False)
                        tables[(kind,key)] = (table, definition.get('columns'), definition.get('format'))
                        values[(kind,key)] = ''
                        scopes[(kind,key)] = (table.scope,)
                    else:
                        # The trusted caller renders these validated bindings;
                        # model-written titles, axis units and labels aren't used.
                        x = definition['x']; require(x in table.labels)
                        series = definition['series']; require(isinstance(series, list) and series)
                        units = set()
                        for s in series:
                            require(set(s) <= {'column', 'kind'} and s['column'] in table.labels and s['kind'] in ('line', 'bar'))
                            col = s['column']; units.add(table.units[col])
                            require(all(r[col] is None or math.isfinite(float(number(r[col]))) for r in table.rows))
                        # Different units may not share an axis. Generic series
                        # grouping determines axes; unknown units use separate axes.
                        charts.append({'id': key, 'scope': table.scope, 'labels': table.labels, 'units': table.units, 'rows': table.rows, 'x': x, 'series': series})
                        values[(kind, key)] = '{{verified_chart:' + key + '}}'
                        scopes[(kind,key)] = (table.scope,)
                if kind in ('table', 'chart'): numeric_sources.add(table.rows)
            except (Invalid, KeyError, TypeError, ValueError, decimal.DecimalException, OverflowError):
                errors.append({'kind': kind, 'id': key, 'code': 'unsupported_or_invalid_definition',
                               'operations': definition_operations(definition)})
    # The program owns explicit format scales and percent signs. Consume only
    # an adjacent duplicate scale, keeping the model's ordinary noun (元/笔).
    text = re.sub(r'(\{\{fact:([a-zA-Z][a-zA-Z0-9_]{0,63})\}\})[ \t]*([%％万亿KM]+)',
                  lambda m: m[1] if fact_suffixes.get(m[2]) == '%' and all(c in '%％' for c in m[3])
                  or fact_suffixes.get(m[2]) in ('K','M','万','亿') and all(c in 'KM万亿' for c in m[3]) else m[0], text)
    def unsafe(segment):
        rest = TOKEN.sub('', segment)
        for resource in resource_urls: require(isinstance(resource, str))
        # Only caller-known local image destinations may survive image syntax.
        rest = re.sub(r'!?\[[^\]\r\n]*\]\(<?([^\s<>]+)>?\)',
                      lambda m: 'local_image' if m[1] in resource_urls and not re.match(r'https?://', m[1], re.I) else m[0], rest)
        normalized = unicodedata.normalize('NFKC', rest)
        # Match the terminal narrative validator's complete URL token boundary.
        # A trusted URL is not a prefix grant for extra paths or query strings.
        normalized = re.sub(r'https?://[^\s<>"`\\\])}]+',
                            lambda m: 'host_resource' if m[0] in resource_urls else m[0], normalized, flags=re.I)
        return bool('{{' in rest or '}}' in rest or '```' in rest or re.search(r'^\s*\||!\s*\[|<\s*/?\s*(?:img|table|script|style|iframe)\b|javascript:|file://|https?://', normalized, re.M | re.I))

    if unsafe(text): errors.append({'kind': 'narrative', 'code': 'unsafe_narrative'})
    for match in REFERENCE.finditer(text):
        if (match[1], match[2]) not in values:
            errors.append({'kind': 'narrative', 'code': 'missing_reference', 'referenceKind': match[1],
                           **({'id': match[2]} if match[1] == 'fact' and re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_]{0,63}', match[2]) else {})})
    if errors and not partial:
        return {'status': 'repair', 'errors': errors, 'policy': POLICY}
    # Mark unavailable references before dropping their containing clauses.
    # Independent prose and existing resource/safety boundaries remain.
    missing_facts = sum(m[1] == 'fact' and (m[1], m[2]) not in values for m in REFERENCE.finditer(text))
    if not missing_facts and not REFERENCE.sub('', text).strip() and not any((m[1], m[2]) in values for m in TOKEN.finditer(text)):
        return source_fallback(envelope, errors + [{'kind': 'candidate', 'code': 'no_deliverable_content'}])
    text = REFERENCE.sub(lambda m: m[0] if (m[1], m[2]) in values else OMISSION if m[1] == 'fact' else '', text)
    if unsafe(text):
        segments = narrative_segments(text, resource_urls)
        kept = [segment for segment in segments if any(char.isalnum() for char in segment) and not unsafe(segment)]
        text = '\n\n'.join(segment.strip() for segment in kept)
    text, unmatched = replace_unmatched(text, numeric_sources, tuple(resource_urls))
    if unmatched: errors.append({'kind':'narrative','code':'unbound_quantitative_text'})
    omitted = missing_facts + unmatched
    artifact_nodes = [m[0] for m in TOKEN.finditer(text) if m[1] in ('table', 'chart')]
    def preserve_resource(match):
        if match[1] not in resource_urls: return match[0]
        node = match[0]
        if OMISSION in node:
            node = ('![图表](' if node.startswith('!') else '[资源](') + match[1] + ')'
        artifact_nodes.append(node)
        return node
    text = re.sub(r'!?\[[^\]\r\n]*\]\(<?([^\s<>]+)>?\)',
                  preserve_resource, text)
    text = remove_omissions(text, artifact_nodes)
    used = {(m[1],m[2]) for m in TOKEN.finditer(text)}
    if not text.strip() and not omitted:
        return source_fallback(envelope, errors + [{'kind': 'candidate', 'code': 'no_deliverable_content'}])
    def scope_audit(keys):
        groups = list(dict.fromkeys(scopes.get(key, ()) for key in keys if scopes.get(key)))
        entries = []
        for scope in groups:
            for part in scope:
                part = re.sub(r'^(?:(?:左项|右项)：)+', '', part)
                detail = part.removeprefix(engine.source.scope).lstrip('，')
                if detail and detail not in entries: entries.append(detail)
        return source_audit([kind for kind, _ in keys] or (['source'] if numeric_sources.checked else []),
                            [engine.source.scope] + entries if groups or numeric_sources.checked else [])
    ordered_keys = list(dict.fromkeys((m[1],m[2]) for m in TOKEN.finditer(text)))
    context_note = '\n\n' + NUMERIC_NOTICE if ordered_keys or numeric_sources.checked or omitted else ''
    if omitted: context_note += '\n\n' + OMISSION_NOTICE
    suffix = '\n\n部分内容未能核验，已省略。' if errors and not omitted else ''
    def fixed_text(segment):
        return TOKEN.sub(lambda m: values[(m[1],m[2])] if m[1]!='table' else '', segment)
    # Reserve notices and artifact markup first. If free narrative itself fills
    # the entire body, retain whole independent segments rather than cutting a
    # token/cell or silently omitting every table.
    reserve = 1000 + 40*sum(m[1]=='table' for m in TOKEN.finditer(text))
    fixed_budget = MAX_TEXT - len(context_note) - len(suffix) - reserve
    if len(fixed_text(text)) > fixed_budget:
        chunks, size = [], 0
        for segment in narrative_segments(text, resource_urls, {(m[1],m[2]) for m in TOKEN.finditer(text) if m[1] in ('table','chart')}):
            cost = len(fixed_text(segment)) + 2
            if size + cost <= max(0,fixed_budget): chunks.append(segment.strip()); size += cost
        text = '\n\n'.join(chunks)
        errors.append({'kind':'candidate','code':'presentation_capacity'})
        suffix = '\n\n正文容量有限，部分段落未展示；已保留完整片段。' + suffix
        used = {(m[1],m[2]) for m in TOKEN.finditer(text)}
        if not text.strip(): return source_fallback(envelope, errors)
        context_note = '\n\n' + NUMERIC_NOTICE if used or numeric_sources.checked or omitted else ''
        if omitted: context_note += '\n\n' + OMISSION_NOTICE
    fixed_size = len(fixed_text(text))
    table_occurrences = sum(m[1]=='table' for m in TOKEN.finditer(text))
    per_table = max(0, (MAX_TEXT-reserve-fixed_size-len(context_note)-len(suffix)) // max(1,table_occurrences))
    for key in used & tables.keys():
        table, columns, formatting = tables[key]
        stats = {}
        values[key] = render_table(table, columns, formatting, max_chars=per_table, include_scope=False, stats=stats)
        if stats['omitted']: errors.append({'kind':'table','id':key[1],'code':'presentation_capacity'})
    def substitute(match):
        key = (match[1],match[2])
        value = values[key]
        return value if match[1] == 'fact' else '\n\n' + value + '\n\n'
    rendered = TOKEN.sub(substitute, text) + suffix
    charts = [chart for chart in charts if ('chart',chart['id']) in used]
    status = 'partial' if errors or engine.incomplete else 'verified' if used or numeric_sources.checked else 'not_applicable'
    if engine.incomplete:
        rendered += '\n\n结果不完整或完整性未确认；上述内容仅基于已返回行，不能作为全量结果，不作完整性认证。'
    elif not used and not errors and not numeric_sources.checked:
        rendered += '\n\n本次未提供需要程序复算的数值片段；文字解释不属于程序认证范围。'
    rendered += context_note
    require(len(rendered) <= MAX_TEXT)
    return {'status': status, 'markdown': rendered, 'charts': charts, 'source_complete': not engine.incomplete,
            'policy': POLICY, 'check_scope': 'numeric-source-only', 'fact_count': sum(k[0] == 'fact' for k in used),
            'table_count': sum(k[0] == 'table' and bool(re.search(r'^\|', values[k], re.M)) for k in used), 'errors': errors,
            'omitted_count': omitted,
            'source_audit': scope_audit(list(dict.fromkeys((m[1],m[2]) for m in TOKEN.finditer(text))))}


def source_fallback(envelope, errors):
    """Bounded original-row display, never a model-selected aggregate or plan.

    Keep complete cells and rows; disclose omitted rows/columns. Source escaping,
    completeness semantics, final sealing and the host delivery path still apply.
    """
    engine = Engine(envelope)
    source = engine.source
    notice = '分析部分未能通过核验；以下由程序直接展示本次查询已返回的数据，不包含未通过的分析结论。'
    if engine.incomplete:
        notice += '\n\n结果不完整或完整性未确认；已返回行不能代表全量。'
    if not source.rows:
        notice += '\n\n本次查询未返回数据行。'
    table = render_table(source, max_chars=MAX_TEXT - len(notice) - len(NUMERIC_NOTICE) - 100, include_scope=False)
    return {'status': 'partial', 'markdown': notice + ('\n\n' + table if table else '') + '\n\n' + NUMERIC_NOTICE,
            'charts': [], 'source_complete': not engine.incomplete, 'policy': POLICY,
            'fact_count': 0, 'table_count': 1 if re.search(r'^\|', table, re.M) else 0, 'errors': errors,
            'source_audit': source_audit(['source'], [source.scope])}


def evaluate(envelope, candidate, partial=False, resource_urls=()):
    try:
        return evaluate_candidate(envelope, candidate, partial, resource_urls)
    except (Invalid, KeyError, TypeError, ValueError, decimal.DecimalException, OverflowError, RecursionError):
        errors = [{'kind': 'candidate', 'code': 'invalid_candidate'}]
        if partial:
            return source_fallback(envelope, errors)
        return {'status': 'repair', 'errors': errors, 'policy': POLICY}


def inspect_images(attachments):
    import base64
    import io
    import warnings
    require(isinstance(attachments,list) and len(attachments)<=6)
    if not attachments: return []
    try:
        from PIL import Image
    except ImportError:
        return []
    accepted=[]
    for i,item in enumerate(attachments):
        try:
            data=base64.b64decode(item['data'],validate=True)
            require(len(data)<=8*1024*1024)
            with warnings.catch_warnings():
                warnings.simplefilter('error')
                with Image.open(io.BytesIO(data)) as image:
                    require(image.format in ('PNG','JPEG','GIF','WEBP'))
                    image.verify()
            accepted.append(i)
        except (OSError,ValueError,KeyError,Invalid,Warning,SyntaxError,Image.DecompressionBombError):
            pass
    return accepted


def restore_fact_constants(candidate, original):
    """Restore only FACT arithmetic operands lost by the JS syntax classifier.

    Other candidate fields (including SCALAR, formatting and relations) retain
    their existing ingress representation and validation rules.
    """
    facts = candidate.get('facts') if isinstance(candidate, dict) else None
    originals = original.get('facts') if isinstance(original, dict) else None
    if not isinstance(facts, dict) or not isinstance(originals, dict):
        return
    pending = [(definition.get('expression'), originals[key].get('expression'))
               for key, definition in facts.items() if isinstance(definition, dict)
               and isinstance(originals.get(key), dict)]
    while pending:
        expression, exact = pending.pop()
        if not isinstance(expression, dict) or not isinstance(exact, dict):
            continue
        if expression.get('op') not in ('add', 'subtract', 'multiply', 'divide', 'percent'):
            continue
        if type(exact.get('right')) in (int, Decimal):
            expression['right'] = exact['right']
        pending.extend((expression.get(side), exact.get(side)) for side in ('left', 'right'))


def main():
    request = json.load(sys.stdin, parse_float=number)
    if 'candidate_json' in request:
        restore_fact_constants(request['candidate'], json.loads(request['candidate_json'], parse_float=Decimal, parse_int=Decimal))
    result = evaluate(request['envelope'], request['candidate'], request.get('partial') is True, request.get('resource_urls',[]))
    if result['status'] in ('verified', 'partial', 'not_applicable'):
        from charts import render
        rendered_charts = []
        for chart in result['charts']:
            try:
                rendered_charts.append({'id':chart['id'],'caption':'','image_base64':render({**chart, 'scope': ''})})
            except (ImportError,OSError,ValueError,RuntimeError):
                result['errors'].append({'kind':'chart','id':chart['id'],'code':'chart_render_unavailable'})
                if not request.get('partial'):
                    result={'status':'repair','errors':result['errors'],'policy':POLICY}
                    break
                result['status']='partial'
                result['markdown']=result['markdown'].replace('{{verified_chart:'+chart['id']+'}}','图表未能完成程序渲染；已保留可核验的内容。')
        if result['status'] in ('verified','partial','not_applicable'):
            result['image_attachments'] = inspect_images(request.get('attachments', []))
            # No rows or expression plans leave the protected subprocess.
            result['charts'] = rendered_charts
    print(json.dumps(result, default=plain, ensure_ascii=False, allow_nan=False))

if __name__ == '__main__':
    try:
        main()
    except (Invalid, KeyError, TypeError, ValueError, decimal.DecimalException, OverflowError, RecursionError):
        print(json.dumps({'status': 'repair', 'errors': [{'kind': 'candidate', 'code': 'invalid_candidate'}], 'policy': POLICY}))
