import importlib.util
import sys
import unittest
from decimal import Decimal, localcontext
from pathlib import Path

root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root / 'src/result-agent/verification'))
from kernel import Engine, Invalid, evaluate, render_fact, render_table, display
from charts import build_figure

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
        for candidate in [None, {}, {'schema_version': 1, 'markdown': ''}, {'schema_version': 1, 'markdown': '999。'}, {'schema_version': 1, 'markdown': '{{fact:missing}}'}]:
            self.assertEqual(evaluate(envelope, candidate)['status'], 'repair')
            result = evaluate(envelope, candidate, True)
            self.assertEqual(result['status'], 'partial')
            self.assertIn('分析部分未能通过核验', result['markdown'])
            self.assertIn('84.25', result['markdown'])
            self.assertNotIn('999', result['markdown'])
            self.assertEqual(result['table_count'], 1)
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
    def test_typed_cross_column_growth_and_mixed_measure_rejection(self):
        source = {'manifest': {'columns': [{'name':'current','type':'Decimal(18,2)'},{'name':'previous','type':'Nullable(Decimal(18,2))'},
                                         {'name':'n','type':'UInt64'},{'name':'previous_n','type':'Int64'}]},
                  'rows': [{'current':'11.25','previous':'5.25','n':3,'previous_n':2}, {'current':'12.50','previous':'5.50','n':6,'previous_n':4}]}
        e = Engine(source)
        delta = {'op':'subtract','left':aggregate('sum','current'),'right':aggregate('sum','previous')}
        self.assertEqual(e.fact(delta).value, Decimal('13.00'))
        growth = {'op':'percent','left':delta,'right':aggregate('sum','previous')}
        self.assertEqual(display(e.fact(growth).value, {'places':2}), '120.93')
        self.assertIn('current', e.fact(growth).label); self.assertIn('previous', e.fact(growth).label)
        self.assertEqual(e.fact({'op':'subtract','left':aggregate('sum','n'),'right':aggregate('sum','previous_n')}).value, 3)
        for op in ['add','subtract','percent']:
            with self.assertRaises(Invalid): e.fact({'op':op,'left':aggregate('sum','current'),'right':aggregate('sum','n')})
        self.assertEqual(display(e.fact({'op':'divide','left':aggregate('sum','current'),'right':aggregate('sum','n')}).value,{'places':12}),'2.638888888889')
    def test_known_source_units_conflict_but_unknown_same_types_can_calculate(self):
        import copy
        source={'manifest':{'columns':[{'name':'current','type':'Decimal(18,2)','unit':'USD'},
                                       {'name':'previous','type':'Decimal(18,2)','unit':'EUR'},
                                       {'name':'count','type':'UInt64','unit':'笔'}]},
                'rows':[{'current':'15.25','previous':'5.25','count':2}]}
        delta={'op':'subtract','left':aggregate('sum','current'),'right':aggregate('sum','previous')}
        for op in ['add','subtract','percent']:
            with self.assertRaises(Invalid): Engine(source).fact({**delta,'op':op})
            with self.assertRaises(Invalid): Engine(source).fact({**delta,'op':op,'right':aggregate('sum','count')})
        mixed=copy.deepcopy(source)
        mixed['manifest']['columns'].append({'name':'unknown','type':'Decimal(18,2)'})
        mixed['rows'][0]['unknown']='3.75'
        for nested in [
            {'op':'add','left':{'op':'add','left':aggregate('sum','current'),'right':aggregate('sum','unknown')},'right':aggregate('sum','previous')},
            {'op':'subtract','left':aggregate('sum','current'),'right':{'op':'add','left':aggregate('sum','previous'),'right':aggregate('sum','unknown')}}]:
            with self.assertRaises(Invalid): Engine(mixed).fact(nested)
        ratio=Engine(source).fact({**delta,'op':'divide'})
        self.assertIn('USD / EUR',render_fact(ratio,{}))
        self.assertIn('USD / 笔',render_fact(Engine(source).fact({**delta,'op':'divide','right':aggregate('sum','count')}),{}))
        matching=copy.deepcopy(source);matching['manifest']['columns'][1]['unit']='USD'
        self.assertEqual(Engine(matching).fact(delta).value,Decimal('10.00'))
        mixed_type=copy.deepcopy(matching);mixed_type['manifest']['columns'][1]['type']='UInt64';mixed_type['rows'][0]['previous']='5'
        for op in ['add','subtract','percent']:
            with self.assertRaises(Invalid): Engine(mixed_type).fact({**delta,'op':op})
        unknown=copy.deepcopy(source)
        for col in unknown['manifest']['columns']: col.pop('unit')
        result=evaluate(unknown,{'schema_version':1,'markdown':'{{fact:delta}}','facts':{'delta':fact(delta)}})
        self.assertEqual(result['status'],'verified');self.assertIn('10.00',result['markdown'])
        self.assertIn('current',result['markdown']);self.assertIn('previous',result['markdown'])
        self.assertIn('单位关系未确认',result['markdown'])
    def test_derived_unit_identities_do_not_alias_delimiter_bearing_source_names(self):
        source={'manifest':{'columns':[{'name':'x 加 原字段单位：y','type':'Decimal(18,2)','unit':'USD'},
                {'name':'z','type':'Decimal(18,2)'},{'name':'x','type':'Decimal(18,2)','unit':'EUR'},
                {'name':'y 加 原字段单位：z','type':'Decimal(18,2)'}]},
                'rows':[{'x 加 原字段单位：y':'1.25','z':'2.50','x':'3.75','y 加 原字段单位：z':'5.00'}]}
        left={'op':'add','left':aggregate('sum','x 加 原字段单位：y'),'right':aggregate('sum','z')}
        right={'op':'add','left':aggregate('sum','x'),'right':aggregate('sum','y 加 原字段单位：z')}
        with self.assertRaises(Invalid): Engine(source).fact({'op':'add','left':left,'right':right})
    def test_nested_unknown_unit_metadata_has_bounded_growth(self):
        source={'manifest':{'columns':[{'name':'a','type':'Decimal(18,2)'},{'name':'b','type':'Decimal(18,2)'}]},
                'rows':[{'a':'1.25','b':'2.50'}]}
        sizes=[]
        for depth in [6,12]:
            expression=aggregate('sum','a')
            for _ in range(depth): expression={'op':'add','left':expression,'right':aggregate('sum','b')}
            value=Engine(source).fact(expression)
            self.assertEqual(value.value,Decimal('1.25')+depth*Decimal('2.50'))
            sizes.append(len(value.unit))
        self.assertLessEqual(sizes[1],sizes[0]*2)
    def test_multiple_date_dimensions_require_column_bound_count(self):
        source={'manifest':{'columns':[{'name':'a','type':'Date'},{'name':'b','type':'Date'}]},
                'rows':[{'a':'2005-01-01','b':'2005-02-01'},{'a':'2005-01-02','b':'2005-02-01'}]}
        self.assertEqual(evaluate(source,{'schema_version':1,'markdown':'本次查询有记录的2天。'})['status'],'repair')
        for column,expected in [('a','2 天'),('b','1 天')]:
            expression=aggregate('count_distinct',column)
            result=evaluate(source,{'schema_version':1,'markdown':'{{fact:days}}','facts':{'days':{'expression':expression}}})
            self.assertEqual(result['status'],'verified');self.assertIn(expected,result['markdown'])
    def test_counts_bind_object_and_filter_scope_without_claiming_complete_window(self):
        source={'manifest':{'columns':[{'name':'day','type':'Date'},{'name':'channel','type':'String'}],'truncated':True},
                'rows':[{'day':'2003-02-01','channel':'SYNTH_A'},{'day':'2003-02-01','channel':'SYNTH_B'}]}
        # Row/channel count is two, recorded date count is one.
        self.assertEqual(evaluate(source,{'schema_version':1,'markdown':'本次查询有记录的2天。'})['status'],'repair')
        self.assertEqual(evaluate(source,{'schema_version':1,'markdown':'本次查询有记录的1天。'})['status'],'partial')
        self.assertEqual(evaluate(source,{'schema_version':1,'markdown':'筛选渠道后返回2行。'})['status'],'repair')
        filtered={'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'channel','value':'SYNTH_A'}}
        c={'schema_version':1,'markdown':'{{fact:days}} {{fact:rows}} {{fact:filtered}}',
           'facts':{'days':fact(aggregate('count_distinct','day')),
                    'rows':{'expression':{'op':'count','input':SOURCE}},
                    'filtered':{'expression':{'op':'count','input':filtered}}}}
        result=evaluate(source,c)
        self.assertEqual(result['status'],'partial')
        self.assertIn('day 有记录的日期数：1.00 天',result['markdown'])
        self.assertIn('返回行数：2 行',result['markdown'])
        self.assertIn('channel =',result['markdown']);self.assertIn(r'SYNTH\_A',result['markdown'])
        self.assertIn('返回行数：1 行',result['markdown'])
        self.assertIn('不能作为全量',result['markdown'])
        self.assertEqual(evaluate(source,{'schema_version':1,'markdown':'第2名。'})['status'],'repair')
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
        with self.assertRaises(Invalid): e.table({**relation,'condition':{**relation['condition'],'value':2}})
        self.assertEqual(e.table({'op':'sort','input':SOURCE,'by':[{'column':'id','numeric':True}]}).rows,[{'id':'10'},{'id':'2'}])
    def test_small_metadata_integers_are_not_a_money_whitelist(self):
        source={'manifest':{'columns':[{'name':'day','type':'Date'},{'name':'amount','type':'Decimal(18,2)'}]},
                'rows':[{'day':'2003-01-01','amount':'10.00'},{'day':'2003-01-02','amount':'20.00'}]}
        text='本次查询有记录的2天，本次查询返回2行。\n\n1. 说明口径。\n2. 解释限制。'
        result=evaluate(source,{'schema_version':1,'markdown':text})
        self.assertEqual(result['status'],'not_applicable');self.assertIn(text,result['markdown'])
        empty={'manifest':source['manifest'],'rows':[]}
        self.assertEqual(evaluate(empty,{'schema_version':1,'markdown':'第0名。'})['status'],'repair')
        self.assertEqual(evaluate(empty,{'schema_version':1,'markdown':'本次查询返回0行。'})['status'],'not_applicable')
        for bad in ['金额2元。','金额2.00。','占比2%。','近3天。','近-2天。','第2元。','排名2%。','第2个百分点。','第2日元。','第2名元。','第2美元。','第2港币。','排名2‰。','第0名。']:
            self.assertEqual(evaluate(source,{'schema_version':1,'markdown':bad})['status'],'repair',bad)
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
        self.assertEqual(whole['status'],'verified');self.assertIn('15.00',whole['markdown']);self.assertIn('30.00 %',whole['markdown'])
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
        self.assertIn('20.00 %',render_fact(e.fact(percent),{}))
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

    def test_text_value_cannot_enter_arithmetic_even_when_its_digits_parse(self):
        source={'manifest':{'columns':[{'name':'identifier','type':'String'}]},'rows':[{'identifier':'123'}]}
        cell={'op':'value','input':SOURCE,'column':'identifier','row':0}
        for op in ['add','subtract','multiply','divide','percent']:
            with self.subTest(op=op):
                c={'schema_version':1,'markdown':'{{fact:x}}','facts':{'x':{'expression':{'op':op,'left':cell,'right':cell}}}}
                self.assertEqual(evaluate(source,c)['status'],'repair')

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
        inline=r['markdown'].split('> 核验范围：')[0]
        self.assertIn(r'SYNTH\_B',inline); self.assertNotIn('排序',inline); self.assertNotIn('第 1 行',inline)
        self.assertNotIn('%%',r['markdown']);self.assertEqual(r['markdown'].count('%'),1)
        self.assertEqual(r['markdown'].count('核验范围：'),1)
        self.assertIn('排序',r['markdown']); self.assertIn('当前顺序第 1 行',r['markdown'])

    def test_large_selected_table_is_bounded_without_discarding_other_content(self):
        source={'manifest':{'columns':[{'name':'identifier','type':'String'},{'name':'payload','type':'String'}], 'row_count':1000, 'truncated':False},
                'rows':[{'identifier':f'{i:06d}','payload':'synthetic-' + 'q'*80} for i in range(1000)]}
        c={'schema_version':1,'markdown':'摘要应保留。{{fact:n}}{{table:large}}结论仍保留。{{table:small}}',
           'facts':{'n':{'expression':{'op':'count','input':SOURCE}}},
           'tables':{'large':{'expression':SOURCE},'small':{'expression':{'op':'limit','input':SOURCE,'count':1}}}}
        r=evaluate(source,c)
        self.assertEqual(r['status'],'partial',r.get('errors'));self.assertLessEqual(len(r['markdown']),50000)
        self.assertIn('摘要应保留',r['markdown']);self.assertIn('结论仍保留',r['markdown']);self.assertIn('1,000 行',r['markdown'])
        self.assertIn('/ 1000 行',r['markdown']);self.assertNotIn('分析部分未能通过核验',r['markdown'])
        self.assertEqual(r['table_count'],2);self.assertIn('000000',r['markdown'])
        for line in r['markdown'].splitlines():
            if line.startswith('| '):self.assertTrue(line.endswith(' |'))

    def test_safe_singular_date_and_list_lines_survive_without_orphan_values(self):
        for text in ['金额最高的一天值得关注。','每一天都有记录。','某一天可能集中处理。']:
            self.assertEqual(evaluate(envelope,{'schema_version':1,'markdown':text})['status'],'not_applicable',text)
        for text in ['处理用了三天。','一天有两笔。','近7天。']:
            self.assertEqual(evaluate(envelope,{'schema_version':1,'markdown':text})['status'],'repair',text)
        c=doc();c['markdown']='1. 需要结合业务口径。\n2. 尚不能判断原因。\n错误999，{{fact:peak}}。\n后续可补充背景。'
        c['charts']={'orphan':{'expression':SOURCE,'x':'day','series':[{'column':'amount','kind':'line'}]}}
        r=evaluate(envelope,c,True)
        self.assertEqual(r['status'],'partial');self.assertIn('尚不能判断原因',r['markdown']);self.assertIn('后续可补充背景',r['markdown'])
        self.assertIn('1. 需要结合业务口径。',r['markdown']);self.assertIn('2. 尚不能判断原因。',r['markdown'])
        self.assertNotIn('264.00',r['markdown']);self.assertNotIn('999',r['markdown']);self.assertEqual(r['fact_count'],0);self.assertEqual(r['charts'],[])
        c['markdown']='安全摘要。错误999{{chart:orphan}}。后续仍可解释。'
        r=evaluate(envelope,c,True);self.assertEqual(r['charts'],[]);self.assertIn('后续仍可解释',r['markdown'])

    def test_different_output_scopes_are_mapped_in_narrative_order(self):
        source={'manifest':{'columns':[{'name':'channel','type':'String'},{'name':'amount','type':'Decimal(18,2)'}]},
                'rows':[{'channel':'SYNTH_A','amount':'10.00'},{'channel':'SYNTH_B','amount':'20.00'}]}
        def selected(value):return {'op':'filter','input':SOURCE,'condition':{'op':'eq','column':'channel','value':value}}
        c={'schema_version':1,'markdown':'先看这部分。{{table:z}}再看另一部分。{{table:a}}',
           'tables':{'a':{'expression':selected('SYNTH_B'),'columns':['amount']},'z':{'expression':selected('SYNTH_A'),'columns':['amount']}}}
        r=evaluate(source,c);self.assertEqual(r['status'],'verified',r)
        first,second=r['markdown'].split('> 核验范围：')[0].split('再看另一部分。')
        self.assertIn('〔范围 A〕',first);self.assertIn('10.00',first);self.assertNotIn('20.00',first)
        self.assertIn('〔范围 B〕',second);self.assertIn('20.00',second);self.assertNotIn('10.00',second)
        notes=r['markdown'].split('> 核验范围：')[1]
        self.assertIn(r'范围 A：筛选：channel = "SYNTH\_A"',notes)
        self.assertIn(r'范围 B：筛选：channel = "SYNTH\_B"',notes)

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

    def test_filter_type_mismatch_is_invalid_even_for_empty_or_derived_rows(self):
        for data in [[{'id': '100'}], []]:
            source = {'manifest': {'columns': [{'name': 'id', 'type': 'Nullable(String)'}]}, 'rows': data}
            for literal in [100, Decimal('100'), True, None, []]:
                for parent in [SOURCE, {'op': 'limit', 'input': SOURCE, 'count': 1},
                               {'op': 'select', 'input': SOURCE, 'columns': {'id': {'op': 'field', 'column': 'id'}}}]:
                    relation = {'op': 'filter', 'input': parent, 'condition': {'op': 'eq', 'column': 'id', 'value': literal}}
                    candidate = {'schema_version': 1, 'markdown': '{{fact:n}}', 'facts': {'n': {'expression': {'op': 'count', 'input': relation}}}}
                    self.assertEqual(evaluate(source, candidate)['status'], 'repair', (data, literal))
            valid = {'op': 'filter', 'input': SOURCE, 'condition': {'op': 'eq', 'column': 'id', 'value': '100'}}
            self.assertEqual(Engine(source).fact({'op': 'count', 'input': valid}).value, len(data))
        source = {'manifest': {'columns': [{'name': 'id', 'type': 'String'}]}, 'rows': [{'id': '100'}]}
        nested = {'op': 'filter', 'input': SOURCE, 'condition': {'op': 'or', 'conditions': [
            {'op': 'eq', 'column': 'id', 'value': '100'}, {'op': 'eq', 'column': 'id', 'value': 200}]}}
        with self.assertRaises(Invalid): Engine(source).table(nested)
        with self.assertRaises(Invalid): Engine(source).table({'op': 'filter', 'input': SOURCE, 'condition': {'op': 'eq', 'column': 'id', 'value': 100, 'numeric': True}})

    def test_blocks_are_separated_from_surrounding_prose_and_each_other(self):
        candidate = {'schema_version': 1, 'markdown': '查看结果。{{table:t}}继续说明。{{chart:c}}结束。',
                     'tables': {'t': {'expression': SOURCE}},
                     'charts': {'c': {'expression': SOURCE, 'x': 'day', 'series': [{'column': 'amount', 'kind': 'bar'}]}}}
        result = evaluate(envelope, candidate)
        self.assertEqual(result['status'], 'verified')
        self.assertIn('查看结果。\n\n| ', result['markdown'])
        self.assertEqual(result['markdown'].count('本次查询返回范围'),1)
        self.assertIn('\n\n继续说明。\n\n{{verified_chart:c}}\n\n结束。', result['markdown'])

    def test_partial_keeps_safe_summary_and_drops_only_invalid_sentences(self):
        candidate = doc()
        candidate['markdown'] = '渠道结构值得关注。错误的范围是 999。请结合口径理解。{{fact:peak}}'
        result = evaluate(envelope, candidate, True)
        self.assertEqual(result['status'], 'partial')
        self.assertIn('渠道结构值得关注。', result['markdown'])
        self.assertIn('请结合口径理解。', result['markdown'])
        self.assertNotIn('999', result['markdown'])
        self.assertEqual(result['markdown'].count('264.00'), 1)

    def test_qualitative_partial_without_facts_does_not_become_failure(self):
        candidate = {'schema_version': 1, 'markdown': '可能与结算节奏有关。1月范围待确认。请先核实口径。'}
        result = evaluate(envelope, candidate, True)
        self.assertEqual(result['status'], 'partial')
        self.assertIn('可能与结算节奏有关。', result['markdown'])
        self.assertIn('请先核实口径。', result['markdown'])
        self.assertNotIn('1月', result['markdown'])
        self.assertEqual(result['fact_count'], 0)
        for text in ['999。', '999。!']:
            result = evaluate(envelope, {'schema_version': 1, 'markdown': text}, True)
            self.assertEqual(result['status'], 'partial')
            self.assertIn('分析部分未能通过核验', result['markdown'])
            self.assertNotIn(text, result['markdown'])

    def test_partial_does_not_split_links_images_or_fences(self):
        trusted = 'https://example.test/resource123?version=456'
        candidate = doc()
        candidate['markdown'] = ('安全的摘要。错误999。参考 [打开](' + trusted + ')。'
            '外链 [打开](https://outside.invalid/path?note=ok)。'
            '![手绘](custom.png) 错误999。\n\n```text\n前言。错误999。尾注。\n```\n\n{{fact:peak}}')
        result = evaluate(envelope, candidate, True, resource_urls=[trusted])
        self.assertIn('安全的摘要。', result['markdown'])
        self.assertIn('[打开](' + trusted + ')', result['markdown'])
        self.assertIn('264.00', result['markdown'])
        for forbidden in ['outside.invalid', 'custom.png', '999', '```', '\n!\n', '前言。', '尾注。']:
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
    def test_source_units_are_not_interchangeable(self):
        with self.assertRaises(Invalid): self.e.fact({'op':'add','left':aggregate('sum'),'right':aggregate('sum','count')})
        with self.assertRaises(Invalid): self.e.fact({'op':'percent','left':aggregate('sum'),'right':aggregate('sum','count')})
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
    def test_wrong_scope_and_handwritten_values_need_repair(self):
        for prefix in ['金额最大值是 99.99 倍 ', '９９％ ', '一千万 ', 'NaN ', 'The amount grew tenfold. ', 'Only half remained. ']:
            c=doc();c['markdown']=prefix+'{{fact:peak}}'
            self.assertEqual(evaluate(envelope,c)['status'],'repair',prefix)
    def test_unsupported_method_keeps_verified_partial_not_bad_prose(self):
        c=doc();c['facts']['future']=fact({'op':'eval','code':'__import__("os")'})
        c['markdown']='model says 999 {{fact:future}} {{fact:peak}}'
        r=evaluate(envelope,c,True)
        self.assertEqual(r['status'],'partial'); self.assertIn('264.00',r['markdown'])
        self.assertNotIn('999',r['markdown']); self.assertNotIn('__import__',r['markdown'])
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
        self.assertIn('自由解释不属于程序认证范围',r['markdown'])
    def test_numeric_comparison_follows_column_type(self):
        relation={'op':'filter','input':SOURCE,'condition':{'op':'gt','column':'amount','value':'200','numeric':True}}
        typed = Engine({'manifest':{'columns':[{'name':c,'type':'Decimal(18,2)' if c=='amount' else 'String'} for c in rows[0]]},'rows':rows})
        self.assertEqual(len(typed.table(relation).rows),1)

if __name__=='__main__': unittest.main()
