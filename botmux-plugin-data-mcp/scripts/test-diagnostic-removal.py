"""Synthetic descriptor-delete behavior; supported on the Python 3.9 floor."""
import os
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'src/result-agent/verification'))
import task_diagnostics as diagnostics


class DiagnosticRemoval(unittest.TestCase):
    def test_nested_tree_and_links_delete_only_owned_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outside = root / 'outside'
            outside.mkdir()
            (outside / 'canary').write_text('SYNTHETIC_OUTSIDE_CANARY')
            target = root / 'archive'
            (target / 'tmp' / 'nested').mkdir(parents=True)
            (target / 'tmp' / 'nested' / '.result').write_text('SYNTHETIC_RESULT')
            (target / 'tmp' / 'link').symlink_to(outside, target_is_directory=True)
            (root / 'top-link').symlink_to(outside, target_is_directory=True)
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                diagnostics.remove('archive', fd)
                diagnostics.remove('top-link', fd)
                diagnostics.remove('missing', fd)
                self.assertFalse(target.exists())
                self.assertFalse((root / 'top-link').is_symlink())
                self.assertEqual((outside / 'canary').read_text(), 'SYNTHETIC_OUTSIDE_CANARY')
                for invalid in ['', '.', '..', '../outside']:
                    with self.assertRaises(ValueError): diagnostics.remove(invalid, fd)
            finally: os.close(fd)

    def test_cleanup_does_not_require_a_post_python39_rmtree_signature(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'archive' / 'tmp').mkdir(parents=True)
            (root / 'archive' / 'tmp' / 'value').write_text('SYNTHETIC_COMPATIBILITY_CANARY')
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            modern = shutil.rmtree
            # Keep the actual Python 3.9 public signature on newer CI runtimes.
            def python39_rmtree(path, ignore_errors=False, onerror=None):
                return modern(path, ignore_errors=ignore_errors, onerror=onerror)
            try:
                with patch.object(shutil, 'rmtree', python39_rmtree):
                    diagnostics.remove('archive', fd)
                self.assertFalse((root / 'archive').exists())
            finally: os.close(fd)

    def test_directory_replaced_before_open_does_not_delete_replacement(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'archive').mkdir()
            (root / 'archive' / 'owned').write_text('SYNTHETIC_OLD')
            (root / 'replacement').mkdir()
            (root / 'replacement' / 'canary').write_text('SYNTHETIC_NEW')
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            original = os.open
            def swap(path, flags, *args, **kwargs):
                if path == 'archive':
                    os.rename('archive', 'moved', src_dir_fd=fd, dst_dir_fd=fd)
                    os.rename('replacement', 'archive', src_dir_fd=fd, dst_dir_fd=fd)
                return original(path, flags, *args, **kwargs)
            try:
                with patch.object(diagnostics.os, 'open', side_effect=swap):
                    with self.assertRaises(OSError): diagnostics.remove('archive', fd)
                self.assertEqual((root / 'archive' / 'canary').read_text(), 'SYNTHETIC_NEW')
                self.assertEqual((root / 'moved' / 'owned').read_text(), 'SYNTHETIC_OLD')
            finally: os.close(fd)

    def test_directory_name_swapped_before_rmdir_is_not_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'archive').mkdir()
            (root / 'replacement').mkdir()
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            original = os.listdir
            def swap(directory_fd):
                result = original(directory_fd)
                os.rename('archive', 'moved', src_dir_fd=fd, dst_dir_fd=fd)
                os.rename('replacement', 'archive', src_dir_fd=fd, dst_dir_fd=fd)
                return result
            try:
                with patch.object(diagnostics.os, 'listdir', side_effect=swap):
                    with self.assertRaises(OSError): diagnostics.remove('archive', fd)
                self.assertTrue((root / 'archive').is_dir())
                self.assertTrue((root / 'moved').is_dir())
            finally: os.close(fd)

    def test_prune_never_retries_expired_delete_against_a_new_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            name = 'a' * 32
            (root / name).mkdir()
            (root / name / 'meta.json').write_text(json.dumps({'createdAt': 1, 'ordinal': 1}))
            (root / 'replacement').mkdir()
            (root / 'replacement' / 'meta.json').write_text(json.dumps({'createdAt': diagnostics.TTL_MS + 2, 'ordinal': 2}))
            (root / 'replacement' / 'canary').write_text('SYNTHETIC_RECENT_ARCHIVE')
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            original, calls = os.open, 0
            def swap(path, flags, *args, **kwargs):
                nonlocal calls
                if path == name:
                    calls += 1
                    if calls == 2:
                        os.rename(name, 'moved', src_dir_fd=fd, dst_dir_fd=fd)
                        os.rename('replacement', name, src_dir_fd=fd, dst_dir_fd=fd)
                return original(path, flags, *args, **kwargs)
            try:
                with patch.object(diagnostics.os, 'open', side_effect=swap):
                    with self.assertRaises(OSError): diagnostics.prune(diagnostics.TTL_MS + 2, parent=fd)
                self.assertEqual((root / name / 'canary').read_text(), 'SYNTHETIC_RECENT_ARCHIVE')
                diagnostics.prune(diagnostics.TTL_MS + 2, parent=fd)
                self.assertTrue((root / name).exists())
            finally: os.close(fd)

    def test_invalid_metadata_cleanup_keeps_the_original_inode_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            name = 'b' * 32
            (root / name).mkdir()
            (root / name / 'meta.json').write_text('synthetic invalid JSON')
            (root / 'replacement').mkdir()
            (root / 'replacement' / 'meta.json').write_text(json.dumps({'createdAt': 2, 'ordinal': 2}))
            (root / 'replacement' / 'canary').write_text('SYNTHETIC_REPLACEMENT')
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            original = os.open
            def swap(path, flags, *args, **kwargs):
                if path == 'meta.json':
                    os.rename(name, 'moved', src_dir_fd=fd, dst_dir_fd=fd)
                    os.rename('replacement', name, src_dir_fd=fd, dst_dir_fd=fd)
                return original(path, flags, *args, **kwargs)
            try:
                with patch.object(diagnostics.os, 'open', side_effect=swap):
                    with self.assertRaises(OSError): diagnostics.prune(2, parent=fd)
                self.assertEqual((root / name / 'canary').read_text(), 'SYNTHETIC_REPLACEMENT')
            finally: os.close(fd)


if __name__ == '__main__': unittest.main()
