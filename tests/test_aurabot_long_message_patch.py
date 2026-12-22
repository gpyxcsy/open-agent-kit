import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('long_patch', Path(__file__).resolve().parents[1] / 'scripts/aurabot_long_message_patch.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class LongMessagePatchTests(unittest.TestCase):
    def test_transform_changes_only_length_gate(self):
        original = ('const MAX_GUARD_CHARS = 2000\n' + module.OLD + '\nif (isDegenerate(work)) reject()\n').encode()
        result = module.transform(original)
        self.assertEqual(result, original.replace(module.OLD.encode(), module.NEW.encode()))
        with self.assertRaises(ValueError):
            module.transform(result)
        with self.assertRaises(ValueError):
            module.transform(b'unsupported upstream')
        with self.assertRaises(ValueError):
            module.transform(original + original)

    def test_dry_run_apply_backup_and_reapplication(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / 'src/chat/guard.js'
            target.parent.mkdir(parents=True)
            original = (module.OLD + '\n').encode()
            target.write_bytes(original)
            expected = hashlib.sha256(original).hexdigest()
            report = module.patch(root, expected=expected)
            self.assertFalse(report['applied'])
            self.assertEqual(target.read_bytes(), original)
            self.assertEqual(len(list(target.parent.glob('*.bak'))), 0)
            report = module.patch(root, apply=True, expected=expected)
            self.assertEqual(Path(report['backup']).read_bytes(), original)
            self.assertEqual(target.read_bytes(), module.transform(original))
            with self.assertRaises(ValueError):
                module.patch(root, apply=True, expected=expected)
            self.assertEqual(len(list(target.parent.glob('*.bak'))), 1)

    def test_hash_mismatch_cannot_modify_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / 'src/chat/guard.js'
            target.parent.mkdir(parents=True)
            original = (module.OLD + '\n').encode()
            target.write_bytes(original)
            with self.assertRaises(ValueError):
                module.patch(root, apply=True)
            self.assertEqual(target.read_bytes(), original)
            self.assertEqual(list(target.parent.glob('*.bak')), [])

    def test_vm135_pinned_digest(self):
        self.assertEqual(module.GUARD_SHA256, '1677db530f87036af47a8b796cd782ff881d6f0efb86fa1fec77a0bf9d20180f')


if __name__ == '__main__':
    unittest.main()
