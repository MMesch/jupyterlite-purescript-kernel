"""Static server for local JupyterLite builds.

Every request revalidates, so a reload shows a new build instead of a stale cached one.
With --isolate it also sends COOP/COEP headers (cross-origin isolation), which
SharedArrayBuffer-based kernels need.

    python scripts/serve.py [--isolate] [--port 8000] [directory]
"""
import argparse
import functools
import http.server

parser = argparse.ArgumentParser()
parser.add_argument('directory', nargs='?', default='_output')
parser.add_argument('--port', type=int, default=8000)
parser.add_argument('--isolate', action='store_true')
args = parser.parse_args()


class NoCache(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.wasm': 'application/wasm',
        '.mjs': 'text/javascript',
    }

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        if args.isolate:
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        super().end_headers()


handler = functools.partial(NoCache, directory=args.directory)
http.server.ThreadingHTTPServer(('0.0.0.0', args.port), handler).serve_forever()
