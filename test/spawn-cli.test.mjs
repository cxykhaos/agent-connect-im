import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliInvocation } from '../src/spawn-cli.mjs';

test('windows launches CLI shims through cmd so batch files can start', () => {
  const launch = cliInvocation('cursor-agent', ['--version'], 'win32');
  assert.match(launch.command, /cmd\.exe$/i);
  assert.deepEqual(launch.args.slice(0, 4), ['/d', '/s', '/c', 'cursor-agent']);
  assert.equal(launch.args.at(-1), '--version');
});

test('non-windows launches the CLI directly', () => {
  assert.deepEqual(cliInvocation('cursor-agent', ['--print'], 'linux'), {
    command: 'cursor-agent',
    args: ['--print']
  });
});
