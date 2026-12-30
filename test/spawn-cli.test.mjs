import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliInvocation } from '../src/spawn-cli.mjs';

test('windows launches CLI shims through cmd so batch files can start', () => {
  const launch = cliInvocation('cursor-agent', ['--version'], 'win32');
  assert.match(launch.command, /cmd\.exe$/i);
  assert.deepEqual(launch.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(launch.args[3], /cursor-agent/);
  assert.match(launch.args[3], /--version/);
  assert.equal(launch.windowsVerbatimArguments, true);
});

test('windows quotes arguments that contain spaces', () => {
  const launch = cliInvocation('cursor-agent', ['--', 'hello world'], 'win32');
  assert.match(launch.args[3], /"hello world"/);
});

test('node scripts launch through the current node executable', () => {
  const launch = cliInvocation('C:\\\\tmp\\\\mock.cjs', ['--print'], 'win32');
  assert.match(launch.args[3], /mock\.cjs/);
  assert.match(launch.args[3], /--print/);
  const unix = cliInvocation('/tmp/mock.cjs', ['--print'], 'linux');
  assert.equal(unix.command, process.execPath);
  assert.deepEqual(unix.args, ['/tmp/mock.cjs', '--print']);
});

test('non-windows launches the CLI directly', () => {
  assert.deepEqual(cliInvocation('cursor-agent', ['--print'], 'linux'), {
    command: 'cursor-agent',
    args: ['--print']
  });
});
