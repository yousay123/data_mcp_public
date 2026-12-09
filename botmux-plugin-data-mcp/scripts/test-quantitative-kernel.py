import importlib.util
import sys
import unittest
from decimal import Decimal, localcontext
from pathlib import Path

root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root / 'src/result-agent/verification'))
from kernel import Engine, Invalid, evaluate, render_fact, render_table, display, NUMERIC_NOTICE, OMISSION_NOTICE
from charts import build_figure
from light_numbers import OMISSION, remove_omissions

# Independently constructed small decimal/count fixtures. The date base is a
# fixed historical Monday; amount/count extrema intentionally fall on different
# rows. No fixture values were taken from a query, chat result, or export.
SOURCE = {'op':'source'}
rows = [{'day':'2001-01-01','channel':'A','amount':'84.25','count':2},
        {'day':'2001-01-02','channel':'A','amount':'16.50','count':5},
        {'day':'2001-01-03','channel':'B','amount':'264.00','count':7},
        {'day':'2001-01-04','channel':'B','amount':'128.75','count':20}]
envelope = {'manifest': {'columns': [{'name':k} for k in rows[0]]}, 'rows':rows}
def aggregate(op, column='amount', input=SOURCE, **more):
    return dict(op=op, input=input, column=column, **more)
def fact(expr): return {'expression':expr,'format':{'places':2}}
def doc(**more):
    return dict(schema_version=1, markdown='观察如下。\n{{fact:peak}}',facts={'peak':fact(aggregate('max'))}, **more)

class Kernel(unittest.TestCase):
    def test_invalid_and_empty_candidates_fallback_in_partial_mode(self):
        for candidate in [None, {}, {'schema_version': 1, 'markdown': ''}]:
            self.assertEqual(evaluate(envelope, candidate)['status'], 'repair')
            result = evaluate(envelope, candidate, True)
            self.assertEqual(result['status'], 'partial')
            self.assertIn('分析部分未能通过核验', result['markdown'])
            self.assertIn('84.25', result['markdown'])
            self.assertNotIn('999', result['markdown'])
            self.assertEqual(result['table_count'], 1)
        missing = evaluate(envelope, {'schema_version': 1, 'markdown': '{{fact:missing}}'}, True)
        self.assertEqual(missing['status'], 'partial');self.assertEqual(missing['omitted_count'], 1)
        self.assertNotIn('84.25', missing['markdown']);self.assertTrue(missing['markdown'].endswith(OMISSION_NOTICE))
    def test_source_fallback_preserves_types_escaping_and_completeness(self):
        source = {'manifest': {'columns': ['id', 'note', 'amount'], 'truncated': True},
                  'rows': [{'id': '0007', 'note': '[open](file:///no) | {{fact:bad}}', 'amount': '0.0100'}]}
        result = evaluate(source, None, True)
        self.assertIn('0007', result['markdown'])
        self.assertIn('0.0100', result['markdown'])
        self.assertNotIn('[open](', result['markdown'])
        self.assertNotIn('{{fact:bad}}', result['markdown'])
        self.assertIn('不能代表全量', result['markdown'])
        self.assertFalse(result['source_complete'])
    def test_source_fallback_is_bounded_without_cutting_a_cell(self):
        source = {'manifest': {'columns': ['id', 'payload']},
                  'rows': [{'id': str(i), 'payload': 'X' * 1000} for i in range(100)]}
        result = evaluate(source, None, True)
        self.assertLessEqual(len(result['markdown']), 50000)
        self.assertIn('正文容量有限', result['markdown'])
        self.assertIn('/ 100 行', result['markdown'])
        self.assertNotIn('X' * 1001, result['markdown'])
        huge = {'manifest': {'columns': ['payload']}, 'rows': [{'payload': 'X' * 60000}]}
        self.assertIn('仅展示 0 / 1 行', evaluate(huge, None, True)['markdown'])
        empty = {'manifest': {'columns': ['id']}, 'rows': []}
        self.assertIn('未返回数据行', evaluate(empty, None, True)['markdown'])
    def test_original_text_cell_and_date_range_references(self):
        source={'manifest':{'columns':[{'name':'state','type':'String'},{'name':'day','type':'Date'}]},
                'rows':[{'state':'0009','day':'2003-01-02'},{'state':'SYNTH_B','day':'2003-01-01'}]}
        e=Engine(source)
        cell=e.fact({'op':'value','input':SOURCE,'column':'state','row':0})
        self.assertEqual(cell.value,'0009');self.assertIn('0009',render_fact(cell,{'places':0}))
        self.assertEqual(e.fact(aggregate('range','day')).value,['2003-01-01','2003-01-02'])
        self.assertIn('2003-01-01',render_fact(e.fact(aggregate('range','day')),{}))
        with self.assertRaises(Invalid): e.fact({'op':'value','input':SOURCE,'column':'state'})
        with self.assertRaises(Invalid): e.fact({'op':'value','input':SOURCE,'column':'state','row':2})
        group={'op':'aggregate','input':SOURCE,'group_by':['state'],'columns':{'first_day':{'op':'min','column':'day'}}}
        filtered=e.table({'op':'filter','input':group,'condition':{'op':'eq','column':'first_day','value':'2003-01-02','numeric':True}})
        self.assertEqual(filtered.rows[0]['state'],'0009')
    def test_text_numeric_flag_is_ignored_without_coercing_identifiers(self):
        source={'manifest':{'columns':[{'name':'id','type':'String'}]},'rows':[{'id':'10'},{'id':'2'}]}
        e=Engine(source)
        relation={'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'id','value':'2','numeric':True}}
        self.assertEqual(e.table(relation).rows,[{'id':'2'}])
        self.assertEqual(e.table({**relation,'condition':{**relation['condition'],'value':2}}).rows, [])
        self.assertEqual(e.table({'op':'sort','input':SOURCE,'by':[{'column':'id','numeric':True}]}).rows,[{'id':'10'},{'id':'2'}])
    def test_mean_and_percent_in_real_envelope_survive_blank_plan_types(self):
        # Exact host envelope levels, independently synthetic values. The old
        # context override erased Decimal types, invalidating the whole table
        # even though mean(amount) worked on its own.
        columns=[{'name':'amount','type':'Nullable(Decimal(18,2))'},{'name':'total','type':'Decimal(18,2)'}]
        source={'manifest':{'schema_version':1,'columns':columns,'row_count':2,'truncated':False,
                           'context':{'schema_version':1,'returned_columns':[{'name':'amount','type':''},{'name':'total','type':''}]}},
                'columns':['amount','total'],'rows':[{'amount':'12.50','total':'50.00'},{'amount':'17.50','total':'50.00'}]}
        c={'schema_version':1,'markdown':'平均与占比说明。{{fact:avg}} {{fact:share}}{{table:t}}',
           'facts':{'avg':fact(aggregate('mean','amount')),'share':fact({'op':'percent','left':aggregate('sum','amount'),'right':aggregate('sum','total')})},
           'tables':{'t':{'expression':SOURCE,'format':{'amount':{'places':2}}}}}
        self.assertEqual(evaluate(source,{'schema_version':1,'markdown':'{{fact:avg}}','facts':{'avg':c['facts']['avg']}})['status'],'verified')
        whole=evaluate(source,c)
        self.assertEqual(whole['status'],'verified');self.assertIn('15.00',whole['markdown']);self.assertIn('30.00%',whole['markdown'])
        self.assertEqual(whole['fact_count'],2);self.assertEqual(whole['table_count'],1)
        import copy
        external=copy.deepcopy(source)
        external['result_context']=external['manifest'].pop('context')
        self.assertEqual(evaluate(external,c)['status'],'verified')
    def test_compact_labels_grouped_numbers_and_literal_source_headers(self):
        source={'manifest':{'columns':[{'name':'amount','type':'Decimal(18,2)'},{'name':'id','type':'String'}]},
                'rows':[{'amount':'12345.6789','id':'000123'}]}
        e=Engine(source)
        self.assertNotIn('本次查询返回范围',e.fact(aggregate('sum','amount')).label)
        self.assertIn('12,345.6789',render_fact(e.fact(aggregate('sum','amount')),{}))
        incomplete={'manifest':{**source['manifest'],'truncated':True},'rows':source['rows']}
        limited={'op':'limit','input':{'op':'sort','input':SOURCE,'by':[{'column':'amount','descending':True}]},'count':1}
        label=Engine(incomplete).fact(aggregate('sum','amount',limited)).label
        self.assertNotIn('排序',label)
        provenance = Engine(incomplete).fact(aggregate('sum','amount',limited)).scopes
        self.assertTrue(any('排序' in scope and '前 1 行' in scope for scope in provenance))
        self.assertIn('结果不完整',evaluate(incomplete,{'schema_version':1,'markdown':'{{fact:s}}','facts':{'s':fact(aggregate('sum','amount',limited))}})['markdown'])
        table=render_table(e.source);self.assertIn('| amount | id |',table);self.assertIn('12,345.6789',table);self.assertIn('000123',table)
    def test_table_keeps_underscores_and_stars_without_breaking_cells(self):
        # Independent text-only fixtures exercise punctuation, not business data.
        source = {'manifest': {'columns': ['sample_key', 'label*text', 'pipe|label', 'line\nlabel']},
                  'rows': [{'sample_key': 'SYNTH_A', 'label*text': 'note*value',
                            'pipe|label': 'left|right', 'line\nlabel': 'line1\nline2\rline3'}]}
        result = evaluate(source, {'schema_version': 1, 'markdown': '{{table:t}}',
                                  'tables': {'t': {'expression': SOURCE}}})
        self.assertEqual(result['status'], 'verified')
        lines = [line for line in result['markdown'].splitlines() if line.startswith('| ')]
        self.assertEqual(lines, [r'| sample_key | label*text | pipe\|label | line label |',
                                 '| --- | --- | --- | --- |',
                                 r'| SYNTH_A | note*value | left\|right | line1 line2 line3 |'])
    def test_qualitative_words_alone_do_not_invent_numeric_certification(self):
        result=evaluate(envelope,{'schema_version':1,'markdown':'每日波动和占比需要结合业务背景理解，不能直接推断原因。'})
        self.assertEqual(result['status'],'not_applicable')
    def test_default_derived_display_rounds_without_changing_exact_source_or_math(self):
        source={'manifest':{'columns':[{'name':'amount','type':'Decimal(18,4)'}]},
                'rows':[{'amount':v} for v in ['1.0000','2.0000','2.0000']]}
        mean=aggregate('mean'); ratio={'op':'divide','left':aggregate('min'),'right':aggregate('max')}
        percent={'op':'percent','left':aggregate('min'),'right':aggregate('sum')}
        e=Engine(source)
        self.assertEqual(e.fact(aggregate('sum')).value, Decimal('5.0000'))
        self.assertIn('1.6667',render_fact(e.fact(mean),{}))
        self.assertNotIn('666666',render_fact(e.fact(mean),{}))
        self.assertIn('0.50',render_fact(e.fact(ratio),{}))
        self.assertIn('20.00%',render_fact(e.fact(percent),{}))
        self.assertIn('1.66666667',render_fact(e.fact(mean),{'places':8}))
        grouped={'op':'aggregate','input':SOURCE,'group_by':[], 'columns':{'avg':{'op':'mean','column':'amount'}}}
        self.assertIn('1.6667',render_table(e.table(grouped)))
        projected={'op':'select','input':grouped,'columns':{'avg':{'op':'field','column':'avg'}}}
        self.assertIn('1.6667',render_table(e.table(projected)))
        doubled={'op':'select','input':grouped,'columns':{'doubled':{'op':'add','left':{'op':'field','column':'avg'},'right':{'op':'field','column':'avg'}}}}
        self.assertIn('3.3333',render_table(e.table(doubled)));self.assertNotIn('333333',render_table(e.table(doubled)))
        self.assertIn('3.3333',render_fact(e.fact({'op':'add','left':mean,'right':mean}),{}))
        minimum=e.fact(aggregate('min','avg',grouped))
        self.assertIn('1.6667',render_fact(minimum,{}));self.assertNotIn('666666',render_fact(minimum,{}))
        for settings in [{}, {'scale':'raw'}, {'places':None}]:
            rendered=render_table(e.table(grouped),formatting={'avg':settings})
            self.assertIn('1.6667',rendered);self.assertNotIn('666666',rendered)
        # A malformed unrelated column must not invalidate a qualitative answer.
        bad={'manifest':{'columns':[{'name':'amount','type':'Decimal(18,2)'}]},'rows':[{'amount':'invalid'}]}
        self.assertEqual(evaluate(bad,{'schema_version':1,'markdown':'请确认口径。'})['status'],'not_applicable')


    def test_compact_row_context_scope_deduplication_and_percent_suffix(self):
        source={'manifest':{'columns':[{'name':'channel','type':'String'},{'name':'amount','type':'Decimal(18,2)'}]},
                'rows':[{'channel':'SYNTH_A','amount':'7.00'},{'channel':'SYNTH_B','amount':'11.00'}]}
        relation={'op':'sort','input':SOURCE,'by':[{'column':'amount','descending':True}]}
        value={'op':'value','input':relation,'column':'amount','row':0}
        share={'op':'percent','left':{'op':'sum','input':SOURCE,'column':'amount'},'right':{'op':'sum','input':SOURCE,'column':'amount'}}
        c={'schema_version':1,'markdown':'{{fact:v}}；{{fact:p}}% {{table:t}}{{chart:c}}',
           'facts':{'v':{'expression':value},'p':{'expression':share}},'tables':{'t':{'expression':SOURCE}},
           'charts':{'c':{'expression':SOURCE,'x':'channel','series':[{'column':'amount','kind':'bar'}]}}}
        r=evaluate(source,c); self.assertEqual(r['status'],'verified',r)
        inline=r['markdown'].split(NUMERIC_NOTICE)[0]
        self.assertIn('SYNTH_B',inline); self.assertNotIn('排序',inline); self.assertNotIn('第 1 行',inline)
        self.assertNotIn('%%',r['markdown']);self.assertEqual(r['markdown'].count('%'),1)
        self.assertNotIn('计算范围：',r['markdown'])
        self.assertNotIn('排序',r['markdown']); self.assertNotIn('当前顺序第 1 行',r['markdown'])
        self.assertEqual(r['source_audit']['kinds'],['chart','fact','table'])
        self.assertGreater(r['source_audit']['count'],0)

    def test_large_selected_table_is_bounded_without_discarding_other_content(self):
        source={'manifest':{'columns':[{'name':'identifier','type':'String'},{'name':'payload','type':'String'}], 'row_count':1000, 'truncated':False},
                'rows':[{'identifier':f'{i:06d}','payload':'synthetic-' + 'q'*80} for i in range(1000)]}
        c={'schema_version':1,'markdown':'摘要应保留。{{fact:n}}{{table:large}}结论仍保留。{{table:small}}',
           'facts':{'n':{'expression':{'op':'count','input':SOURCE}}},
           'tables':{'large':{'expression':SOURCE},'small':{'expression':{'op':'limit','input':SOURCE,'count':1}}}}
        r=evaluate(source,c)
        self.assertEqual(r['status'],'partial',r.get('errors'));self.assertLessEqual(len(r['markdown']),50000)
        self.assertIn('摘要应保留',r['markdown']);self.assertIn('结论仍保留',r['markdown']);self.assertIn('1,000',r['markdown'])
        self.assertIn('/ 1000 行',r['markdown']);self.assertNotIn('分析部分未能通过核验',r['markdown'])
        self.assertEqual(r['table_count'],2);self.assertIn('000000',r['markdown'])
        for line in r['markdown'].splitlines():
            if line.startswith('| '):self.assertTrue(line.endswith(' |'))

    def test_safe_singular_date_and_list_lines_survive_without_orphan_values(self):
        for text in ['金额最高的一天值得关注。','每一天都有记录。','某一天可能集中处理。']:
            self.assertEqual(evaluate(envelope,{'schema_version':1,'markdown':text})['status'],'not_applicable',text)
        for text in ['处理用了三天。','一天有两笔。','近7天。']:
            self.assertEqual(evaluate(envelope,{'schema_version':1,'markdown':text})['status'],'not_applicable',text)
        c=doc();c['markdown']='1. 需要结合业务口径。\n2. 尚不能判断原因。\n错误999.99，{{fact:peak}}。\n后续可补充背景。'
        c['charts']={'orphan':{'expression':SOURCE,'x':'day','series':[{'column':'amount','kind':'line'}]}}
        r=evaluate(envelope,c,True)
        self.assertEqual(r['status'],'partial');self.assertIn('尚不能判断原因',r['markdown']);self.assertIn('后续可补充背景',r['markdown'])
        self.assertIn('1. 需要结合业务口径。',r['markdown']);self.assertIn('2. 尚不能判断原因。',r['markdown'])
        self.assertIn('264.00',r['markdown']);self.assertNotIn('999',r['markdown']);self.assertEqual(r['fact_count'],1);self.assertEqual(r['charts'],[])
        c['markdown']='安全摘要。错误999.99{{chart:orphan}}。后续仍可解释。'
        r=evaluate(envelope,c,True);self.assertEqual(len(r['charts']),1);self.assertIn('后续仍可解释',r['markdown'])

    def test_output_scopes_are_collected_without_inline_range_tags(self):
        source={'manifest':{'columns':[{'name':'channel','type':'String'},{'name':'amount','type':'Decimal(18,2)'}]},
                'rows':[{'channel':'SYNTH_A','amount':'10.00'},{'channel':'SYNTH_B','amount':'20.00'}]}
        def selected(value):return {'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'channel','value':value}}
        c={'schema_version':1,'markdown':'先看这部分。{{table:z}}再看另一部分。{{table:a}}',
           'tables':{'a':{'expression':selected('SYNTH_B'),'columns':['amount']},'z':{'expression':selected('SYNTH_A'),'columns':['amount']}}}
        r=evaluate(source,c);self.assertEqual(r['status'],'verified',r)
        first,second=r['markdown'].split(NUMERIC_NOTICE)[0].split('再看另一部分。')
        self.assertNotIn('〔范围',first);self.assertIn('10.00',first);self.assertNotIn('20.00',first)
        self.assertNotIn('〔范围',second);self.assertIn('20.00',second);self.assertNotIn('10.00',second)
        self.assertNotIn('筛选：',r['markdown'])
        self.assertEqual(r['source_audit']['kinds'],['table'])
        self.assertEqual(r['source_audit']['count'],3)  # Root scope plus two distinct synthetic filters.

    def test_tight_body_budget_never_silently_discards_a_table(self):
        source={'manifest':{'columns':[{'name':'value','type':'Int64'}]},'rows':[{'value':3},{'value':5}]}
        for size in [48000,48900,49950]:
            c={'schema_version':1,'markdown':'可独立保留的说明。' + 'q'*size + '{{table:t}}', 'tables':{'t':{'expression':SOURCE}}}
            r=evaluate(source,c,True)
            self.assertIn(r['status'],['verified','partial']);self.assertLessEqual(len(r['markdown']),50000)
            self.assertIn('可独立保留的说明',r['markdown'])
            self.assertTrue('| value |' in r['markdown'] or '表格因正文容量限制未展示' in r['markdown'])
            self.assertNotIn('分析部分未能通过核验',r['markdown'])
            if '表格因正文容量限制未展示' in r['markdown']:
                self.assertEqual(r['table_count'],0);self.assertEqual(r['status'],'partial')
                self.assertTrue(any(e['code']=='presentation_capacity' for e in r['errors']))

    def test_bad_table_is_local_to_its_block_and_preserves_safe_prose(self):
        source={'manifest':{'columns':[{'name':'value','type':'Decimal(18,2)'}]},'rows':[{'value':'invalid-synthetic'}]}
        c={'schema_version':1,'markdown':'结论需要结合业务背景。{{table:bad}}后续可核实口径。', 'tables':{'bad':{'expression':SOURCE}}}
        self.assertEqual(evaluate(source,c)['status'],'repair')
        r=evaluate(source,c,True)
        self.assertEqual(r['status'],'partial',r);self.assertEqual(r['table_count'],0)
        self.assertIn('结论需要结合业务背景',r['markdown']);self.assertIn('后续可核实口径',r['markdown'])
        self.assertNotIn('invalid-synthetic',r['markdown']);self.assertNotIn('分析部分未能通过核验',r['markdown'])

    def setUp(self): self.e = Engine(envelope)
    def test_incomplete_source_never_certifies_facts_tables_or_chart_scope(self):
        import copy
        c = doc()
        c['tables'] = {'rows': {'expression': SOURCE}}
        c['charts'] = {'trend': {'expression': SOURCE, 'x': 'day', 'series': [{'column': 'amount', 'kind': 'line'}]}}
        c['markdown'] += '{{table:rows}}{{chart:trend}}'
        for flags in [{'truncated': True}, {'truncation_uncertain': True}, {'user_limit_reached': True},
                      {'rows_before_limit_at_least': len(rows)+1}, {'row_count': len(rows)+1}]:
            source = copy.deepcopy(envelope); source['manifest'].update(flags)
            result = evaluate(source, c)
            self.assertEqual(result['status'], 'partial', flags)
            self.assertFalse(result['source_complete'])
            self.assertIn('结果不完整', result['markdown'])
            self.assertIn('结果不完整', result['charts'][0]['scope'])
            self.assertNotIn('本次查询返回范围', Engine(source).fact(aggregate('sum')).label)
            self.assertIn('结果不完整', render_table(Engine(source).source))
        complete = evaluate(envelope, c)
        self.assertEqual(complete['status'], 'verified')
        self.assertTrue(complete['source_complete'])


    def test_blocks_are_separated_from_surrounding_prose_and_each_other(self):
        candidate = {'schema_version': 1, 'markdown': '查看结果。{{table:t}}继续说明。{{chart:c}}结束。',
                     'tables': {'t': {'expression': SOURCE}},
                     'charts': {'c': {'expression': SOURCE, 'x': 'day', 'series': [{'column': 'amount', 'kind': 'bar'}]}}}
        result = evaluate(envelope, candidate)
        self.assertEqual(result['status'], 'verified')
        self.assertIn('查看结果。\n\n| ', result['markdown'])
        self.assertNotIn('本次查询返回范围',result['markdown'])
        self.assertIn('\n\n继续说明。\n\n{{verified_chart:c}}\n\n结束。', result['markdown'])



    def test_partial_does_not_split_links_images_or_fences(self):
        trusted = 'https://example.test/resource123?version=456'
        candidate = doc()
        candidate['markdown'] = ('安全的摘要。错误999.99。参考 [打开](' + trusted + ')。'
            '外链 [打开](https://outside.invalid/path?note=ok)。'
            '![手绘](custom.png) 错误999.99。\n\n```text\n前言。错误999.99。尾注。\n```\n\n{{fact:peak}}')
        result = evaluate(envelope, candidate, True, resource_urls=[trusted])
        self.assertIn('安全的摘要。', result['markdown'])
        self.assertIn('[打开](' + trusted + ')', result['markdown'])
        self.assertIn('264.00', result['markdown'])
        for forbidden in ['outside.invalid', 'custom.png', '999.99', '```', '\n!\n', '前言。', '尾注。']:
            self.assertNotIn(forbidden, result['markdown'])
        for unsafe in ['[链接](https://outside.invalid/path?note=ok)', '<script>说明</script>', 'javascript:alert(x)', 'file:///tmp/file']:
            with self.subTest(unsafe=unsafe):
                c = doc(); c['markdown'] = '安全的摘要。' + unsafe + '。{{fact:peak}}'
                self.assertEqual(evaluate(envelope, c)['status'], 'repair')
                salvaged = evaluate(envelope, c, True)
                self.assertIn('安全的摘要。', salvaged['markdown'])
                self.assertNotIn(unsafe, salvaged['markdown'])

    def test_trusted_url_is_exact_not_a_prefix_grant(self):
        trusted = 'https://example.test/resource'
        for changed in [trusted + '?extra=yes', trusted + '/different', trusted + 'suffix']:
            candidate = doc(); candidate['markdown'] = '安全的摘要。链接 [打开](' + changed + ')。{{fact:peak}}'
            self.assertEqual(evaluate(envelope, candidate, resource_urls=[trusted])['status'], 'repair')
            result = evaluate(envelope, candidate, True, resource_urls=[trusted])
            self.assertIn('安全的摘要。', result['markdown'])
            self.assertIn('264.00', result['markdown'])
            self.assertNotIn(changed, result['markdown'])

    def test_unclosed_inline_nodes_do_not_swallow_safe_paragraphs(self):
        for broken in ['坏引用 [打开](https://outside.invalid/path?x=999', '![图](custom.png']:
            result = evaluate(envelope, {'schema_version': 1, 'markdown': broken + '\n\n后续仍可核对口径。'}, True)
            self.assertEqual(result['status'], 'partial')
            self.assertIn('后续仍可核对口径。', result['markdown'])
            self.assertNotIn(broken, result['markdown'])

    def test_partial_missing_reference_does_not_drop_other_paragraphs(self):
        result = evaluate(envelope, {'schema_version': 1, 'markdown': '请按确认的口径理解。\n\n无法计算{{fact:missing}}。\n\n后续可补充背景。'}, True)
        self.assertIn('请按确认的口径理解。', result['markdown'])
        self.assertIn('后续可补充背景。', result['markdown'])
        self.assertNotIn('{{fact:missing}}', result['markdown'])

    def test_extreme_labels_and_ratio_are_bound_to_the_actual_metric(self):
        a = self.e.fact(aggregate('argmin', dimensions=['day']))
        self.assertEqual(a.value['dimensions'], [{'day':'2001-01-02'}])
        self.assertIn('amount', a.label)
        ratio = self.e.fact({'op':'divide','left':aggregate('max'),'right':aggregate('min')})
        self.assertEqual(display(ratio.value, {'places':2}), '16.00')
        different = self.e.fact(aggregate('argmin','count',dimensions=['day']))
        self.assertEqual(different.value['dimensions'],[{'day':'2001-01-01'}])
    def test_scale_and_decimal_precision(self):
        self.assertEqual(display('1234567.89', {'scale':'M','places':2}), '1.23M')
        source = {'manifest':{'columns':[{'name':'a'}]},'rows':[{'a':'9007199254740993.01'},{'a':.02},{'a':3}]}
        self.assertEqual(Engine(source).fact(aggregate('sum','a')).value,Decimal('9007199254740996.03'))
    def test_real_kernel_request_padding_does_not_break_recurring_results(self):
        import json, subprocess
        # Independent integer-cent fixtures 205/310/420; filler is unrelated text.
        source={'manifest':{'schema_version':1,'columns':[{'name':'value','type':'Decimal(18, 2)'},{'name':'base','type':'Decimal(18, 2)'}],
                            'row_count':3,'truncated':False},
                'rows':[{'value':value,'base':'3.00'} for value in ['2.05','3.10','4.20']]}
        total=aggregate('sum','value');base=aggregate('sum','base')
        definitions={'avg':aggregate('mean','value'),'total':total,
                     'ratio':{'op':'divide','left':total,'right':{'op':'count','input':SOURCE}},
                     'share':{'op':'percent','left':total,'right':base},
                     'growth':{'op':'percent','left':{'op':'subtract','left':total,'right':base},'right':base}}
        prefixes=[]
        for size in [2500,10000,30000]:
            pad='x'*size
            candidate={'schema_version':1,'markdown':'；'.join('{{fact:'+key+'}}' for key in definitions)+pad,
                       'facts':{key:fact(value) for key,value in definitions.items()}}
            request=json.dumps({'envelope':source,'candidate':candidate,'partial':False,'attachments':[],'resource_urls':[]},ensure_ascii=False)
            if size>8000: self.assertGreater(len(request.encode()),8000)
            process=subprocess.run([sys.executable,'-E','-s','-B',str(root/'src/result-agent/verification/kernel.py')],
                                   input=request,capture_output=True,text=True,check=True,timeout=20)
            result=json.loads(process.stdout)
            self.assertEqual(result['status'],'verified',result.get('errors'));self.assertEqual(result['errors'],[])
            self.assertEqual(result['fact_count'],5)
            for expected in ['3.12','9.35','103.89','3.89']:self.assertIn(expected,result['markdown'])
            prefixes.append(result['markdown'].split(pad)[0])
        self.assertEqual(prefixes[0],prefixes[1]);self.assertEqual(prefixes[1],prefixes[2])
    def test_real_kernel_retains_wide_exact_sum_and_bounds_numeric_ingress(self):
        import json, subprocess
        source={'manifest':{'columns':[{'name':'a','type':'NUMERIC(120,2)'}]},'rows':[{'a':'9'*100+'.01'},{'a':'0.02'}]}
        candidate={'schema_version':1,'markdown':'{{fact:total}}','facts':{'total':fact(aggregate('sum','a'))}}
        def invoke(data):
            return json.loads(subprocess.run([sys.executable,'-E','-s','-B',str(root/'src/result-agent/verification/kernel.py')],
                       input=data,capture_output=True,text=True,check=True,timeout=20).stdout)
        request={'envelope':source,'candidate':candidate,'partial':False}
        result=invoke(json.dumps(request))
        self.assertEqual(result['status'],'verified');self.assertIn(format(int('9'*100),',')+'.03',result['markdown'])
        source['rows']=[{'a':'SYNTH_LONG_NUMBER'}]
        raw=json.dumps(request)
        self.assertEqual(invoke(raw.replace('SYNTH_LONG_NUMBER','9'*4097))['status'],'repair')
        self.assertEqual(invoke(raw.replace('"SYNTH_LONG_NUMBER"','9'*4097+'.1'))['status'],'repair')
        # Small magnitude isolates the text-length guard from exponent limits.
        long_fraction='1.'+'2'*4095
        self.assertEqual(invoke(raw.replace('SYNTH_LONG_NUMBER',long_fraction))['status'],'repair')
        self.assertEqual(invoke(raw.replace('"SYNTH_LONG_NUMBER"',long_fraction))['status'],'repair')
    def test_independent_sqlite_integer_reference(self):
        import sqlite3
        db=sqlite3.connect(':memory:')
        db.execute('create table source(day text, cents integer, count integer)')
        db.executemany('insert into source values(?,?,?)',[(r['day'],int(Decimal(r['amount'])*100),r['count']) for r in rows])
        total,low,high,n=db.execute('select sum(cents),min(cents),max(cents),count(*) from source').fetchone()
        self.assertEqual(self.e.fact(aggregate('sum')).value,Decimal(total)/100)
        self.assertEqual(self.e.fact(aggregate('min')).value,Decimal(low)/100)
        self.assertEqual(self.e.fact(aggregate('max')).value,Decimal(high)/100)
        self.assertEqual(self.e.fact({'op':'count','input':SOURCE}).value,n)
        expected=db.execute('select day from source where cents=(select min(cents) from source)').fetchall()
        self.assertEqual(self.e.fact(aggregate('argmin',dimensions=['day'])).value['dimensions'],[{'day':r[0]} for r in expected])
        db.close()
    def test_filter_range_and_actual_scope(self):
        relation={'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'channel','value':'A'}}
        v=self.e.fact(aggregate('range','count',input=relation))
        self.assertEqual(v.value,[Decimal(2),Decimal(5)])
        self.assertIn('channel = "A"',v.label)
    def test_ties_and_nulls_are_explicit(self):
        e=Engine({'manifest':{'columns':[{'name':'a'},{'name':'day'}]},'rows':[{'a':'3','day':'a'},{'a':3,'day':'b'},{'a':None,'day':'c'}]})
        v=e.fact(aggregate('argmax','a',dimensions=['day']))
        self.assertEqual(len(v.value['dimensions']),2)
        self.assertIn('忽略空值',v.label)
    def test_zero_denominator_and_empty_not_guessed(self):
        e=Engine({'manifest':{'columns':[{'name':'a'}]},'rows':[]})
        with self.assertRaises(Invalid): e.fact(aggregate('sum','a'))
        self.assertEqual(e.fact({'op':'count','input':SOURCE}).value,0)
        e=Engine({'manifest':{'columns':[{'name':'a'}]},'rows':[{'a':0}]})
        with self.assertRaises(Invalid): e.fact({'op':'divide','left':aggregate('sum','a'),'right':aggregate('sum','a')})
    def test_group_select_sort_and_limit_keep_program_labels(self):
        group={'op':'aggregate','input':SOURCE,'group_by':['channel'],'columns':{'total':{'op':'sum','column':'amount'},'n':{'op':'count'}}}
        table=self.e.table({'op':'limit','count':1,'input':{'op':'sort','by':[{'column':'total','descending':True}],'input':group}})
        self.assertEqual(table.rows[0]['channel'],'B')
        self.assertEqual(table.labels['total'],'amount 合计')
        self.assertIn('前 1 行',table.scope)
        text=render_table(table)
        self.assertIn('392.75',text)
        self.assertNotIn('total |',text)
    def test_weekday_has_no_model_written_calendar_label(self):
        t=self.e.table({'op':'select','input':SOURCE,'columns':{'day':{'op':'field','column':'day'},'weekday':{'op':'weekday','column':'day'}}})
        self.assertEqual(t.rows[0]['weekday'],'星期一')
        self.assertEqual(t.rows[2]['weekday'],'星期三')
    def test_missing_reference_cannot_pass(self):
        c=doc();c['markdown']='{{fact:absent}}'
        self.assertEqual(evaluate(envelope,c)['status'],'repair')
    def test_common_chinese_transition_is_not_a_data_numeral(self):
        c=doc();c['markdown']='这一变化值得进一步关注。 {{fact:peak}}'
        self.assertEqual(evaluate(envelope,c)['status'],'verified')
    def test_string_identifier_cannot_be_reformatted_as_number(self):
        e=Engine({'manifest':{'columns':[{'name':'id','type':'String'}]},'rows':[{'id':'001'},{'id':'002'}]})
        self.assertIn('001', render_table(e.source,formatting={'id':{'places':0}}))
        self.assertIn('001',render_table(e.source))
    def test_false_metric_labels_and_model_tables_not_accepted(self):
        c=doc();c['facts']['peak']['title']='count'
        self.assertEqual(evaluate(envelope,c)['status'],'repair')
        image=doc();image['markdown']='![not-bound](custom.png) '+image['markdown']
        self.assertEqual(evaluate(envelope,image)['status'],'repair')
        c=doc();c['markdown']='| x |\n| -- |\n| fake | {{fact:peak}}'
        self.assertEqual(evaluate(envelope,c)['status'],'repair')
    def test_unapproved_keys_not_executed(self):
        c=doc();c['facts']['peak']['expression']['unit']='USD'
        self.assertEqual(evaluate(envelope,c)['status'],'repair')
    def test_raw_identifiers_and_html_are_escaped(self):
        t=Engine({'manifest':{'columns':[{'name':'id'}]},'rows':[{'id':'001'},{'id':'<script>|{{fact:x}}'}]}).source
        text=render_table(t)
        self.assertIn('001',text);self.assertNotIn('<script>',text);self.assertNotIn('{{fact:x}}',text)
    def test_common_chart_uses_the_same_rows_and_generic_combination(self):
        t=self.e.source
        c={'id':'mixed','scope':t.scope,'rows':t.rows,'labels':t.labels,'units':t.units,'x':'day','series':[{'column':'amount','kind':'bar'},{'column':'count','kind':'line'}]}
        figure, axes=build_figure(c)
        self.assertEqual(len(axes),2)
        self.assertEqual([p.get_height() for p in axes[0].patches],[float(r['amount']) for r in rows])
        self.assertEqual(list(axes[1].lines[0].get_ydata()),[r['count'] for r in rows])
        self.assertEqual([x.get_text() for x in axes[0].get_xticklabels()],[r['day'] for r in rows])
        from matplotlib import pyplot as plt
        plt.close(figure)
    def test_decimal_source_sort_uses_trusted_type_not_lexicographic_order(self):
        source={'manifest':{'columns':[{'name':'amount','type':'Decimal(20,2)'}]},'rows':[{'amount':'100.00'},{'amount':'9.00'}]}
        t=Engine(source).table({'op':'limit','count':1,'input':{'op':'sort','input':SOURCE,'by':[{'column':'amount','descending':True}]}})
        self.assertEqual(t.rows[0]['amount'],'100.00')
        source['manifest']['columns']=[{'name':'amount'}]
        source['manifest']['context']={'returned_columns':[{'name':'amount','type':'Nullable(Decimal(20,2))'}]}
        t=Engine(source).table({'op':'sort','input':SOURCE,'by':[{'column':'amount','descending':True}]})
        self.assertEqual(t.rows[0]['amount'],'100.00')
        self.assertIn('按数值',t.scope)
        filtered=Engine(source).table({'op':'filter','input':SOURCE,'condition':{'op':'gt','column':'amount','value':'10'}})
        self.assertEqual([r['amount'] for r in filtered.rows],['100.00'])
    def test_unknown_identifier_sort_does_not_guess_numeric(self):
        e=Engine({'manifest':{'columns':[{'name':'id','type':'String'}]},'rows':[{'id':'001'},{'id':'10'},{'id':'9'}]})
        t=e.table({'op':'sort','input':SOURCE,'by':[{'column':'id'}]})
        self.assertEqual([r['id'] for r in t.rows],['001','10','9'])
    def test_chart_carries_filter_scope_in_the_actual_figure(self):
        t=self.e.table({'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'channel','value':'A'}})
        binding={'scope':t.scope,'rows':t.rows,'labels':t.labels,'units':t.units,'x':'day','series':[{'column':'amount','kind':'line'}]}
        figure,axes=build_figure(binding)
        self.assertIn('channel = "A"',figure._suptitle.get_text())
        self.assertEqual(len(axes[0].lines[0].get_ydata()),2)
        from matplotlib import pyplot as plt
        plt.close(figure)
    def test_numeric_distinct_and_groups_respect_trusted_type(self):
        e=Engine({'manifest':{'columns':[{'name':'a','type':'Decimal(20,2)'}]},'rows':[{'a':'2'},{'a':'2.0'},{'a':2}]})
        self.assertEqual(e.fact(aggregate('count_distinct','a')).value,1)
        t=e.table({'op':'aggregate','input':SOURCE,'group_by':['a'],'columns':{'n':{'op':'count'}}})
        self.assertEqual(len(t.rows),1);self.assertEqual(t.rows[0]['n'],3)
        distinct=e.table({'op':'aggregate','input':SOURCE,'group_by':[],'columns':{'n':{'op':'count_distinct','column':'a'}}})
        self.assertEqual(distinct.rows[0]['n'],1)
    def test_sql_numeric_type_aliases_are_not_lexical(self):
        for dtype in ['DECIMAL(18,2)','decimal(18, 2)','BIGINT','INTEGER','DOUBLE PRECISION','Nullable(Decimal(20,2))']:
            with self.subTest(dtype=dtype):
                e=Engine({'manifest':{'columns':[{'name':'a','type':dtype}]},'rows':[{'a':'9'},{'a':'100'}]})
                t=e.table({'op':'sort','input':SOURCE,'by':[{'column':'a','descending':True}]})
                self.assertEqual(t.rows[0]['a'],'100')
                t=e.table({'op':'filter','input':SOURCE,'condition':{'op':'gt','column':'a','value':'10'}})
                self.assertEqual([r['a'] for r in t.rows],['100'])
    def test_null_comparison_is_not_treated_as_a_valid_inequality(self):
        e=Engine({'manifest':{'columns':[{'name':'a','type':'String'}]},'rows':[{'a':None},{'a':'x'},{'a':'y'}]})
        t=e.table({'op':'filter','input':SOURCE,'condition':{'op':'ne','column':'a','value':'x'}})
        self.assertEqual(t.rows,[{'a':'y'}])
    def test_host_granted_resource_link_is_metadata_not_a_data_number(self):
        c=doc();c['markdown']='资源链接 [打开](https://example.test/resource123) '+c['markdown']
        self.assertEqual(evaluate(envelope,c,resource_urls=['https://example.test/resource123'])['status'],'verified')
        self.assertEqual(evaluate(envelope,c)['status'],'repair')
    def test_free_explanation_does_not_get_a_numeric_certification(self):
        c={'schema_version':1,'markdown':'这一变化值得进一步关注。','facts':{},'tables':{},'charts':{}}
        r=evaluate(envelope,c)
        self.assertEqual(r['status'],'not_applicable')
        self.assertIn('文字解释不属于程序认证范围',r['markdown'])
    def test_numeric_comparison_follows_column_type(self):
        relation={'op':'filter','input':SOURCE,'condition':{'op':'gt','column':'amount','value':'200','numeric':True}}
        typed = Engine({'manifest':{'columns':[{'name':c,'type':'Decimal(18,2)' if c=='amount' else 'String'} for c in rows[0]]},'rows':rows})
        self.assertEqual(len(typed.table(relation).rows),1)

    def test_light_formats_only_and_omission_preserves_independent_prose(self):
        text = ('一个枚举值，一笔账目，金额最高的一天，两个指标。最近 7 天，第 3 名。'
                '日期 2036-02-03 至 2036-02-09，也可写 2036.02.03。'
                '金额 999.99 元，比例 12.3%，大数 8,765，整数金额 42元。USD999.99。结论保留。')
        result = evaluate(envelope, {'schema_version':1, 'markdown':text})
        self.assertEqual(result['status'],'partial')
        self.assertIn('一个枚举值，一笔账目，金额最高的一天，两个指标。最近 7 天，第 3 名。',result['markdown'])
        self.assertIn('2036.02.03',result['markdown'])
        self.assertIn('结论保留。',result['markdown']);self.assertNotIn('整数金额',result['markdown'])
        self.assertNotIn('（未核验）',result['markdown'])
        self.assertEqual(result['errors'],[{'kind':'narrative','code':'unbound_quantitative_text'}])

    def test_source_and_computed_values_match_display_rounding_without_semantics(self):
        # Independent values from a fixed integer-cent construction. The test
        # intentionally swaps prose labels: matching is not semantic proof.
        source={'manifest':{'columns':[{'name':'a','type':'Decimal(18,4)'},{'name':'b','type':'Int64'}]},
                'rows':[{'a':'1234.5678','b':4},{'a':'65.4322','b':6}]}
        relation={'op':'aggregate','input':SOURCE,'group_by':[], 'columns':{'avg':{'op':'mean','column':'a'}}}
        candidate={'schema_version':1,'markdown':'1,234.57；1.23K；0.001235M；1,300.00；650.00；10%；130万元。',
                   'facts':{'sum':fact(aggregate('sum','a'))},'tables':{'t':{'expression':relation}}}
        result=evaluate(source,candidate)
        self.assertEqual(result['status'],'partial')
        for token in ['1,234.57','1.23K','0.001235M','1,300.00','650.00']:
            self.assertIn(token,result['markdown'])
        self.assertNotIn('10%',result['markdown']);self.assertNotIn('130万元',result['markdown'])
        candidate['markdown']='任意标签：1,234.57。源值存在不证明标签正确。'
        self.assertEqual(evaluate(source,candidate)['status'],'verified')
        # Tiny negative rounding and explicit currency scale stay exact.
        source['rows']=[{'a':'-0.0050','b':1},{'a':'120000.0000','b':2}]
        result=evaluate(source,{'schema_version':1,'markdown':'-0.01，12万元，12.00万。'})
        self.assertEqual(result['status'],'verified')

    def test_numeric_operations_ignore_units_and_storage_families(self):
        source={'manifest':{'columns':[{'name':'a','type':'Decimal(18,2)','unit':'USD'},
                                      {'name':'b','type':'UInt64','unit':'EUR'}]},'rows':[{'a':'10.50','b':2}]}
        e=Engine(source)
        for op,expected in [('add','12.50'),('subtract','8.50'),('multiply','21.00'),('divide','5.25'),('percent','525')]:
            v=e.fact({'op':op,'left':aggregate('sum','a'),'right':aggregate('sum','b')})
            self.assertEqual(v.value,Decimal(expected))
            rendered=render_fact(v,{})
            for forbidden in ['倍','未确认','USD','EUR']: self.assertNotIn(forbidden,rendered)
        with self.assertRaises(Invalid):
            e.fact({'op':'divide','left':aggregate('sum','a'),'right':{'op':'count','input':{'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'b','value':999}}}})

    def test_invalid_definition_is_local_but_numbers_are_only_marked(self):
        c=doc();c['markdown']='摘要保留，金额 999.99。\n\n{{fact:peak}}\n\n{{table:bad}}\n\n建议保留。'
        c['tables']={'bad':{'expression':{'op':'not_supported'}}}
        result=evaluate(envelope,c,True)
        self.assertIn('摘要保留。',result['markdown'])
        self.assertIn('建议保留',result['markdown']);self.assertIn('264.00',result['markdown'])
        self.assertNotIn('{{table:bad}}',result['markdown'])
        incomplete={'manifest':{**envelope['manifest'],'truncated':True},'rows':rows}
        self.assertEqual(evaluate(incomplete,doc())['status'],'partial')
        self.assertIn('不能作为全量',evaluate(incomplete,doc())['markdown'])

    def test_inline_facts_are_values_without_expression_or_range_tags(self):
        source={'manifest':{'columns':[{'name':'group','type':'String'},{'name':'a','type':'Decimal(18,2)'},{'name':'b','type':'UInt64'}]},
                'rows':[{'group':'SYNTH_R','a':'42.00','b':24}]}
        selected={'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'group','value':'SYNTH_R'}}
        current=aggregate('sum','a',selected);previous=aggregate('sum','b',selected)
        ratio={'op':'percent','left':current,'right':previous}
        growth={'op':'percent','left':{'op':'subtract','left':current,'right':previous},'right':previous}
        candidate={'schema_version':1,'markdown':'本期为上期的 {{fact:ratio}}，增长 {{fact:growth}}；返回 {{fact:n}} 条。',
                   'facts':{'ratio':{'expression':ratio},'growth':{'expression':growth},'n':{'expression':{'op':'count','input':SOURCE}}}}
        result=evaluate(source,candidate)
        self.assertEqual(result['status'],'verified')
        body,notice=result['markdown'].split('\n\n'+NUMERIC_NOTICE)
        self.assertEqual(body,'本期为上期的 175.00%，增长 75.00%；返回 1 条。')
        for unwanted in ['合计','原值','占比','〔范围','SYNTH','行 条']:
            self.assertNotIn(unwanted,body)
        self.assertEqual(notice,'')
        self.assertGreater(result['source_audit']['count'],0)
        self.assertEqual(Engine(source).fact(growth).value,Decimal('75'))
        # This arithmetic label is deliberately neutral: a ratio does not
        # become a growth rate just because its value was program-calculated.
        self.assertEqual(Engine(source).fact(ratio).value,Decimal('175'))

    def test_display_scales_deduplicate_adjacent_model_units_and_cap_places(self):
        source={'manifest':{'columns':[{'name':'a','type':'Decimal(18,4)'}]},'rows':[{'a':'12345.6789'}]}
        for scale,noun,expected in [('万','笔','1.23万笔'),('万','元','1.23万元'),('亿','元','0.00亿元')]:
            for places in [None,0,1,2,8]:
                fmt={'scale':scale,**({'places':places} if places is not None else {})}
                value=display('12345.6789',fmt)
                candidate={'schema_version':1,'markdown':'数值 {{fact:x}} '+scale+noun+'。',
                           'facts':{'x':{'expression':aggregate('sum','a'),'format':fmt}}}
                result=evaluate(source,candidate)
                self.assertEqual(result['status'],'verified')
                body=result['markdown'].split('\n\n'+NUMERIC_NOTICE)[0]
                self.assertEqual(body,'数值 '+value+noun+'。')
                self.assertNotIn(scale+' '+scale,body)
                self.assertLessEqual(len(value[:-1].partition('.')[2]),2)
                if places is None or places>=2:self.assertIn(expected,body)
        self.assertEqual(Engine(source).fact(aggregate('sum','a')).value,Decimal('12345.6789'))
        self.assertEqual(display('12345.6789'), '12,345.6789')
        table=render_table(Engine(source).source,formatting={'a':{'scale':'万','places':8}})
        self.assertIn('1.23万',table);self.assertNotIn('1.23456789万',table)

    def test_partial_and_capacity_paths_preserve_complete_bold_spans(self):
        for marker in ['**','__']:
            opening=marker+'主要结论。\n后续解释同样保留。'+marker
            candidate={'schema_version':1,'markdown':opening+'\n\n{{table:bad}}\n\n后续建议。',
                       'tables':{'bad':{'expression':{'op':'unsupported'}}}}
            result=evaluate(envelope,candidate,True)
            self.assertIn(opening,result['markdown']);self.assertEqual(result['markdown'].count(marker),2)
            self.assertIn('后续建议',result['markdown']);self.assertNotIn('{{table:bad}}',result['markdown'])
            candidate={'schema_version':1,'markdown':opening+'\n\n'+'q'*49000+'\n\n{{table:t}}',
                       'tables':{'t':{'expression':SOURCE}}}
            result=evaluate(envelope,candidate,True)
            self.assertEqual(result['status'],'partial');self.assertIn(opening,result['markdown'])
            self.assertEqual(result['markdown'].count(marker),2)
            self.assertIn('| day |',result['markdown'])

    def test_single_brace_references_resolve_or_are_removed_without_leaking(self):
        candidate=doc()
        candidate['markdown']='摘要。{fact:peak}\n\n{table:t}\n\n{chart:c}'
        candidate['tables']={'t':{'expression':SOURCE}}
        candidate['charts']={'c':{'expression':SOURCE,'x':'day','series':[{'column':'amount','kind':'line'}]}}
        result=evaluate(envelope,candidate)
        self.assertEqual(result['status'],'verified')
        self.assertEqual(result['fact_count'],1);self.assertEqual(result['table_count'],1);self.assertEqual(len(result['charts']),1)
        self.assertIn('264.00',result['markdown'])
        for marker in ['{fact:', '{table:', '{chart:']:self.assertNotIn(marker,result['markdown'])
        for missing in ['{fact:missing}', '{table:invalid-key}', '{chart:missing}']:
            result=evaluate(envelope,{'schema_version':1,'markdown':'保留摘要。\n\n坏引用'+missing+'。\n\n保留建议。'},True)
            self.assertEqual(result['status'],'partial')
            self.assertIn('保留摘要',result['markdown']);self.assertIn('保留建议',result['markdown'])
            self.assertNotIn(missing,result['markdown'])
            if missing.startswith('{fact:'): self.assertNotIn('坏引用',result['markdown'])
            else: self.assertIn('坏引用。',result['markdown'])

    def test_partial_join_keeps_headings_and_unpaired_strong_does_not_swallow_prose(self):
        for marker in ['**','__']:
            candidate={'schema_version':1,'markdown':'未配对 '+marker+'摘要。\n\n{{table:bad}}\n## 每日概况\n\n继续说明。',
                       'tables':{'bad':{'expression':{'op':'unsupported'}}}}
            result=evaluate(envelope,candidate,True)
            self.assertEqual(result['status'],'partial')
            self.assertIn('摘要。\n\n\n## 每日概况\n\n继续说明。',result['markdown'])
            self.assertNotIn('分析部分未能通过核验',result['markdown'])
            self.assertNotIn('。##',result['markdown'])
        # A delimiter in a later paragraph cannot close an earlier stray one.
        candidate={'schema_version':1,'markdown':'开头 **未配对。\n\n删除{{fact:missing}}。\n\n**完整摘要。\n完整说明。**\n\n## 后续建议'}
        result=evaluate(envelope,candidate,True)
        self.assertIn('**完整摘要。\n完整说明。**',result['markdown'])
        self.assertIn('\n\n## 后续建议',result['markdown'])
        self.assertNotIn('分析部分未能通过核验',result['markdown'])

    def test_extrema_dimensions_only_show_values_and_nested_scope_notes_deduplicate(self):
        source={'manifest':{'columns':[{'name':'day','type':'Date'},{'name':'a','type':'Decimal(18,2)'}]},
                'rows':[{'day':'2037-04-01','a':'3.25'},{'day':'2037-04-02','a':'7.50'}]}
        peak=Engine(source).fact(aggregate('argmax','a',dimensions=['day']))
        self.assertEqual(render_fact(peak,{}),'7.50（2037-04-02）')
        filtered={'op':'filter','input':SOURCE,'condition':{'op':'ge','column':'a','value':'3.00'}}
        branch=aggregate('sum','a',filtered)
        nested={'op':'divide','left':{'op':'subtract','left':{'op':'add','left':branch,'right':aggregate('sum','a')},'right':branch},'right':branch}
        result=evaluate(source,{'schema_version':1,'markdown':'结果 {{fact:x}}。','facts':{'x':{'expression':nested}}})
        self.assertEqual(result['status'],'verified')
        self.assertNotIn('筛选：',result['markdown'])
        simple=evaluate(source,{'schema_version':1,'markdown':'结果 {{fact:x}}。','facts':{'x':{'expression':branch}}})
        self.assertEqual(result['source_audit'],simple['source_audit'])
        self.assertNotIn('左项：',result['markdown']);self.assertNotIn('右项：',result['markdown'])

    # Independent fixture: a=7.25*n, b=5*n, n=1..3; no observed query values.
    def compatibility_source(self):
        return {'manifest': {'schema_version': 1, 'columns': [
            {'name': 'day', 'type': 'String'}, {'name': 'group', 'type': 'String'},
            {'name': 'a', 'type': 'Decimal(18,2)'}, {'name': 'b', 'type': 'Decimal(18,2)'}],
            'row_count': 3, 'truncated': False},
            'rows': [{'day': f'2039-06-0{n}', 'group': f'SYNTH_{n}',
                      'a': str(Decimal('7.25')*n), 'b': str(Decimal(5)*n)} for n in range(1,4)]}

    def test_single_cell_aggregate_fact_matches_explicit_value(self):
        source = self.compatibility_source()
        relation = {'op':'aggregate','input':SOURCE,'group_by':[],
                    'columns':{'total':{'op':'sum','column':'a'}}}
        direct = Engine(source).fact(relation)
        explicit = Engine(source).fact({'op':'value','input':relation,'column':'total'})
        self.assertEqual(direct, explicit)
        self.assertEqual(direct.value, Decimal('43.50'))
        for ambiguous in [{**relation,'group_by':['group']},
                          {**relation,'columns':{**relation['columns'],'other':{'op':'sum','column':'b'}}}]:
            result = evaluate(source, {'schema_version':1,'markdown':'Keep {{fact:x}} here.\n\nNext paragraph.',
                                      'facts':{'x':fact(ambiguous)}}, True)
            self.assertEqual(result['status'],'partial')
            self.assertNotIn('Keep',result['markdown']);self.assertIn('Next paragraph.',result['markdown'])
            self.assertEqual(result['fact_count'],0)

    def test_outer_input_fields_resolve_one_row_and_reject_ambiguous_selection_locally(self):
        source = self.compatibility_source()
        selected = {'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'group','value':'SYNTH_2'}}
        field = lambda col: {'op':'field','column':col}
        expression = {'op':'percent','left':{'op':'subtract','left':field('a'),'right':field('b')},'right':field('b')}
        candidate = {'schema_version':1,'markdown':'**Conclusion**: {{fact:g}}.\n\nNext paragraph.',
                     'facts':{'g':{'expression':expression,'input':selected}}}
        result = evaluate(source,candidate,True)
        self.assertEqual(result['status'],'verified')
        self.assertIn('**Conclusion**: 45.00%.\n\nNext paragraph.',result['markdown'])
        self.assertEqual(result['fact_count'],1)
        for relation in [SOURCE,{**selected,'condition':{**selected['condition'],'value':'ABSENT'}}]:
            broken = {**candidate,'facts':{'g':{'expression':expression,'input':relation}}}
            result = evaluate(source,broken,True)
            self.assertEqual(result['status'],'partial')
            self.assertNotIn('**Conclusion**:',result['markdown']);self.assertIn('Next paragraph.',result['markdown'])
            self.assertTrue(any(e['code']=='unsupported_or_invalid_definition' for e in result['errors']))
        with self.assertRaises((Invalid,KeyError)): Engine(source).fact(field('a'))

    def test_scalar_constants_use_decimal_in_projection_and_chart(self):
        source = self.compatibility_source()
        expression = {'op':'select','input':SOURCE,'columns':{
            'day':{'op':'field','column':'day'},
            'scaled':{'op':'multiply','left':{'op':'field','column':'a'},'right':100},
            'offset':{'op':'add','left':Decimal('0.10'),'right':Decimal('0.20')}, 'constant':7}}
        table = Engine(source).table(expression)
        self.assertEqual([row['scaled'] for row in table.rows], [Decimal('725'),Decimal('1450'),Decimal('2175')])
        self.assertTrue(all(row['offset']==Decimal('0.30') and row['constant']==7 for row in table.rows))
        result = evaluate(source,{'schema_version':1,'markdown':'Chart {{chart:c}}.',
                          'charts':{'c':{'expression':expression,'x':'day','series':[{'column':'scaled','kind':'line'}]}}})
        self.assertEqual(result['status'],'verified')
        self.assertEqual(result['charts'][0]['rows'][0]['scaled'],Decimal('725'))
        for bad in [True, '100', float('inf'), float('nan')]:
            with self.assertRaises((Invalid,KeyError,TypeError,ValueError)):
                Engine(source).table({'op':'select','input':SOURCE,'columns':{'x':{'op':'multiply','left':{'op':'field','column':'a'},'right':bad}}})
        with self.assertRaises(Invalid):
            Engine(source).table({'op':'select','input':SOURCE,'columns':{'x':{'op':'divide','left':{'op':'field','column':'a'},'right':0}}})

    def test_outer_column_is_a_default_not_an_override(self):
        source = self.compatibility_source()
        candidate={'schema_version':1,'markdown':'Days {{fact:d}}.',
                   'facts':{'d':{'expression':{'op':'count_distinct','input':SOURCE},'column':'day'}}}
        result=evaluate(source,candidate)
        self.assertEqual(result['status'],'verified');self.assertIn('Days 3.',result['markdown'])
        candidate['facts']['d']['expression']['column']='day'
        candidate['facts']['d']['column']='not_a_column'
        self.assertEqual(evaluate(source,candidate)['status'],'verified')
        candidate['facts']['d']['expression'].pop('column')
        failed=evaluate(source,candidate,True)
        self.assertEqual(failed['status'],'partial');self.assertNotIn('Days',failed['markdown'])

    def test_missing_facts_drop_clauses_without_changing_other_reference_handling(self):
        source=self.compatibility_source()
        for kind in ['fact','table','chart']:
            for braces in ['{{%s:bad}}','{%s:bad}']:
                candidate={'schema_version':1,'markdown':'**结论**：甲 '+(braces%kind)+'，乙正常 1.50 元。\n\n第二段。',
                           kind+'s':{'bad':{'expression':{'op':'unsupported'}}}}
                result=evaluate(source,candidate,True)
                self.assertEqual(result['status'],'partial')
                if kind=='fact': self.assertNotIn('**结论**：甲',result['markdown'])
                else: self.assertIn('**结论**：甲',result['markdown'])
                self.assertNotIn('乙正常',result['markdown']);self.assertIn('第二段。',result['markdown'])
                self.assertNotIn('分析部分未能通过核验',result['markdown'])
                self.assertEqual(result['fact_count'],0);self.assertEqual(result['table_count'],0)
                self.assertEqual(result['charts'],[])
                self.assertTrue(any(e['code']=='missing_reference' for e in result['errors']))
        candidate={'schema_version':1,'markdown':'Safe {{fact:missing}}.\n\n[external](https://outside.invalid/)\n\nKeep this.', 'facts':{}}
        result=evaluate(source,candidate,True)
        self.assertNotIn('Safe',result['markdown']);self.assertIn('Keep this.',result['markdown'])
        self.assertNotIn('https://',result['markdown'])

    def test_omitted_numbers_drop_affected_clauses_and_keep_independent_prose(self):
        # Independent integer scores, deliberately unrelated to omitted values.
        source={'manifest':{'columns':[{'name':'score','type':'Int64'}]},'rows':[{'score':2},{'score':5}]}
        cases=[('笔数环比大涨 {{fact:missing}}%。','',1),
               ('金额（999.99万元），结论保留。','结论保留。',1),
               ('值 **((999.99%))**。','',1),
               ('我是怎么算的：以 (999.99) 元作为基数。','',1),
               ('Keep {{fact:missing}} here.','',1),
               ('旧标记（未核验）%，结论保留。','结论保留。',1),
               ('可核数 5.00%，未知（999.99%）。','可核数 5.00%。',1),
               ('区间（999.99%、888.88%）保留。','',2),
               ('7 天合计 999.99 笔、888.88元，日均 777.77万元。','',3),
               ('笔数环比大涨 999.99%（金额 888.88%）','',2),
               ('÷前日×999.99，','',1),
               ('MDR 平均稳定，费率 999.99 MDR 平均。','MDR 平均稳定。',1),
               ('KPI、MDR、万元户、元数据保留；未知 999.99 K。','KPI、MDR、万元户、元数据保留。',1),
               ('未知（999.99%，括号说明）。结论保留。','结论保留。',1)]
        for text,expected,count in cases:
            with self.subTest(text=text):
                result=evaluate(source,{'schema_version':1,'markdown':text+'\n\n第二段保留。'},True)
                self.assertEqual(result['status'],'partial')
                self.assertTrue(result['markdown'].startswith((expected+'\n\n' if expected else '')+'第二段保留。'),
                                'unavailable numeric clauses must be omitted; independent prose must remain')
                for forbidden in ['未核验）','999.99','()','（）','\ufdd0','\ufdd1']:
                    self.assertNotIn(forbidden,result['markdown'])
                self.assertEqual(result['omitted_count'],count)
                self.assertEqual(result['markdown'].count(OMISSION_NOTICE),1)
                self.assertTrue(result['markdown'].endswith(OMISSION_NOTICE))
        good=evaluate(source,{'schema_version':1,'markdown':'只有已核数 5.00%。'})
        self.assertEqual(good['omitted_count'],0);self.assertNotIn(OMISSION_NOTICE,good['markdown'])
        only=evaluate(source,{'schema_version':1,'markdown':'999.99%'},True)
        self.assertEqual(only['omitted_count'],1);self.assertNotIn('| score |',only['markdown'])
        self.assertNotIn('分析部分未能通过核验',only['markdown'])

    def test_omission_clause_cleanup_never_slices_words_or_leaves_operators(self):
        for original in ['费率 × MDR 平均', '7 天合计 × 笔、×元，日均 ×万元。',
                         '笔数环比大涨 ×%（金额 ×%）', '÷前日××，']:
            with self.subTest(original=original):
                # Only the final multiplication sign is the omitted numeric slot.
                text=original.replace('×',OMISSION) if original!='÷前日××，' else '÷前日×'+OMISSION+'，'
                self.assertEqual(remove_omissions(text),'')
        for term in ['MDR','KPI','万元户','元数据']:
            self.assertEqual(remove_omissions(term+' 正常。未知 '+OMISSION+'。'),term+' 正常。')
        untouched='**正常结论**。\n\nMDR 与元数据保持原样。'
        self.assertEqual(remove_omissions(untouched),untouched)

    def test_fact_right_integer_constants_use_decimal_and_existing_precision(self):
        # Independent cents: 225*n for n=1..7. Sum=6300 cents, mean=900 cents.
        source = {'manifest': {'columns': [{'name': 'score', 'type': 'Decimal(80,2)'}]},
                  'rows': [{'score': str(Decimal(225*n)/100)} for n in range(1, 8)]}
        total = aggregate('sum', 'score')
        engine = Engine(source)
        for divisor in [7, 7.0, Decimal('7.000')]:
            expression = {'op': 'divide', 'left': total, 'right': divisor}
            value = engine.fact(expression)
            self.assertEqual(value.value, engine.fact(aggregate('mean', 'score')).value)
            self.assertEqual(render_fact(value, {}), '9.00')
        for op, constant, expected in [('multiply', 100, Decimal(6300)), ('percent', 8, Decimal('787.5')),
                                        ('divide', -7, Decimal(-9)), ('multiply', 0, Decimal(0))]:
            with self.subTest(op=op, constant=constant):
                expression = {'op': op, 'left': total, 'right': constant}
                value = engine.fact(expression)
                self.assertEqual(value.value, expected)
                result = evaluate(source, {'schema_version': 1, 'markdown': '{{fact:computed}}',
                                          'facts': {'computed': {'expression': expression}}}, True)
                self.assertEqual(result['status'], 'verified')
                self.assertEqual(result['omitted_count'], 0)
        # Integer scaling must not round a large exact Decimal through float.
        large = {'manifest': source['manifest'], 'rows': [{'score': '1000000000000000000000000000001.25'}]}
        scaled = Engine(large).fact({'op': 'multiply', 'left': total, 'right': 1000})
        self.assertEqual(scaled.value, Decimal('1000000000000000000000000000001250'))
        # Existing combinations of data-derived branches remain available.
        nested = {'op': 'subtract', 'left': {'op': 'divide', 'left': total, 'right': 7},
                  'right': aggregate('min', 'score')}
        self.assertEqual(engine.fact(nested).value, Decimal('6.75'))
        with self.assertRaises(Invalid): engine.fact({'op': 'divide', 'left': total, 'right': 0})

    def test_fact_constants_reject_non_data_roots_positions_and_non_integer_types(self):
        source = {'manifest': {'columns': [{'name': 'score', 'type': 'Decimal(18,2)'}]},
                  'rows': [{'score': str(Decimal(225*n)/100)} for n in range(1, 8)]}
        total = aggregate('sum', 'score')
        cases = [('standalone', 7), ('explicit_literal', {'op': 'literal', 'value': 7}),
                 ('constant_only', {'op': 'divide', 'left': 14, 'right': 7})]
        for op in ['add', 'subtract']:
            cases.append((op, {'op': op, 'left': total, 'right': 7}))
        for op in ['divide', 'multiply', 'percent']:
            cases.append(('left_' + op, {'op': op, 'left': 7, 'right': total}))
            for invalid in [True, False, '7', 7.5, Decimal('7.5'), {'op': 'literal', 'value': 7}]:
                cases.append(('type_' + op, {'op': op, 'left': total, 'right': invalid}))
        for name, expression in cases:
            with self.subTest(name=name, expression=expression):
                with self.assertRaises((Invalid, KeyError, TypeError)):
                    Engine(source).fact(expression)
                result = evaluate(source, {'schema_version': 1, 'markdown': '独立结论保留。无效值 {{fact:computed}}。',
                                          'facts': {'computed': {'expression': expression}}}, True)
                self.assertEqual(result['status'], 'partial')
                self.assertEqual(result['omitted_count'], 1)
                self.assertIn('独立结论保留。', result['markdown'])
                self.assertNotIn('无效值', result['markdown'])

    def test_fact_rejected_numeric_constants_audit_literal_without_values(self):
        expression = {'op': 'add', 'left': aggregate('sum'), 'right': 123456789}
        result = evaluate(envelope, {'schema_version': 1, 'markdown': '{{fact:computed}}',
                                    'facts': {'computed': {'expression': expression}}}, True)
        error = next(e for e in result['errors'] if e['code'] == 'unsupported_or_invalid_definition')
        self.assertEqual(error['operations'], ['add', 'literal', 'source', 'sum'])
        self.assertNotIn('123456789', str(error))

    def test_stddev_population_and_sample_match_hand_variance_and_mean_precision(self):
        # Independent constructions: population [11,15,11,15] has mean 13,
        # squared deviations 4+4+4+4, variance 4. Sample [6,8,10] has mean 8,
        # squared deviations 4+0+4, variance 8/(3-1)=4. Both deviations are 2.
        def source(values):
            return {'manifest':{'columns':[{'name':'score','type':'Decimal(80,4)'}]},
                    'rows':[{'score':str(value)} for value in values]}
        population=source([Decimal(11+4*(n%2)).quantize(Decimal('0.0001')) for n in range(4)])
        sample=source([6+2*n for n in range(3)])
        for flag in [None,False]:
            expression=aggregate('stddev','score',**({} if flag is None else {'sample':flag}))
            value=Engine(population).fact(expression)
            self.assertEqual(value.value,Decimal(2),'population standard deviation must divide by n')
            self.assertEqual(render_fact(value,{}),'2.0000')
        with localcontext() as ctx:
            ctx.prec=60
            # Hand variance 16/3, sqrt rounded to thirty decimal places.
            precise=Engine(population).fact(aggregate('stddev','score',sample=True)).value
            self.assertEqual(precise.quantize(Decimal('1e-30')),Decimal('2.309401076758503058036595122008'))
        expression=aggregate('stddev','score',sample=True)
        self.assertEqual(Engine(sample).fact(expression).value,Decimal(2),'sample standard deviation must divide by n-1')
        self.assertEqual(render_fact(Engine(sample).fact(expression),{}),'2.0000')
        self.assertEqual(render_fact(Engine(sample).fact(aggregate('stddev','score')),{}),'1.6330')
        # Decimal must retain a small spread around a large common offset.
        with localcontext() as ctx:
            ctx.prec=100
            large=source([Decimal(10)**60 + Decimal(2)*sign for sign in [-1,1,-1,1]])
        self.assertEqual(Engine(large).fact(aggregate('stddev','score')).value,Decimal(2))
        grouped={'op':'aggregate','input':SOURCE,'group_by':[],
                 'columns':{'deviation':{'op':'stddev','column':'score'},'average':{'op':'mean','column':'score'}}}
        table=Engine(population).table(grouped)
        self.assertEqual(table.rows[0]['deviation'],Decimal(2));self.assertIn('deviation',table.numeric)
        self.assertEqual(table.places['deviation'],table.places['average'])
        self.assertIn('2.0000',render_table(table))
        for invalid in [0,1,'sample',None]:
            with self.assertRaises(Invalid): Engine(sample).fact(aggregate('stddev','score',sample=invalid))
        with self.assertRaises(Invalid): Engine(sample).fact(aggregate('mean','score',sample=True))

    def test_stddev_fewer_than_two_non_null_values_is_omitted(self):
        for values in [[],[None],[Decimal('9.00')],[None,Decimal('9.00')]]:
            for sample in [False,True]:
                source={'manifest':{'columns':[{'name':'score','type':'Decimal(18,2)'}]},
                        'rows':[{'score':None if value is None else str(value)} for value in values]}
                candidate={'schema_version':1,'markdown':'独立结论保留。标准差 {{fact:deviation}}。',
                           'facts':{'deviation':fact(aggregate('stddev','score',sample=sample))}}
                result=evaluate(source,candidate,True)
                self.assertEqual(result['status'],'partial')
                self.assertEqual(result['omitted_count'],1,'short input must omit stddev rather than certify zero')
                self.assertIn('独立结论保留。',result['markdown']);self.assertNotIn('标准差',result['markdown'])
                self.assertTrue(any(error['code']=='unsupported_or_invalid_definition' for error in result['errors']))

    def test_cv_divides_stddev_by_mean_and_passes_verification(self):
        source={'manifest':{'columns':[{'name':'score','type':'Decimal(18,2)'}]},
                'rows':[{'score':str(11+4*(n%2))} for n in range(4)]}
        # Population stddev=2 and mean=13, so the hand ratio 2/13 displays .1538.
        expression={'op':'divide','left':aggregate('stddev','score'),'right':aggregate('mean','score')}
        candidate={'schema_version':1,'markdown':'CV {{fact:coefficient}}。',
                   'facts':{'coefficient':{'expression':expression,'format':{'places':4}}}}
        result=evaluate(source,candidate,True)
        self.assertEqual(result['status'],'verified','CV must compose stddev and mean without a new sqrt operator')
        self.assertEqual(result['omitted_count'],0);self.assertIn('0.1538',result['markdown'])
        expression['left']['sample']=True
        # Sample variance=16/3; sqrt(16/3)/13 rounds to .1776.
        self.assertIn('0.1776',evaluate(source,candidate,True)['markdown'])

if __name__=='__main__': unittest.main()
