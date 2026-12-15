// A private package is served over the daemon's bridge only, with a fresh
// synthetic bearer token. Neither the package nor the token is in the project.
import assert from 'node:assert/strict';
import { startRegistry } from './private-registry.mjs';

const files = {
  'package.json': {
    name: 'private-consumer', version: '1.0.0', private: true,
    scripts: { start: 'node server.cjs', test: 'node verify.cjs' },
    dependencies: { '@tc-private/answer': '1.0.0' },
  },
  'server.cjs': `const multiply = require('@tc-private/answer');
require('node:http').createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  if (req.url === '/answer') return res.end(String(multiply(6, 7)));
  res.writeHead(404).end();
}).listen(Number(process.env.PORT), '0.0.0.0');
`,
  'verify.cjs': `const assert = require('node:assert/strict');
const multiply = require('@tc-private/answer');
assert.equal(multiply(8, 9), 72);
assert.equal(multiply(6, 7), 42);
for (const file of ['/root/.npmrc', '/app/.npmrc', '/run/secrets/npmrc']) {
  assert.equal(require('node:fs').existsSync(file), false);
}
console.log('Private package loaded without runtime credentials');
`,
};

// Sent to the isolated registry container with node -e. No user registry,
// public npm service or real credentials are used. Record only request types.
function registry() {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const token = fs.readFileSync('/tmp/token', 'utf8');
  fs.unlinkSync('/tmp/token');
  const pkg = { name: '@tc-private/answer', version: '1.0.0', main: 'index.cjs' };
  fs.mkdirSync('/tmp/package');
  fs.writeFileSync('/tmp/package/package.json', JSON.stringify(pkg));
  fs.writeFileSync('/tmp/package/index.cjs', 'module.exports = (a, b) => a * b;');
  const tarball = require('node:child_process').execFileSync('tar', ['-czf', '-', '-C', '/tmp', 'package']);
  const integrity = 'sha512-' + crypto.createHash('sha512').update(tarball).digest('base64');
  const file = '/@tc-private/answer/-/answer-1.0.0.tgz';
  require('node:http').createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    }
    if (req.url === file) {
      fs.writeFileSync('/tmp/downloaded', 'tarball');
      return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(tarball);
    }
    if (/^\/@tc-private(?:%2f|\/)answer$/i.test(req.url)) {
      const dist = { tarball: 'http://' + req.headers.host + file, integrity };
      fs.writeFileSync('/tmp/metadata', 'metadata');
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        name: pkg.name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: { ...pkg, dist } },
      }));
    }
    res.writeHead(404).end();
  }).listen(4873, '0.0.0.0');
}

const proof = 'Anonymous 401, authenticated npm metadata + tarball, private package tested, exported layers token-free';

export function checkPrivateProof(name, actual) {
  assert.equal(name, 'private-npm');
  assert.equal(actual, proof);
  return actual;
}

function setup(context) {
  return startRegistry(context, {
    command: ['node:22-alpine', 'node', '--input-type=commonjs', '-e', '(' + registry.toString() + ')()'],
    probe: '/@tc-private%2fanswer',
    secretId: 'npmrc',
    configText: ({ host, ip, token }) => [
      'registry=http://' + host + '/', '//' + host + '/:_authToken=' + token,
      'audit=false', 'update-notifier=false', 'fetch-retries=0', 'noproxy=' + ip, '',
    ].join('\n'),
    expectedRequests: 'metadatatarball',
    proof,
  });
}

export const privateNpm = {
  'private-npm': { files, setup, autoStack: 'node', language: 'Node.js', args: ['--port', '8181'],
    port: 8181, health: '/health', answer: '42' },
};
