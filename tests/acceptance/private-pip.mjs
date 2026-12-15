// Standalone Python service, installed from a short-lived, authenticated
// Simple Repository API. The wheel is assembled only in the index container.
import assert from 'node:assert/strict';
import { startRegistry } from './private-registry.mjs';

const files = {
  'requirements.txt': 'tc-private-answer==1.0.0\n',
  'main.py': `import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from tc_private_answer import multiply

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/health':
            body = b'ok'
        elif self.path == '/answer':
            body = str(multiply(6, 7)).encode()
        else:
            return self.send_error(404)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)

HTTPServer(('0.0.0.0', int(os.environ['PORT'])), Handler).serve_forever()
`,
  'verify.py': `from importlib.metadata import version
from pathlib import Path
from tc_private_answer import multiply

assert version('tc-private-answer') == '1.0.0'
assert multiply(8, 9) == 72 and multiply(6, 7) == 42
for path in ['/etc/pip.conf', '/app/pip.conf', '/run/secrets/pipconf']:
    assert not Path(path).exists()
print('Private package loaded without runtime credentials')
`,
};

const registry = String.raw`import base64
import hashlib
import io
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

token = Path('/tmp/token')
auth = 'Basic ' + base64.b64encode(b'tc:' + token.read_bytes()).decode()
token.unlink()
meta = 'tc_private_answer-1.0.0.dist-info/'
files = {
    'tc_private_answer.py': b'def multiply(a, b): return a * b\n',
    meta + 'METADATA': b'Metadata-Version: 2.1\nName: tc-private-answer\nVersion: 1.0.0\n\n',
    meta + 'WHEEL': b'Wheel-Version: 1.0\nGenerator: tc\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n',
}
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w') as package:
    record = []
    for name, content in files.items():
        package.writestr(name, content)
        digest = base64.urlsafe_b64encode(hashlib.sha256(content).digest()).rstrip(b'=').decode()
        record.append(f'{name},sha256={digest},{len(content)}')
    record.append(meta + 'RECORD,,')
    package.writestr(meta + 'RECORD', '\n'.join(record) + '\n')

wheel = buf.getvalue()
filename = 'tc_private_answer-1.0.0-py3-none-any.whl'
href = f'/packages/{filename}#sha256={hashlib.sha256(wheel).hexdigest()}'
index = f'<!doctype html><html><body><a href="{href}">{filename}</a></body></html>'.encode()

class Index(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get('Authorization') != auth:
            self.send_response(401)
            self.send_header('WWW-Authenticate', 'Basic realm="fixture"')
            self.end_headers()
            return
        if self.path == '/simple/tc-private-answer/':
            body, mime = index, 'text/html'
            Path('/tmp/metadata').write_text('metadata')
        elif self.path == '/packages/' + filename:
            body, mime = wheel, 'application/octet-stream'
            Path('/tmp/downloaded').write_text('wheel')
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

HTTPServer(('0.0.0.0', 4873), Index).serve_forever()
`;

const proof = 'Anonymous 401, authenticated Simple index + wheel, private package tested, exported layers token-free';

export function checkPrivatePipProof(name, actual) {
  assert.equal(name, 'private-pip');
  assert.equal(actual, proof);
  return actual;
}

function setup(context) {
  return startRegistry(context, {
    command: ['python:3.12-slim', 'python', '-c', registry],
    probe: '/simple/tc-private-answer/',
    secretId: 'pipconf',
    configText: ({ host, ip, token }) => [
      '[global]', 'index-url = http://tc:' + token + '@' + host + '/simple/',
      'trusted-host = ' + ip, 'disable-pip-version-check = true', 'no-input = true', 'retries = 0', '',
    ].join('\n'),
    otherCredentials: (token) => [Buffer.from('tc:' + token).toString('base64')],
    expectedRequests: 'metadatawheel',
    proof,
  });
}

export const privatePip = {
  'private-pip': { files, setup, autoStack: 'python', language: 'Python',
    args: ['--port', '8181', '--test', 'python verify.py'], port: 8181, health: '/health', answer: '42' },
};
