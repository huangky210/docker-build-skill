import test from 'node:test';
import assert from 'node:assert/strict';
import { frameworkProof, frameworks } from './acceptance/frameworks.mjs';

const evidence = {
  gradle: ['java -cp classes demo.OrderServer', 'gradle --no-daemon test', 'OrderTest > computesOrderTotal PASSED'],
  'spring-boot': ['java -jar app.jar', 'mvn -B -ntp test', 'Tests run: 1, Failures: 0, Errors: 0, Skipped: 0'],
  rails: ['bundle exec ruby bin/rails server -p "$PORT"', 'bundle exec ruby verify.rb', 'Rails 7.2.3 AnswersController#show returned 42'],
  rack: ['bundle exec rackup -p "$PORT" config.ru', 'bundle exec ruby verify.rb', 'Rack 3.2.9 config.ru returned 42'],
};

test('框架验收拒绝零测试、无关入口和替代测试命令', () => {
  assert.deepEqual(Object.keys(frameworks).sort(), Object.keys(evidence).sort());
  for (const [name, [start, command, marker]] of Object.entries(evidence)) {
    assert.equal(frameworkProof(name, start, command, 'header\n' + marker + '\nfooter'), marker);
    assert.throws(() => frameworkProof(name, start, command, 'BUILD SUCCESSFUL\nTests run: 0'));
    assert.throws(() => frameworkProof(name, 'ruby dummy.rb', command, marker));
    assert.throws(() => frameworkProof(name, start, 'true', marker));
    assert.ok(!Object.keys(frameworks[name].files).some((file) => /(^|\/)Dockerfile/i.test(file)));
  }
  assert.equal(frameworkProof('static', null, null, null), undefined);
});
