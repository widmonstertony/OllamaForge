import hashlib
import json
import runpy
import tempfile
import tomllib
import unittest
from pathlib import Path

install = runpy.run_path(str(Path(__file__).with_name('install-flash-next.py')))
configure = install['provider_config']


class FlashTests(unittest.TestCase):
    def test_provider(self):
        before = 'model = "gpt-example"\n[model_providers.ollamaforge_qwen]\nbase_url = "http://127.0.0.1:3081/v1"\n'
        fresh = configure(before)
        self.assertTrue(fresh.startswith(before))
        self.assertEqual(fresh, configure(fresh))
        legacy = fresh.replace('11441/v1', '11434/v1') + '[project]\nname = "keep this"\n'
        self.assertEqual(configure(legacy), fresh + '[project]\nname = "keep this"\n')
        self.assertNotIn('model_provider', tomllib.loads(fresh))
        for unknown in [fresh.replace('11441', '9100'), fresh + 'env_key = "OTHER_KEY"\n']:
            with self.assertRaises(ValueError):
                configure(unknown)

    def test_selection(self):
        only = install['catalog'](set())['models']
        self.assertEqual([m['slug'] for m in only], [install['FLASH']['id']])
        both = install['catalog']({install['QWEN4']})['models']
        self.assertEqual(both[0]['slug'], install['QWEN4'])
        self.assertEqual(both[1]['context_window'], 131072)
        self.assertEqual(both[1]['input_modalities'], ['text'])
        json.dumps(both)

    def test_managed_models(self):
        tags = [{'name': install['QWEN4']}, {'name': install['DFLASH']},
                {'name': 'qwen3.8-codex-64k:latest', 'remote_host': 'remote'},
                {'name': 'qwen3.8:27b'}, {'name': 'qwen3.8:cloud'}]
        self.assertEqual(install['managed_models'](tags), {install['QWEN4'], install['DFLASH']})

    def test_files(self):
        items = list(install['manifest']())
        self.assertEqual(len(set(row[0] for row in items)), 67)
        self.assertEqual(sum(row[1] for row in items), 81218913669)
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / 'weights'
            target.write_bytes(b'hello')
            install['verify'](target, 5, hashlib.sha256(b'hello').hexdigest())
            install['verify'](target, 5, hashlib.sha1(b'blob 5\0hello').hexdigest())
            with self.assertRaises(ValueError):
                install['fetch'](target, 'unused', 5, '0' * 64)
            self.assertEqual(target.read_bytes(), b'hello')


if __name__ == '__main__':
    unittest.main()
