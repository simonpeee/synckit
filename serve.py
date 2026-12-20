"""Local preview server for Syncit. Only application assets are served."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import ssl
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
FILES = {
    '/index.html': 'text/html; charset=utf-8',
    '/assets/sync-test.mp4': 'video/mp4',
    '/assets/sync-test-500.mp4': 'video/mp4',
    '/assets/sync-test-2000.mp4': 'video/mp4',
    '/assets/theater.svg': 'image/svg+xml',
    '/src/style.css': 'text/css',
}


class Handler(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/':
            path = '/index.html'
        content_type = FILES.get(path)
        asset = ROOT / path[1:]
        # Discover browser modules on each request without exposing other files.
        if re.fullmatch(r'/src/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.mjs', path):
            asset = asset.resolve()
            if asset.parent == ROOT / 'src' and asset.suffix == '.mjs':
                content_type = 'text/javascript'
        if not content_type or not asset.is_file():
            self.send_error(404)
            return
        data = asset.read_bytes()
        # Safari may request just a few bytes to probe an MP4 before playback.
        request = re.fullmatch(r'bytes=([0-9]{1,16})-([0-9]{0,16})', self.headers.get('Range', ''))
        if request:
            start = int(request[1])
            end = min(int(request[2] or len(data)), len(data) - 1)
            if start > end:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{len(data)}')
                self.end_headers()
                return
            self.send_response(206)
            self.send_header('Content-Range', f'bytes {start}-{end}/{len(data)}')
            data = data[start:end + 1]
        else:
            self.send_response(200)
        self.send_header('Content-Type', content_type)
        if path.endswith(('.html', '.mjs', '.css')):
            self.send_header('Cache-Control', 'no-cache')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Accept-Ranges', 'bytes')
        self.end_headers()
        if self.command == 'GET':
            self.wfile.write(data)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bind', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8000)
    parser.add_argument('--cert')
    parser.add_argument('--key')
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error('Supply both --cert and --key for HTTPS.')
    with ThreadingHTTPServer((args.bind, args.port), Handler) as server:
        if args.cert:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(args.cert, args.key)
            server.socket = context.wrap_socket(server.socket, server_side=True)
        scheme = 'https' if args.cert else 'http'
        print(f'Syncit at {scheme}://{args.bind}:{args.port}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
