import assert from 'node:assert/strict';
import { databases, checkDatabaseProof } from './databases.mjs';
import { privatePip, checkPrivatePipProof } from './private-pip.mjs';
import { privateNpm, checkPrivateProof } from './private-npm.mjs';
import { mavenModules } from './maven-modules.mjs';
import { workspaces } from './workspaces.mjs';

export const integrations = { ...databases, ...privateNpm, ...privatePip, ...mavenModules, ...workspaces };

export function integrationProof(name, output) {
  if (Object.hasOwn(databases, name)) return checkDatabaseProof(name, output);
  if (Object.hasOwn(privatePip, name)) return checkPrivatePipProof(name, output);
  if (Object.hasOwn(privateNpm, name)) return checkPrivateProof(name, output);
  const marker = integrations[name].proof.exec(output)?.[0];
  assert.ok(marker, name + ' did not run the expected cross-module test');
  return marker;
}
