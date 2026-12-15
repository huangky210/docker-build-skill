import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/toolchain.mjs', import.meta.url));
const demo = fileURLToPath(new URL('../examples/hello-api', import.meta.url));
function invoke(source, flags, status) {
  // Ensure a regression can never build the sample in this test.
  const result = spawnSync(process.execPath, [cli, 'build', source, '--json', ...flags],
    { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  assert.equal(result.status, status, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.ok, status === 0);
  return out;
}
test('非交互构建必须明确确认。预览支持等号参数及重复 --set', () => {
  const pending = invoke(demo, [], 2);
  assert.equal(pending.error, 'NEED_INPUT');
  assert.match(pending.blockers.join(' '), /--yes/);
  const plan = invoke(demo, ['--dry-run','--platform=linux/arm64','--set=port=8191','--set','healthPath=/live'], 0);
  assert.equal(plan.executable,true);
  const values = Object.fromEntries(plan.items.map(({ key, value }) => [key, value]));
  assert.equal(values.platform,'linux/arm64');
  assert.equal(values.port,8191);
  assert.equal(values.healthPath,'/live');
});
test('无效、未知及缺值参数均返回单份 JSON 错误', () => {
  for (const flags of [['--port'],['--port','abc'],['--port=1e2'],['--port=70000'],['--port='],
    ['--platform=freebsd'],['--platform'],['--heath=/'],['--health=//host/a'],['--yes=false'],
    ['--set','poort=8000'],['--tag','APP:tag'],['--save=']]) {
    const invalid = invoke(demo, ['--dry-run',...flags], 1);
    assert.ok(invalid.error,flags.join(' '));
  }
});
test('未指定服务时返回选项，不会自行构建。确认服务后只读取该服务', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(),'tc-cli-multi-'));
  t.after(() => rm(root,{ recursive:true,force:true }));
  for (const service of ['api','ui']) {
    await mkdir(path.join(root,service));
    await writeFile(path.join(root,service,'index.html'),service);
  }
  const pending = invoke(root,['--yes'],2);
  assert.equal(pending.needsService,true);
  assert.deepEqual(pending.services,['api','ui']);
  assert.match(pending.blockers.join(' '),/--service/);
  const plan = invoke(root,['--service=api','--dry-run'],0);
  assert.equal(plan.service,'api');
  assert.equal(plan.stackRoot,'api');
  assert.equal(plan.needsService,false);
  invoke(root,['--service=../other','--dry-run'],1);
});
