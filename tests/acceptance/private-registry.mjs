import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import * as zlib from 'node:zlib';

function clean(data, needles) {
  for (const secret of needles) {
    assert.ok(!data.includes(secret), 'Synthetic credential leaked into saved image');
  }
}

// Checking only the running container would miss files deleted in later layers.
// Docker save supports both uncompressed layer.tar and compressed OCI blobs.
export async function checkLayers({ archive, dir, exec, needles }) {
  const overlap = Math.max(...needles.map((n) => n.length)) - 1;
  const manifest = await exec('tar', ['-xOf', archive, 'manifest.json']);
  clean(manifest, needles);
  const [{ Config, Layers }] = JSON.parse(manifest);
  assert.ok(Layers.length > 0);
  const members = [...new Set([Config, ...Layers])];
  for (const member of members) {
    assert.match(member, /^(?:blobs\/sha256\/[a-f0-9]{64}|[a-f0-9]{64}(?:\.json|\/layer\.tar))$/);
  }
  const dest = path.join(dir, 'saved');
  await mkdir(dest);
  await exec('tar', ['-xf', archive, '-C', dest, ...members]);
  for (const member of members) {
    const file = path.join(dest, member);
    const fd = await open(file);
    const prefix = Buffer.alloc(4);
    try { assert.equal((await fd.read(prefix, 0, 4, 0)).bytesRead, 4); }
    finally { await fd.close(); }
    let input = createReadStream(file);
    if (prefix.readUInt16LE() === 0x8b1f) input = input.pipe(zlib.createGunzip());
    if (prefix.readUInt32LE() === 0xfd2fb528) input = input.pipe(zlib.createZstdDecompress());
    let tail = Buffer.alloc(0);
    for await (const chunk of input) {
      const data = Buffer.concat([tail, chunk]);
      clean(data, needles);
      tail = data.subarray(-overlap);
    }
  }
}

// The index runs without a published port. The sole credential is synthetic,
// copied into this one container before startup and outside the build context.
export async function startRegistry({ dir, id, docker, platform, exec }, options) {
  const { command, probe, configText, secretId, expectedRequests, proof } = options;
  const name = id + '-registry';
  const token = randomBytes(32).toString('hex');
  const needles = [token, ...(options.otherCredentials?.(token) || [])];
  const key = path.join(dir, 'registry.key');
  const config = path.join(dir, 'consumer.' + secretId);
  let created = false;
  async function cleanup() {
    await Promise.all([
      rm(key, { force: true }), rm(config, { force: true }),
      created && docker('rm', '-f', name),
    ]);
  }
  try {
    await writeFile(key, token, { mode: 0o600 });
    await docker('create', '--platform', platform, '--network', 'bridge', '--name', name,
      ...command);
    created = true;
    await docker('cp', key, name + ':/tmp/token');
    await docker('start', name);
    const ip = await docker('inspect', '--format', '{{(index .NetworkSettings.Networks "bridge").IPAddress}}', name);
    assert.ok(isIPv4(ip), 'The private registry requires an IPv4 Docker bridge');
    const host = ip + ':4873';
    // Require the actual registry to deny anonymous traffic from another container.
    await docker('run', '--rm', '--platform', platform, '--network', 'bridge', 'node:22-alpine',
      'node', '--input-type=module', '-e', `
        const timer = await import('node:timers/promises');
        for (let i = 0; i < 40; i++) {
          const r = await fetch('http://${host}${probe}', { signal: AbortSignal.timeout(1500) }).catch(() => null);
          if (r) process.exit(r.status === 401 ? 0 : 1);
          await timer.setTimeout(200);
        }
        process.exit(2);`);
    await writeFile(config, configText({ token, host, ip }), { mode: 0o600 });
    return {
      // Secret contents are excluded from BuildKit cache keys; require a new fetch.
      args: ['--build-secret', secretId + '=' + config, '--no-cache'],
      runArgs: [],
      cleanup,
      async verify({ result, plan, record, archive }) {
        clean(JSON.stringify({ result, plan, record }), needles);
        assert.match(result.test.tail, /Private package loaded without runtime credentials/);
        assert.ok(result.dockerfile.split('\n').some((line) => line.includes('--mount=type=secret,') && line.includes('id=' + secretId)), 'Expected BuildKit secret mount');
        assert.equal(await docker('exec', name, 'cat', '/tmp/metadata', '/tmp/downloaded'), expectedRequests);
        await checkLayers({ archive, dir, exec, needles });
        return proof;
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
