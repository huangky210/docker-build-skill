import assert from 'node:assert/strict';
import { javaFrameworks } from './java-frameworks.mjs';
import { rubyFrameworks } from './ruby-frameworks.mjs';

export const frameworks = { ...javaFrameworks, ...rubyFrameworks };

// A process can exit successfully without discovering any tests. Require each
// framework to prove it ran the scenario, then publish only that short marker.
const checks = {
  gradle: {
    command: 'gradle --no-daemon test',
    start: /demo\.OrderServer$/,
    proof: /OrderTest > computesOrderTotal PASSED/,
  },
  'spring-boot': {
    command: 'mvn -B -ntp test',
    start: /^java -jar app\.jar$/,
    proof: /Tests run: 1, Failures: 0, Errors: 0, Skipped: 0/,
  },
  rails: {
    command: 'bundle exec ruby verify.rb',
    start: /^bundle exec ruby bin\/rails server /,
    proof: /Rails [\d.]+ AnswersController#show returned 42/,
  },
  rack: {
    command: 'bundle exec ruby verify.rb',
    start: /^bundle exec rackup .* config\.ru$/,
    proof: /Rack [\d.]+ config\.ru returned 42/,
  },
};
assert.deepEqual(Object.keys(frameworks).sort(), Object.keys(checks).sort());

export function frameworkProof(name, start, command, output) {
  if (!Object.hasOwn(checks, name)) return undefined;
  const check = checks[name];
  assert.match(start, check.start);
  assert.equal(command, check.command);
  const marker = check.proof.exec(output)?.[0];
  assert.ok(marker, name + ' did not report the expected test assertion');
  return marker;
}
