import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import serve


def get(path):
    request = Mock()
    request.makefile.return_value = io.BytesIO(f'GET {path} HTTP/1.0\r\n\r\n'.encode())
    response = io.BytesIO()
    request.sendall.side_effect = response.write
    serve.Handler(request, ('127.0.0.1', 0), None)
    return response.getvalue().split(b'\r\n\r\n', 1)


class PreviewServerTests(unittest.TestCase):
    def test_new_module_is_available_without_restarting(self):
        with TemporaryDirectory() as folder, patch.object(serve, 'ROOT', Path(folder)):
            src = serve.ROOT / 'src'
            src.mkdir()
            path = '/src/new-module.mjs?v=2'
            self.assertIn(b'404 Not Found', get(path)[0])
            (src / 'new-module.mjs').write_bytes(b'export const version = 2')
            headers, body = get(path)
            self.assertIn(b'200 OK', headers)
            self.assertIn(b'Content-Type: text/javascript', headers)
            self.assertEqual(body, b'export const version = 2')

    def test_module_lookup_stays_inside_src(self):
        for path in ['/tests/video-track.test.mjs', '/src/../tests/video-track.test.mjs',
                     '/src/../serve.py', '/src/.env', '/src/nested/app.mjs']:
            with self.subTest(path=path):
                self.assertIn(b'404 Not Found', get(path)[0])

    def test_versioned_browser_modules_are_served_as_javascript(self):
        for module in (serve.ROOT / 'src').glob('*.mjs'):
            with self.subTest(module=module.name):
                headers, body = get(f'/src/{module.name}?v=1')
                self.assertIn(b'200 OK', headers)
                self.assertIn(b'Content-Type: text/javascript', headers)
                self.assertEqual(body, module.read_bytes())

    def test_local_recordings_are_not_served(self):
        headers, _ = get('/tests/240_default.MOV')
        self.assertIn(b'404 Not Found', headers)
