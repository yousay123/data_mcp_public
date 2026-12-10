import json
import sys
import unittest
from decimal import Decimal
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src/result-agent/verification'))
from numeric_check import verify, POLICY

# Independent integer-index formula; no business records or example outputs.
ROWS = [{'amount': str(Decimal(n * 173 + 41) / 100)} for n in range(1, 7)]
ENVELOPE = {'manifest': {'columns': ['amount']}, 'rows': ROWS}
TOTAL = sum(Decimal(row['amount']) for row in ROWS)


def check(text, outputs=(), envelope=ENVELOPE, **more):
    return verify(dict(envelope=envelope, candidate=text, execution_outputs=outputs, **more))


class NumericExecutionCheck(unittest.TestCase):
    def test_total_typo_is_omitted_not_the_independent_conclusion(self):
        wrong = TOTAL / 10
        result = check(f'合计 {wrong:.2f} 元。结论仍保留。', [str(TOTAL)])
        self.assertNotIn('合计', result['markdown'])
        self.assertIn('结论仍保留', result['markdown'])
        self.assertEqual(result['omitted_count'], 1)
        self.assertEqual(check(f'合计 {TOTAL:.2f} 元。', [str(TOTAL)])['status'], 'verified')

    def test_scales_and_rounding_use_original_values(self):
        amount = Decimal(sum(n * 130003 + 37 for n in range(1, 9))) / 100
        outputs = [str(amount)]
        right = amount / 10000
        result = check(f'合计 {right:.2f} 万元。', outputs)
        self.assertEqual(result['status'], 'verified')
        wrong = right / 10
        self.assertEqual(check(f'合计 {wrong:.2f} 万元。独立结论。', outputs)['omitted_count'], 1)
        for suffix, scale in [('K',1000),('M',1000000),('亿',100000000)]:
            with self.subTest(suffix=suffix):
                self.assertEqual(check(f'合计 {amount/scale:.8f}{suffix}。',outputs)['status'],'verified')

    def test_percent_requires_observed_ratio_or_explicit_percent(self):
        ratio = Decimal(3) / 8
        self.assertEqual(check('占比 0.375%。保留结论。',[str(ratio)])['omitted_count'],1)
        self.assertEqual(check('占比 37.50%。',[str(ratio)])['status'],'verified')
        self.assertEqual(check('占比 37.50%。',['37.5%'])['status'],'verified')
        self.assertEqual(check('比值 0.375。',[str(ratio)])['status'],'verified')
        self.assertEqual(check('占比 37.50%。',['37.5'])['omitted_count'],1)

    def test_source_cells_are_evidence_without_execution(self):
        self.assertEqual(check('来源 2.14 元。')['status'],'verified')
        percent_source={'manifest':{'columns':['value']},'rows':[{'value':'37.5%'}]}
        self.assertEqual(check('占比 37.5%。',envelope=percent_source)['status'],'verified')
        self.assertEqual(check('占比 2.14%。')['omitted_count'],1)

    def test_tables_share_the_body_check_and_headers_are_free_text(self):
        result=check('| 中文表头 |\n| --- |\n| 2.14 |\n| 98765.43 |\n\n独立结论。')
        self.assertIn('中文表头',result['markdown']);self.assertIn('2.14',result['markdown'])
        self.assertNotIn('98765.43',result['markdown']);self.assertIn('独立结论',result['markdown'])
        self.assertEqual(result['omitted_count'],1)

    def test_dates_years_row_numbers_and_resource_names_are_metadata(self):
        text='1997年4月。1997-04-03。04-03。最近7天。1月。年份：1997。第9行。\n1. 独立结论。\n![图](chart-987.png)'
        result=check(text, resource_urls=['chart-987.png'])
        self.assertEqual(result['omitted_count'],0)
        self.assertIn('1997-04-03',result['markdown'])
        self.assertIn('第9行',result['markdown'])

    def test_integers_and_scientific_execution_output(self):
        result=check('合计 7000 笔。',['7e3'])
        self.assertEqual(result['status'],'verified')
        self.assertEqual(check('合计 7001 笔。',['7e3'])['omitted_count'],1)

    def test_small_plain_counts_and_ranks_remain_without_printing(self):
        # Separate fixed integer formulas for groups, display limit and rank.
        groups, top, rank = 2 * 7, 2 ** 3, 2 * 3
        text = f'共 {groups} 组。Top {top} 如下。前 {rank} 项占比高。'
        result = check(text)
        self.assertEqual(result['omitted_count'], 0)
        self.assertIn(text, result['markdown'])
        for value in ['0', '99', '+99', '-99', '0008']:
            with self.subTest(value=value):
                self.assertEqual(check(f'项目 {value} 个。')['omitted_count'], 0)

    def test_integer_boundary_and_explicit_formats_stay_checked(self):
        for text in ['100', '-100', '1001', '99.0', '0,008', '8元', '8万', '8亿', '8K', '8M', '8%', '8％', '8e0', '$8', '¥8', '￥ 8', '€8', '£8', '8 $']:
            with self.subTest(text=text):
                result = check(f'值 {text}。独立结论。')
                self.assertEqual(result['omitted_count'], 1)
                self.assertIn('独立结论', result['markdown'])

    def test_not_a_self_declared_ledger_or_formula_language(self):
        result=check('未经执行的计算 53.21。独立结论。')
        self.assertEqual(result['omitted_count'],1)
        self.assertNotIn('53.21',result['markdown'])
        self.assertEqual(result['policy'],POLICY)

    def test_incomplete_capture_disclosed_no_source_values_in_audit(self):
        result=check('来源 2.14 元。',execution_incomplete=True)
        self.assertEqual(result['status'],'partial')
        self.assertNotIn('未能采集',result['markdown'])
        self.assertTrue(any(e['code']=='execution_evidence_incomplete' for e in result['errors']))
        self.assertEqual(set(result['source_audit']),{'kinds','count','hash'})
        self.assertNotIn('2.14',json.dumps(result['source_audit']))

    def test_whole_sentence_and_list_item_omission(self):
        # Unsupported sentinel values come from independent digit patterns.
        wrong = '87654.32'
        for stop in '。！？；':
            with self.subTest(stop=stop):
                result = check(f'前半正常，错误 {wrong}、后半正常{stop}独立结论。')
                self.assertNotIn('前半正常', result['markdown'])
                self.assertNotIn('后半正常', result['markdown'])
                self.assertIn('独立结论。', result['markdown'])
        result = check(f'- 项目前句。错误 {wrong}。后句。\n  换行续句。\n- 独立项目。\n\n独立段落。')
        self.assertNotIn('项目前句', result['markdown'])
        self.assertNotIn('后句', result['markdown'])
        self.assertNotIn('换行续句', result['markdown'])
        self.assertIn('- 独立项目。', result['markdown'])
        self.assertIn('独立段落。', result['markdown'])
        for text in [f'**错误 {wrong}。保留结论**。', f'**保留结论。错误 {wrong}**。',
                     f'错误 {wrong}。保留结论，', f'错误 {wrong}。保留结论、']:
            with self.subTest(text=text):
                body = check(text)['markdown'].split('\n\n数字轻检查')[0]
                self.assertEqual(body.count('**') % 2, 0)
                self.assertFalse(any(line.rstrip().endswith(('，', '、', ',')) for line in body.splitlines()))
                self.assertIn('保留结论', body)

    def test_bold_pairs_and_plain_vertical_bar_keep_independent_sentences(self):
        lazy = check('- 错误 87654.32元。\n无缩进同项续句。\n- 独立乙。')
        self.assertNotIn('同项续句', lazy['markdown'])
        self.assertIn('- 独立乙。', lazy['markdown'])
        result = check('**错误 87654.32元。保留甲**。\n\n**独立乙**。')
        self.assertIn('保留甲。', result['markdown'])
        self.assertIn('**独立乙**。', result['markdown'])
        self.assertNotIn('保留甲**', result['markdown'])
        result = check('保留甲 | 保留乙。错误 87654.32元。独立结论。')
        self.assertIn('保留甲 | 保留乙。', result['markdown'])
        self.assertIn('独立结论。', result['markdown'])
        self.assertNotIn('错误', result['markdown'])

    def test_code_literal_stars_do_not_pair_with_bold_and_bold_comma_tail_is_cleaned(self):
        for code in ['`**`', '``**``', '```text\n**\n```', '~~~text\n**\n~~~']:
            with self.subTest(code=code):
                body = check(f'{code}\n\n**错误 87654.32元。保留甲**。\n\n**独立乙**。')['markdown']
                self.assertIn(code, body)
                self.assertIn('保留甲。', body)
                self.assertIn('**独立乙**。', body)
        body = check('错误 87654.32元。**保留甲，**')['markdown']
        self.assertIn('**保留甲**', body)
        self.assertNotIn('甲，', body)

    def test_omitted_types_count_occurrences_not_sentences_or_values(self):
        text = ('金额 87654.32元，费项 $76543.21。占比 64.32%。'
                '合计 5432笔；订单 6543单。比值 43.21。来源 2.14元。')
        result = check(text)
        self.assertEqual(result['omitted_types'], dict(amount=2, percentage=1, count=2, other=1))
        self.assertEqual(sum(result['omitted_types'].values()), result['omitted_count'])
        self.assertEqual(check('独立结论。')['omitted_types'], dict(amount=0, percentage=0, count=0, other=0))
        self.assertEqual(check('金额 123.45万。')['omitted_types']['amount'], 1)
        self.assertEqual(check('金额 123.45万元。')['omitted_types']['amount'], 1)

    def test_unchanged_fenced_code_and_prose_keep_trailing_commas(self):
        for fence in ['```', '~~~', '````', '~~~~']:
            for newline in ['\n', '\r\n']:
                with self.subTest(fence=fence, newline=newline):
                    code = newline.join([fence + 'python', 'x = [2,', '    4,', ']', '', '', '**', fence])
                    text = f'原样保留行，\n\n{code}\n\n错误 87654.32元。保留结论，'
                    result = check(text)
                    self.assertIn(code, result['markdown'])
                    self.assertIn('原样保留行，', result['markdown'])
                    self.assertIn('保留结论', result['markdown'])
                    self.assertNotIn('保留结论，', result['markdown'])
                    self.assertEqual(result['omitted_count'], 1)
        for fence in ['```', '~~~']:
            code = f'{fence}text\n**\nx = [2,\n{fence + fence[0]}'
            self.assertIn(code, check(f'错误 87654.32元。\n\n{code}')['markdown'])
            unclosed = f'{fence}text\n**\nx = [2,'
            self.assertIn(unclosed, check(f'错误 87654.32元。\n\n{unclosed}')['markdown'])
        # Code formatting protection must not turn code into unchecked evidence.
        result = check('```text\n87654.32\n```')
        self.assertEqual(result['omitted_count'], 1)
        self.assertNotIn('87654.32', result['markdown'])

    def test_bare_money_scales_are_amount_unless_a_nonmoney_unit_follows(self):
        for scale in ['万', '亿']:
            for space in ['', ' ']:
                with self.subTest(scale=scale, space=space):
                    self.assertEqual(check(f'金额 123.45{scale}。')['omitted_types']['amount'], 1)
                    for unit in ['笔', '单', '人', '户']:
                        result = check(f'数量 123.45{scale}{space}{unit}。')
                        self.assertEqual(result['omitted_types']['amount'], 0)
                        self.assertEqual(result['omitted_types']['count' if unit in ['笔', '单'] else 'other'], 1)
        self.assertEqual(check('数量 123.45K。')['omitted_types']['other'], 1)

    def test_tables_with_more_than_half_unmatched_data_rows_are_omitted(self):
        def table(values, total='合计'):
            return '| 分组 | 数值 |\n| --- | --- |\n' + '\n'.join(f'| Synthetic {i} | {value} |' for i, value in enumerate(values)) + f'\n| **{total}** | 2.14 |'
        text = '表前结论。\n\n' + table(['2.14', '87654.32', '76543.21']) + '\n\n表后结论。'
        checked = check(text)
        self.assertIn('此表数字未能核验，已省略', checked['markdown'])
        self.assertNotIn('| 分组 |', checked['markdown'])
        self.assertNotIn('Synthetic', checked['markdown'])
        self.assertIn('表前结论', checked['markdown'])
        self.assertIn('表后结论', checked['markdown'])
        self.assertEqual(checked['omitted_count'], 2)
        # Exactly half is still a partial table; totals never dilute the ratio.
        for total in ['合计', '总计', 'Total', 'Grand Total']:
            kept = check(table(['2.14', '87654.32'], total))['markdown']
            self.assertIn('| 分组 |', kept)
            self.assertIn('| Synthetic 0 |', kept)
            self.assertNotIn('| Synthetic 1 |', kept)
            self.assertNotIn('此表数字', kept)
        good = table(['2.14'])
        both = check(table(['87654.32']) + '\n\n' + good)['markdown']
        self.assertEqual(both.count('此表数字未能核验'), 1)
        self.assertIn(good, both)

    def test_free_chart_protocol_preserved_without_parsing_configuration(self):
        chart='```vega-lite\n{"width":765,"data":{"values":[{"x":1,"y":2}]}}\n```'
        result=check('结论。\n'+chart)
        self.assertIn(chart,result['markdown'])
        self.assertIn('图表未经程序核验',result['markdown'])


if __name__ == '__main__': unittest.main()
