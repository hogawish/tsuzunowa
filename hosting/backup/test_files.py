"""Fault injection for filesystem errors not reliably reproducible with Docker."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('backup_files', HERE / 'files.py')
files = importlib.util.module_from_spec(spec)
spec.loader.exec_module(files)


class FilesystemFailures(unittest.TestCase):
    def test_copy_failure_preserves_previous_inode_and_content(self):
        with tempfile.TemporaryDirectory(dir=HERE) as work:
            root = Path(work)
            src, dst, old = [root / name for name in ('src', 'dst', 'old')]
            for path in (src, dst, old):
                path.mkdir()
            (old / 'file').write_bytes(b'old')
            (src / 'file').write_bytes(b'new')
            inode = (old / 'file').stat().st_ino
            with patch.object(files.shutil, 'copyfile', side_effect=OSError('synthetic disk full')):
                with self.assertRaises(OSError):
                    files.snapshot(src, dst, old)
            self.assertEqual((old / 'file').read_bytes(), b'old')
            self.assertEqual((old / 'file').stat().st_ino, inode)
            self.assertFalse((dst / 'COMPLETE').exists())

    def test_traversal_failure_is_fatal(self):
        with tempfile.TemporaryDirectory(dir=HERE) as work:
            def broken_walk(*args, **kwargs):
                kwargs['onerror'](PermissionError('synthetic inaccessible subtree'))
                return iter(())
            with patch.object(files.os, 'walk', side_effect=broken_walk):
                with self.assertRaises(PermissionError):
                    files.inventory(Path(work))


if __name__ == '__main__':
    unittest.main()
