import io
import unittest
from unittest.mock import Mock

import serve


def get(path):
    request = Mock()
    request.makefile.return_value = io.BytesIO(f'GET {path} HTTP/1.0\r\n\r\n'.encode())
    response = io.BytesIO()
    request.sendall.side_effect = response.write
    serve.Handler(request, ('127.0.0.1', 0), None)
    return response.getvalue().split(b'\r\n\r\n', 1)


class PreviewServerTests(unittest.TestCase):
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
