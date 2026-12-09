import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src/result-agent/verification'))
import rejected_definitions as store

assert os.environ.get('BOTMUX_FENCED_RUN') == '1'
# Independent technical boundaries and text canaries, never query data.
RAW = '{ "expression": {"op":"synthetic_unknown","factor":' + str(2**61+3) + '}, "note":"SYNTH_DEF_ONLY" }'
CANDIDATE = '{"markdown":"SYNTH_BODY_ONLY","rows":["SYNTH_ROW_ONLY"],"facts":{"private_key":' + RAW + '}}'
ERRORS = [{'kind': 'fact', 'id': 'private_key', 'code': 'unsupported_or_invalid_definition'}]
def task(n): return str(uuid.UUID(int=n))

class RejectedDefinitions(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.home = Path(self.temporary.name)
        self.folder = self.home / 'active-results-v1/numeric-rejections'

    def tearDown(self): self.temporary.cleanup()

    def capture(self, n=1, now=1000000, **kwargs):
        return store.capture_rejected_definitions(str(self.home), task(n), CANDIDATE, ERRORS, now=now, **kwargs)

    def test_write_only_exact_rejected_definition_and_size_limit(self):
        self.assertTrue(self.capture())
        self.assertTrue((self.folder/(task(1)+'.json')).is_file(), 'rejected definition must be captured')
        raw = (self.folder / (task(1)+'.json')).read_text()
        entries = json.loads(raw)
        self.assertEqual(set(entries[0]), {'taskId', 'kind', 'definition'})
        self.assertEqual(entries[0]['taskId'], task(1))
        self.assertEqual(entries[0]['kind'], 'fact')
        self.assertEqual(entries[0]['definition']['expression']['factor'], 2**61+3)
        self.assertIn(RAW, raw)
        for forbidden in ['SYNTH_BODY_ONLY', 'SYNTH_ROW_ONLY', 'private_key']:
            self.assertNotIn(forbidden, raw)
        big = json.dumps({'facts': {'private_key': {'payload': 'X' * (store.MAX_DEFINITION_BYTES+1)}}})
        self.assertTrue(store.capture_rejected_definitions(str(self.home), task(2), big, ERRORS, now=1000001))
        self.assertFalse((self.folder/(task(2)+'.json')).exists())
        self.assertTrue(self.capture(n=3))
        self.assertLessEqual((self.folder/(task(3)+'.json')).stat().st_size, store.MAX_TASK_BYTES)
        many = {'facts': {f'synthetic_{n}': {'payload': 'Y'*12000} for n in range(6)}}
        errors = [{**ERRORS[0], 'id': key} for key in many['facts']]
        self.assertTrue(store.capture_rejected_definitions(str(self.home), task(5), json.dumps(many), errors, now=1000001))
        payload = (self.folder/(task(5)+'.json')).read_bytes()
        self.assertLessEqual(len(payload), store.MAX_TASK_BYTES)
        self.assertGreater(len(json.loads(payload)), 0)
        self.assertLess(len(json.loads(payload)), len(many['facts']))
        for kind in ['table', 'chart']:
            candidate = json.dumps({kind+'s': {'private_key': {'expression': {'op': 'synthetic_unknown'}}}})
            error = [{**ERRORS[0], 'kind': kind}]
            self.assertTrue(store.capture_rejected_definitions(str(self.home), task(4), candidate, error, now=1000002))
            self.assertEqual(json.loads((self.folder/(task(4)+'.json')).read_text())[0]['kind'], kind)

    def test_cleanup_latest_tasks_and_expiry_without_new_rejections(self):
        for n in range(1, 25): self.assertTrue(self.capture(n, now=1000000+n))
        self.assertEqual({p.stem for p in self.folder.glob('*.json')}, {task(n) for n in range(5, 25)})
        # A partially written file left by a killed writer is removed on retry.
        (self.folder/'.tmp-orphan').write_text('partial')
        self.assertTrue(store.capture_rejected_definitions(str(self.home), task(30), None, [], now=1000024+store.MAX_AGE))
        self.assertEqual(list(self.folder.glob('*.json')), [])
        self.assertFalse((self.folder/'.tmp-orphan').exists())

    def test_permissions_paths_and_atomic_failure(self):
        previous = os.umask(0)
        try: self.assertTrue(self.capture())
        finally: os.umask(previous)
        for path in [self.folder.parent, self.folder]: self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
        self.assertTrue((self.folder/(task(1)+'.json')).is_file())
        for path in self.folder.iterdir(): self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        original = (self.folder/(task(1)+'.json')).read_bytes()
        with patch.object(store.os, 'replace', side_effect=OSError('SYNTH_PRIVATE_ERROR')):
            self.assertFalse(self.capture())
        self.assertEqual((self.folder/(task(1)+'.json')).read_bytes(), original)
        self.assertFalse(list(self.folder.glob('.tmp-*')))
        outside = self.home/'outside';outside.write_text('SYNTH_KEEP_TARGET')
        os.symlink(outside, self.folder/(task(2)+'.json'))
        self.assertTrue(self.capture(n=3));self.assertEqual(outside.read_text(), 'SYNTH_KEEP_TARGET')
        self.assertFalse((self.folder/(task(2)+'.json')).exists())
        (self.folder/'.lock').unlink();os.symlink(outside, self.folder/'.lock')
        self.assertFalse(self.capture(n=4));self.assertEqual(outside.read_text(), 'SYNTH_KEEP_TARGET')

    def test_interruption_after_commit_still_respects_task_capacity(self):
        for n in range(1, 21): self.assertTrue(self.capture(n, now=1000000+n))
        replace = store.os.replace
        def committed_then_failed(*args, **kwargs):
            replace(*args, **kwargs)
            raise OSError('SYNTH_LOST_ACK')
        with patch.object(store.os, 'replace', side_effect=committed_then_failed):
            self.assertFalse(self.capture(21, now=1000021))
        self.assertEqual({p.stem for p in self.folder.glob('*.json')}, {task(n) for n in range(2, 22)})
        self.assertFalse(list(self.folder.glob('.tmp-*')))

if __name__ == '__main__': unittest.main()
