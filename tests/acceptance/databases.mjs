// The smoke, test and restored HTTP containers are separate processes. Each
// must read the previous container's committed data on the external server.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const engines = {
  postgres: {
    image: 'postgres:16-alpine',
    dependencies: { pg: '8.13.1' },
    adapter: `const pool = new (require('pg').Pool)(config);
exports.query = async (sql) => (await pool.query(sql)).rows;`,
    env: (password) => ({ POSTGRES_USER: 'tc_app', POSTGRES_DB: 'tc_data', POSTGRES_PASSWORD: password }),
    sql: 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U tc_app -d tc_data -XAt -v ON_ERROR_STOP=1 -c "$1"',
  },
  mysql: {
    image: 'mysql:8.4',
    dependencies: { mysql2: '3.12.0' },
    adapter: `const pool = require('mysql2/promise').createPool(config);
exports.query = async (sql) => (await pool.query(sql))[0];`,
    env: (password, root) => ({ MYSQL_USER: 'tc_app', MYSQL_DATABASE: 'tc_data', MYSQL_PASSWORD: password, MYSQL_ROOT_PASSWORD: root }),
    sql: 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u tc_app -D tc_data -BN -e "$1"',
  },
};

const server = `const http = require('node:http');
const { query } = require('./db.cjs');
http.createServer(async (req, res) => {
  try {
    if (req.url === '/health') {
      await query('CREATE TABLE IF NOT EXISTS tc_probe (phase_name VARCHAR(12) PRIMARY KEY, amount INT NOT NULL)');
      const rows = await query("SELECT amount FROM tc_probe WHERE phase_name='smoke'");
      if (!rows.length) await query("INSERT INTO tc_probe VALUES ('smoke', 6)");
      return res.end('ready');
    }
    if (req.url === '/answer') {
      const [row] = await query("SELECT a.amount * b.amount AS total FROM tc_probe a CROSS JOIN tc_probe b WHERE a.phase_name='smoke' AND b.phase_name='test'");
      if (!row) return res.writeHead(409).end('missing data');
      await query("INSERT INTO tc_probe VALUES ('reload', " + Number(row.total) + ")");
      return res.end(String(row.total));
    }
    res.writeHead(404).end();
  } catch (err) {
    console.error('DB request failed', err.code);
    res.writeHead(503).end('database unavailable');
  }
}).listen(Number(process.env.PORT || 8181), '0.0.0.0');
`;
const test = `const assert = require('node:assert/strict');
const { query, close } = require('./db.cjs');
async function check() {
  const [row] = await query("SELECT amount FROM tc_probe WHERE phase_name='smoke'");
  assert.equal(row.amount, 6);
  await query("INSERT INTO tc_probe VALUES ('test', 7)");
  console.log('Read smoke row 6 and committed test row 7');
}
check().finally(close).catch(err => {
  console.error('DB check failed', err.code);
  process.exitCode = 1;
});
`;

function proofFor(name) {
  return engines[name].image + ' SQL verified: smoke=6, test=7, reload=42';
}

export function checkDatabaseProof(name, proof) {
  assert.ok(Object.hasOwn(engines, name));
  assert.equal(proof, proofFor(name));
  return proof;
}

async function writeEnv(file, vars) {
  const lines = Object.entries(vars).map(([key, value]) => key + '=' + value);
  await writeFile(file, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
}

// Public registries can throttle a runner's shared IP. Reuse a matching
// architecture first. Fall back only between mirrors of the same official tag.
export async function databaseImage(docker, image, platform, pause = sleep) {
  const candidates = [image, 'public.ecr.aws/docker/library/' + image];
  const matches = async (ref) => {
    const found = await docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', ref).catch(() => '');
    return found === platform;
  };
  for (const ref of candidates) if (await matches(ref)) return ref;
  let last;
  for (let round = 0; round < 3; round++) {
    for (const ref of candidates) {
      try {
        await docker('pull', '--platform', platform, ref);
        if (await matches(ref)) return ref;
      } catch (error) { last = error; }
    }
    if (round < 2) await pause(3000 * (round + 1));
  }
  throw new Error('Cannot obtain ' + image + ' for ' + platform + ' from Docker Hub or ECR. ' +
    (last?.stderr || 'Unexpected image platform').slice(-400));
}

async function setup(name, { dir, id, platform, docker }) {
  const engine = engines[name];
  const network = id + '-network';
  const db = id + '-db';
  const serverEnv = path.join(dir, 'database.env');
  const clientEnv = path.join(dir, 'runtime.env');
  const password = randomBytes(24).toString('hex');
  const root = randomBytes(24).toString('hex');
  const sql = (statement) => docker('exec', db, 'sh', '-c', engine.sql, 'probe', statement);
  let networkId, containerId;
  async function cleanup() {
    try {
      if (containerId) await docker('rm', '-fv', containerId);
    } finally {
      try {
        if (networkId) await docker('network', 'rm', networkId);
      } finally {
        await Promise.all([serverEnv, clientEnv].map((file) => rm(file, { force: true })));
      }
    }
  }
  try {
    const image = await databaseImage(docker, engine.image, platform);
    // Only these ephemeral fixture files carry values. They live outside src/.
    await writeEnv(serverEnv, engine.env(password, root));
    await writeEnv(clientEnv, { DB_HOST: 'database', DB_USER: 'tc_app', DB_NAME: 'tc_data', DB_PASSWORD: password });
    networkId = await docker('network', 'create', network);
    containerId = await docker('create', '--pull=never', '--name', db, '--platform', platform,
      '--network', network, '--network-alias', 'database', '--env-file', serverEnv, image);
    await docker('start', containerId);
    // The entrypoints initially start a socket-only server. Wait for a real
    // authenticated TCP query, since accepting connections alone isn't enough.
    const deadline = Date.now() + 120000;
    while (await sql('SELECT 1').catch(() => '') !== '1') {
      if (Date.now() >= deadline || await docker('inspect', '--format', '{{.State.Running}}', db) !== 'true') {
        throw new Error(engine.image + ' did not accept the application database query');
      }
      await sleep(1000);
    }
    return {
      args: ['--network', network, '--runtime-env-file', clientEnv],
      runArgs: ['--network', network, '--env-file', clientEnv],
      async verify({ result, plan, tag }) {
        const env = await docker('image', 'inspect', '--format', '{{json .Config.Env}}', tag);
        const history = await docker('history', '--no-trunc', '--format', '{{.CreatedBy}}', tag);
        for (const text of [env, history, JSON.stringify(result), JSON.stringify(plan)]) {
          assert.ok(!text.includes(password) && !text.includes(root), 'database credential leaked');
        }
        assert.ok(!JSON.parse(env).some((item) => item.startsWith('DB_')));
        assert.ok(result.test.tail.includes('Read smoke row 6 and committed test row 7'));
        const rows = await sql("SELECT CONCAT(phase_name, ':', amount) FROM tc_probe ORDER BY phase_name");
        assert.equal(rows, 'reload:42\nsmoke:6\ntest:7');
        return proofFor(name);
      },
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function fixture(name) {
  const engine = engines[name];
  return {
    files: {
      'package.json': { name: 'tc-' + name, version: '1.0.0', dependencies: engine.dependencies,
        scripts: { start: 'node server.cjs', test: 'node verify.cjs' } },
      'db.cjs': `const config = { host: process.env.DB_HOST, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME };
${engine.adapter}
exports.close = () => pool.end();
`,
      'server.cjs': server,
      'verify.cjs': test,
    },
    autoStack: 'node', language: 'Node.js', port: 8181, health: '/health', answer: '42',
    args: ['--port', '8181'],
    setup: (context) => setup(name, context),
  };
}

export const databases = { postgres: fixture('postgres'), mysql: fixture('mysql') };
