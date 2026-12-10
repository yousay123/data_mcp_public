"""Synthetic behavior checks; no service, result cache or model is accessed."""
from copy import deepcopy
from contextlib import redirect_stdout
from io import StringIO
from datetime import date
from decimal import Decimal
from pathlib import Path
import json
import os
import sys
import tempfile
import unittest
import subprocess

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/result-agent/python'))
import dm_analysis as dm


class Helpers(unittest.TestCase):
    def test_exact_decimal_mixed_inputs_and_no_mutation(self):
        rows = [{'amount': '9007199254740993.12'}, {'amount': Decimal('.08')}, {'amount': .1}]
        original = deepcopy(rows)
        result = dm.summarize(rows, ['amount'])
        self.assertEqual(result['totals']['amount'], Decimal('9007199254740993.30'))
        self.assertEqual(rows, original)
        self.assertEqual(result['warnings'][0]['code'], 'float_decimal_spelling')
        self.assertEqual(result['daily'], [])
        self.assertEqual(result['calendar'], {})
        huge = '9' * 100
        self.assertEqual(dm.summarize([{'a': huge}, {'a': 1}], ['a'])['totals']['a'], Decimal('1' + '0' * 100))
        self.assertEqual(dm.check([{'a': huge}, {'a': 1}], totals={'a': '1' + '0' * 100})['warnings'], [])
        capacity = dm.summarize([{'a':'1e999999999'}], ['a'])
        self.assertEqual(capacity['totals'], {})
        self.assertEqual(capacity['skipped'][0]['code'], 'unsupported_input')

    def test_unsupported_inputs_do_not_fabricate_partial_totals(self):
        for value, expected in [('bad', 'non_numeric'), (None, 'non_numeric'), (float('nan'), 'non_numeric')]:
            result = dm.summarize([{'a': '2', 'b': 1}, {'a': value, 'b': 3}], ['a', 'b'], date_col='missing')
            self.assertNotIn('a', result['totals'])
            self.assertEqual(result['totals']['b'], Decimal(4))
            self.assertIn(expected, [s['code'] for s in result['skipped']])
            self.assertIn('missing_date', [s['code'] for s in result['skipped']])
        result = dm.summarize([{'a': None}, {'a': None}], ['a'])
        self.assertEqual(result['totals'], {})
        self.assertEqual(result['skipped'][0]['code'], 'all_null')
        for rows in [None, 1, 'not rows', [{'a': 1}, None]]:
            self.assertEqual(dm.summarize(rows, ['a'])['skipped'][0]['code'], 'unsupported_input')

    def test_grouping_is_opt_in_and_top_n_preserves_other_identity(self):
        rows = [{'g': label, 'a': value} for label, value in [('other', 4), ('x', 3), ('y', 2)]]
        result = dm.summarize(rows, ['a'], group_by='g')
        self.assertEqual(len(result['groups']), 3)
        typed = dm.summarize([{'g': True, 'a': 1}, {'g': 1, 'a': 2}], ['a'], group_by='g')
        self.assertEqual(len(typed['groups']), 2)
        self.assertIs(typed['groups'][0]['group']['g'], True)
        self.assertIs(type(typed['groups'][1]['group']['g']), int)
        self.assertTrue(all('shares_pct' not in item for item in result['groups']))
        limited = dm.summarize(rows, ['a'], group_by='g', max_groups=1)
        self.assertEqual(limited['totals']['a'], Decimal(9))
        self.assertEqual(limited['groups'], [])
        self.assertEqual(limited['skipped'][0]['code'], 'group_limit')
        top = dm.summarize(rows, ['a'], group_by='g', top_n=1, rank_by='a', shares=True)
        self.assertEqual(top['groups'][0]['group'], {'g': 'other'})
        self.assertFalse(top['groups'][0]['is_other'])
        self.assertTrue(top['groups'][1]['is_other'])
        self.assertEqual(top['groups'][1]['totals']['a'], Decimal(5))
        self.assertEqual(sum(x['shares_pct']['a'] for x in top['groups']), Decimal('100.0000'))
        for kwargs in [dict(top_n=0), dict(max_groups=0)]:
            self.assertEqual(dm.summarize(rows, ['a'], group_by='g', **kwargs)['groups'], [])

    def test_top_n_requires_an_explicit_usable_rank_measure(self):
        rows = [{'g': 'x', 'a': 2}, {'g': 'y', 'a': 3}]
        for rank in [None, 'missing', 'invalid']:
            with self.subTest(rank=rank):
                source = [{**row, 'invalid': 'bad'} for row in rows]
                result = dm.summarize(source, ['a', 'invalid'], group_by='g', top_n=1, rank_by=rank)
                self.assertEqual(result['totals']['a'], Decimal(5))
                self.assertEqual(result['groups'], [])
                self.assertIn({'feature': 'groups', 'code': 'invalid_group'}, result['skipped'])

    def test_check_continues_after_each_unsupported_column(self):
        rows = [{'bad': 'bad', 'total': 2, 'share': 40}, {'bad': None, 'total': 3, 'share': 50}]
        original = deepcopy(rows)
        result = dm.check(rows, totals={'bad': 1, 'total': 99}, share_columns=['missing', 'share'])
        self.assertEqual(result['warnings'], [
            {'code': 'unsupported_input', 'column': 'bad'},
            {'code': 'total_mismatch', 'column': 'total'},
            {'code': 'unsupported_input', 'column': 'missing'},
            {'code': 'share_sum_mismatch', 'column': 'share'},
        ])
        self.assertEqual(rows, original)

    def test_dates_changes_calendar_and_zero_gaps_are_explicit(self):
        rows = [{'d': day, 'a': n} for day, n in [('2026-11-27', 0), ('2026-11-28', 2), ('2026-11-30', 4)]]
        basic = dm.summarize(rows, ['a'], date_col='d')
        self.assertEqual(basic['calendar'], {})
        self.assertTrue(all(not x['change_pct'] for x in basic['daily']))
        result = dm.summarize(rows, ['a'], date_col='d', changes=True, calendar=True)
        self.assertEqual(len(result['daily']), 3)  # no manufactured Sunday
        self.assertIsNone(result['daily'][1]['change_pct']['a'])
        self.assertEqual(result['daily'][2]['change_pct'], {})
        self.assertEqual({s['code'] for s in result['skipped']}, {'zero_baseline', 'date_gap'})
        self.assertEqual(result['calendar']['weekday']['observed_days'], 2)
        self.assertEqual(result['calendar']['weekday']['mean_per_observed_day']['a'], Decimal(2))
        for invalid in ['11/27/2026', '2026-11-27T23:00:00Z', '2026-02-30', '2026-W01-1', None]:
            self.assertEqual(dm.summarize([{'a': 2, 'd': invalid}], ['a'], date_col='d')['skipped'][0]['code'], 'invalid_date')
        self.assertEqual(dm.summarize([{'a': 2, 'd': date(2026, 1, 1)}], ['a'], date_col='d')['daily'][0]['date'], '2026-01-01')

    def test_optional_render_and_advisory_check(self):
        rows = [{'amount': Decimal('0.1')}, {'amount': Decimal('0.2')}]
        original = deepcopy(rows)
        self.assertEqual(dm.check(rows, totals={'amount': '.3'})['warnings'], [])
        self.assertEqual(dm.check(rows, totals={'amount': 99})['warnings'][0]['code'], 'total_mismatch')
        self.assertEqual(dm.check(rows, expected_rows=9)['warnings'][0]['code'], 'row_count_mismatch')
        self.assertEqual(dm.check([{'p': 40}, {'p': 60}], share_columns=['p'])['warnings'], [])
        self.assertEqual(dm.check([{'p': Decimal('1e100')}, {'p': 100}, {'p': Decimal('-1e100')}], share_columns=['p'])['warnings'], [])
        self.assertEqual(dm.check([{'p': 40}], share_columns=['p'])['warnings'][0]['code'], 'share_sum_mismatch')
        self.assertEqual(rows, original)
        self.assertEqual(dm.check(None)['warnings'][0]['code'], 'unsupported_input')
        rendered = dm.render_reply('Optional', rows=rows, columns=['amount'], evidence={'amount': '实测'})
        self.assertIn('amount【实测】', rendered)
        self.assertNotIn('我是怎么算的', rendered)
        self.assertNotIn('结论', rendered)
        self.assertNotIn('【实测】', dm.render_reply(rows=rows))
        self.assertEqual(dm.render_reply(rows=None), '')

    def test_render_reply_echoes_exact_markdown_and_returns_it(self):
        output = StringIO()
        with redirect_stdout(output):
            rendered = dm.render_reply(rows=[{'group': 'Synthetic A', 'share': '27.50%'}])
        self.assertEqual(output.getvalue(), rendered + '\n')
        self.assertIn('27.50%', rendered)
        output = StringIO()
        with redirect_stdout(output):
            self.assertEqual(dm.render_reply(rows=None), '')
        self.assertEqual(output.getvalue(), '')

    @unittest.skipUnless(hasattr(os, 'mkfifo'), 'FIFO is a POSIX case')
    def test_unread_fifo_audit_never_blocks_computation(self):
        with tempfile.TemporaryDirectory() as directory:
            fifo = Path(directory) / 'usage'
            os.mkfifo(fifo)
            env = {**os.environ, 'DM_ANALYSIS_AUDIT_FILE': str(fifo),
                   'PYTHONPATH': str(Path(dm.__file__).parent), 'PYTHONDONTWRITEBYTECODE': '1'}
            result = subprocess.run([sys.executable, '-c', "import dm_analysis as d; print(d.summarize([{'a':2}],['a'])['totals']['a'])"],
                                    env=env, capture_output=True, text=True, timeout=2)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), '2')

    def test_unsupported_chart_and_telemetry_failure_never_gate_calculation(self):
        self.assertEqual(dm.chart([], 'x', ['y'], '/not-used', kind='scatter')['skipped'][0]['code'], 'unsupported_chart')
        self.assertEqual(dm.chart(None, 'x', ['y'], '/not-used')['skipped'][0]['code'], 'unsupported_input')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'usage.jsonl'
            path.touch()
            old = os.environ.get('DM_ANALYSIS_AUDIT_FILE')
            try:
                os.environ['DM_ANALYSIS_AUDIT_FILE'] = str(path)
                dm.summarize([{'private_column': 'PRIVATE_VALUE'}], ['private_column'])
                dm.record_custom('ranking')
                dm.record_custom({'not': 'a category'})
                raw = path.read_text()
                self.assertNotIn('PRIVATE', raw)
                self.assertNotIn('private_column', raw)
                self.assertEqual(json.loads(raw.splitlines()[-1]), {'custom': 'other'})
                os.environ['DM_ANALYSIS_AUDIT_FILE'] = str(path / 'missing')
                self.assertEqual(dm.summarize([{'a': 2}], ['a'])['totals']['a'], 2)
            finally:
                if old is None:
                    os.environ.pop('DM_ANALYSIS_AUDIT_FILE', None)
                else:
                    os.environ['DM_ANALYSIS_AUDIT_FILE'] = old


if __name__ == '__main__':
    if '--sql-reference' in sys.argv:
        # Independent SQL DECIMAL reference, not an emulation of a Float64 sum.
        import duckdb
        inputs = ['9007199254740993.12', Decimal('.08'), .1]
        actual = dm.summarize([{'v': value} for value in inputs], ['v'])['totals']['v']
        con = duckdb.connect(':memory:')
        con.execute('create table fixture(v varchar)')
        con.executemany('insert into fixture values (?)', [(str(v),) for v in inputs])
        expected = con.execute('select sum(cast(v as decimal(38,4))) from fixture').fetchone()[0]
        assert actual == expected
        print('Independent SQL DECIMAL reference agrees with mixed-string/Decimal/float-spelling total')
        sys.argv.remove('--sql-reference')
    unittest.main()
