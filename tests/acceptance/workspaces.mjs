// Only the API should build. Its generated entry point needs the shared package's
// generated module even before the final container starts.
export const workspaces = {
  'npm-workspaces': {
    autoStack: 'node', language: 'Node.js', port: 8181, health: '/health', answer: '42',
    args: ['--module', 'apps/api', '--port', '8181'],
    proof: /Workspace API verified compiled shared total 42/,
    files: {
      'package.json': { name: 'shop', version: '1.0.0', private: true, workspaces: ['apps/*', 'packages/*'] },
      'packages/pricing/package.json': {
        name: '@shop/pricing', version: '1.0.0', main: 'dist/total.cjs',
        scripts: { build: 'node compile.cjs' },
      },
      'packages/pricing/compile.cjs': `const fs = require('node:fs');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/total.cjs', 'module.exports = (count, price) => count * price;');
`,
      'apps/api/package.json': {
        name: '@shop/api', version: '1.0.0', dependencies: { '@shop/pricing': '1.0.0' },
        scripts: { build: 'node compile.cjs', start: 'node server.cjs', test: 'node verify.cjs' },
      },
      'apps/api/compile.cjs': `const total = require('@shop/pricing');
require('node:fs').writeFileSync('order.json', JSON.stringify({ amount: total(6, 7) }));
`,
      'apps/api/server.cjs': `const order = require('./order.json');
require('node:http').createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  if (req.url === '/answer') return res.end(String(order.amount));
  res.writeHead(404).end();
}).listen(Number(process.env.PORT || 8181), '0.0.0.0');
`,
      'apps/api/verify.cjs': `const assert = require('node:assert/strict');
const total = require('@shop/pricing');
assert.equal(total(3, 4), 12);
assert.equal(require('./order.json').amount, 42);
console.log('Workspace API verified compiled shared total 42');
`,
      'apps/worker/package.json': {
        name: '@shop/worker', version: '1.0.0',
        scripts: { start: 'node worker.cjs', build: 'node -e "process.exit(9)"', test: 'node -e "process.exit(8)"' },
      },
      'apps/worker/worker.cjs': "console.log('Other workspace');\n",
    },
  },
};
