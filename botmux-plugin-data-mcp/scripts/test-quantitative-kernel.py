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
    def setUp(self): self.e = Engine(envelope)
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
        for prefix in ['每天只有 ','金额最大值是 99.99 倍 ','最高 ','全量 ', '９９％ ', '一千万 ', 'NaN ', 'The amount grew tenfold. ', 'Only half remained. ']:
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
        with self.assertRaises(Invalid): render_table(e.source,formatting={'id':{'places':0}})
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
    def test_numeric_comparison_is_explicit(self):
        relation={'op':'filter','input':SOURCE,'condition':{'op':'gt','column':'amount','value':'200','numeric':True}}
        self.assertEqual(len(self.e.table(relation).rows),1)

if __name__=='__main__': unittest.main()
