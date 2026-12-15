// Small, self-contained workloads. Every positive case needs both a container test
// and a new HTTP response after the exported image is removed and restored.
const node = {
  'package.json': { name: 'demo-node', version: '1.0.0',
    scripts: { start: 'node server.cjs', test: 'node --test', build: 'node compile.cjs' } },
  'compile.cjs': "require('node:fs').writeFileSync('answer.txt', 'node-42')",
  'server.cjs': `const http = require('node:http');
http.createServer((q,s) => {
  if(q.url==='/health') return s.end('up');
  if(q.url==='/answer') return s.end(require('node:fs').readFileSync('answer.txt'));
  s.writeHead(404).end();
}).listen(Number(process.env.PORT || 8091), '0.0.0.0');`,
  'server.test.cjs': `const fs = require('node:fs');
require('node:test')('build artifact', () => {
  require('node:assert/strict').equal(fs.readFileSync('answer.txt','utf8'), 'node-42');
});`,
};
const python = {
  'requirements.txt': 'fastapi==0.115.12\nuvicorn==0.34.2\npytest==8.3.5\n',
  'main.py': `from fastapi import FastAPI
app = FastAPI()

@app.get("/health")
def health():
    return {"ok": True}

@app.get("/answer")
def answer():
    return {"value": 6 * 7}
`,
  'tests/test_service.py': 'from main import answer\n\ndef test_answer():\n    assert answer() == {"value":42}\n',
  'pytest.ini': '[pytest]\npythonpath = .\n',
};
const project = {
  'pyproject.toml': `[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"
[project]
name = "demo-pyproject"
version = "1.2.3"
dependencies = []
[tool.setuptools]
py-modules = ["samplelib"]
`,
  'samplelib.py': 'def answer(): return 21*2\n',
  'main.py': `import os
from http.server import HTTPServer, BaseHTTPRequestHandler
from samplelib import answer
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(str(answer()).encode())
HTTPServer(('0.0.0.0',int(os.environ['PORT'])),Handler).serve_forever()
`,
};
const go = {
  'go.mod': 'module example.org/acceptance\n\ngo 1.22\n',
  'main.go': `package main
import ("fmt"; "net/http"; "os")
func answer() int { return 6 * 7 }
func main(){
 http.HandleFunc("/health",func(w http.ResponseWriter,r *http.Request){fmt.Fprint(w,"ok")})
 http.HandleFunc("/answer",func(w http.ResponseWriter,r *http.Request){fmt.Fprint(w,answer())})
 panic(http.ListenAndServe(":"+os.Getenv("PORT"),nil))
}`,
  'main_test.go': `package main
import "testing"
func TestAnswer(t *testing.T){ if answer()!=42 { t.Fatal("answer mismatch") } }`,
};
const web = { 'index.html': '<!DOCTYPE html><title>Acceptance</title><p>static-42</p>', 'answer': 'static-42' };
const own = {
  Dockerfile: `FROM nginx:alpine
COPY dist/ /usr/share/nginx/html/
EXPOSE 80
ENTRYPOINT ["nginx"]
CMD ["-g","daemon off;"]
`,
  'dist/index.html': 'custom-42',
  'dist/answer': 'custom-42',
  '.dockerignore': 'dist\n',
  'Dockerfile.dockerignore': 'private/\n',
};
function packageManager(version) {
  return {
    files: { ...node, 'package.json': { ...node['package.json'], packageManager: version } },
    answer: 'node-42', port: 8091, health: '/health',
  };
}

export const variants = {
  pnpm: packageManager('pnpm@9.15.9'),
  yarn: packageManager('yarn@1.22.22'),
  flask: {
    files: {
      'requirements.txt': 'Flask==3.1.0\n',
      'app.py': `from flask import Flask
service = Flask(__name__)

@service.get("/health")
def health():
    return "ready"

@service.get("/answer")
def answer():
    return str(6 * 7)
`,
    },
    answer: '42', port: 8216, health: '/health',
    args: ['--port', '8216', '--test', `python -c "from app import service; assert service.test_client().get('/answer').data == b'42'"`],
  },
  mixed: {
    files: { ...node, 'requirements.txt': 'iniconfig==2.1.0\n' },
    answer: 'node-42', port: 8091, health: '/health',
    args: ['--test', `npm test && python3 -c "from importlib.metadata import version; assert version('iniconfig') == '2.1.0'"`],
  },
};

export const core = {
  node: { files: node, answer: 'node-42', port: 8091, health: '/health' },
  fastapi: { files: python, answer: '{"value":42}', port: 8080, health: '/health' },
  'fastapi-port': { files: python, answer: '{"value":42}', port: 9018, health: '/health', args: ['--port=9018'] },
  pyproject: { files: project, answer: '42', port: 8095, health: '/answer', args: ['--port','8095','--health','/answer',
    '--test', `python -c "from importlib.metadata import version; assert version('demo-pyproject') == '1.2.3'"`] },
  go: { files: go, answer: '42', port: 8092, health: '/health', args: ['--port','8092'] },
  'go-fail': { files: { ...go, 'main_test.go': go['main_test.go'].replace('!=42','!=99') },
    port: 8092, health: '/health', args: ['--port','8092'], negative: 'answer mismatch' },
  static: { files: web, answer: 'static-42', port: 8193, health: '/', args: ['--port','8193','--test','nginx -t && grep -q static-42 /usr/share/nginx/html/index.html'] },
  dockerfile: { files: own, answer: 'custom-42', port: 80, health: '/', args: ['--health','/','--test','nginx -t && grep -q custom-42 /usr/share/nginx/html/index.html'] },
  'child-dockerfile': {
    files: { ...Object.fromEntries(Object.entries(own).map(([file, data]) => ['api/' + file, data])),
      'web/index.html': 'wrong-service' },
    archive: true, answer: 'custom-42', port: 80, health: '/',
    args: ['--service=api','--health','/','--test','nginx -t && grep -q custom-42 /usr/share/nginx/html/index.html'],
  },
  monorepo: {
    files: Object.fromEntries([['api',node],['web',web]].flatMap(([folder, files]) =>
      Object.entries(files).map(([name,value]) => [folder + '/' + name, value]))),
    archive: true, answer: 'node-42', port: 8091, health: '/health', args: ['--service','api'],
  },
};
