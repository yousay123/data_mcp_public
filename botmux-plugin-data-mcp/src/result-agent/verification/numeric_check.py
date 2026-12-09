"""Value-source checking over task rows and host-collected execution output.

No model-authored expression language, arbitrary imports or data declarations.
"""
import hashlib
import json
import re
import sys
from light_numbers import NumericSources, replace_unmatched, remove_omissions

POLICY = 'numeric-source-v2'
NOTICE = '数字轻检查只核对数值来源或实际计算输出，不证明用法正确'
OMISSION_NOTICE = '部分数字未能核验，已省略'


def source_table(envelope):
    # Program-only transport recovery, never triggered by unmatched numbers.
    columns = [c if isinstance(c, str) else c['name'] for c in envelope['manifest']['columns']]
    escape = lambda v: str(v).replace('|', ' ').replace('\r', ' ').replace('\n', ' ')
    lines = ['| ' + ' | '.join(escape(c) for c in columns) + ' |', '| ' + ' | '.join('---' for _ in columns) + ' |']
    for row in envelope['rows']:
        line = '| ' + ' | '.join(escape(row.get(c, '')) for c in columns) + ' |'
        if sum(len(v) + 1 for v in lines) + len(line) > 45000:
            lines.append('正文容量有限，仅展示部分已返回行。')
            break
        lines.append(line)
    return '分析未能完成；以下仅展示本次查询已返回的数据。\n\n' + '\n'.join(lines)


def verify(request):
    envelope, text = request['envelope'], request['candidate']
    if not isinstance(text, str) or len(text) > 50000:
        raise ValueError('candidate')
    sources = NumericSources(envelope['rows'])
    source_count = len(sources.values)
    for output in request.get('execution_outputs', []):
        sources.add_output(output)
    fallback = not text.strip()
    if fallback:
        text = source_table(envelope)
    # Native charts are rendered resources, not visible JSON/configuration text.
    # Keep the ordinary renderer protocol; chart data are outside this check.
    resources = list(request.get('resource_urls', []))
    blocks = []
    def protect(match):
        marker = '\ufdd0chart_' + chr(65 + len(blocks)) + '\ufdd1'
        blocks.append((marker, match[0]))
        resources.append(marker)
        return marker
    text = re.sub(r'```(?:vega-lite|vegalite)[ \t]*\r?\n[\s\S]*?\n```', protect, text)
    text, unmatched = replace_unmatched(text, sources, resources)
    text = remove_omissions(text, [marker for marker, _ in blocks])
    for marker, block in blocks:
        text = text.replace(marker, block)
    errors = [{'kind': 'narrative', 'code': 'unbound_quantitative_text'}] if unmatched else []
    if fallback: errors.append({'kind': 'candidate', 'code': 'no_deliverable_content'})
    incomplete = request.get('execution_incomplete') is True
    if incomplete:
        errors.append({'kind': 'candidate', 'code': 'execution_evidence_incomplete'})
    manifest = envelope['manifest']
    incomplete_source = any(manifest.get(k) is True for k in ('truncated', 'truncation_uncertain', 'user_limit_reached'))
    incomplete_source |= type(manifest.get('row_count')) is int and manifest['row_count'] != len(envelope['rows'])
    incomplete_source |= type(manifest.get('rows_before_limit_at_least')) is int and manifest['rows_before_limit_at_least'] > len(envelope['rows'])
    if incomplete_source:
        text += '\n\n结果不完整或完整性未确认，仅基于已返回行。'
    if incomplete:
        text += '\n\n部分执行输出未能采集，数字核验仅覆盖已取得的来源。'
    if sources.checked or unmatched:
        text += '\n\n' + NOTICE
    if unmatched:
        text += '\n\n' + OMISSION_NOTICE
    if blocks:
        text += '\n\n图表未经程序核验。'
    if len(text) > 50000:
        raise ValueError('capacity')
    kinds = (['source'] if source_count else []) + (['execution'] if request.get('execution_outputs') else [])
    digest = hashlib.sha256('\n'.join(str(v) for v in sorted(sources.values)).encode()).hexdigest()
    return {'policy': POLICY, 'status': 'partial' if errors or incomplete_source else 'verified' if sources.checked else 'not_applicable',
            'markdown': text, 'omitted_count': unmatched, 'errors': errors,
            'source_audit': {'kinds': kinds, 'count': len(sources.values), 'hash': digest}}


if __name__ == '__main__':
    try:
        print(json.dumps(verify(json.load(sys.stdin)), ensure_ascii=False))
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
        sys.exit(1)
