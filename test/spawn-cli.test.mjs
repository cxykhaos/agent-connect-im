import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySystemProxy, proxyFromServer, resolveCliBin } from '../src/spawn-cli.mjs';

test('resolveCliBin picks Windows cursor-agent.cmd under LOCALAPPDATA', () => {
  const root = mkdtempSync(join(tmpdir(), 'im-cli-'));
  const agentDir = join(root, 'cursor-agent');
  mkdirSync(agentDir, { recursive: true });
  const cmd = join(agentDir, 'cursor-agent.cmd');
  writeFileSync(cmd, '@echo off\r\n');
  const { variable, bin } = resolveCliBin('cursor', { LOCALAPPDATA: root });
  assert.equal(variable, 'CURSOR_BIN');
  assert.equal(bin, cmd);
});

test('resolveCliBin keeps explicit CURSOR_BIN', () => {
  const custom = 'C:\\tools\\cursor-agent.exe';
  const { bin } = resolveCliBin('cursor', { CURSOR_BIN: custom, LOCALAPPDATA: 'C:\\empty' });
  assert.equal(bin, custom);
});

test('proxyFromServer accepts a host port and protocol-specific lists', () => {
  assert.equal(proxyFromServer('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(proxyFromServer('http=127.0.0.1:7897;https=127.0.0.1:7898'), 'http://127.0.0.1:7898');
  assert.equal(proxyFromServer(''), '');
});

test('applySystemProxy uses the Windows proxy only when none is set', () => {
  const env = {};
  applySystemProxy(env, 'win32', () => '127.0.0.1:7897');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost');
  const existing = { HTTPS_PROXY: 'http://127.0.0.1:1080' };
  applySystemProxy(existing, 'win32', () => '127.0.0.1:7897');
  assert.equal(existing.HTTPS_PROXY, 'http://127.0.0.1:1080');
  assert.equal(existing.HTTP_PROXY, undefined);
});
