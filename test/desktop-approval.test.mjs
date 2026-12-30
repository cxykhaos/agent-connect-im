import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalNotice, describeExecApproval } from '../src/desktop-approval.mjs';

test('describeExecApproval prefers shell command text', () => {
  assert.equal(describeExecApproval({ operation: { command: 'npm test' } }), 'npm test');
});

test('approvalNotice explains auto allow under full access', () => {
  const text = approvalNotice({
    approved: true, fullAccess: true, permission: '项目', detail: 'git status'
  });
  assert.match(text, /【审批】无沙箱 · 已自动允许执行/);
  assert.match(text, /git status/);
});