import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCliBin } from '../src/spawn-cli.mjs';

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