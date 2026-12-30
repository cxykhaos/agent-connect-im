import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalNotice, describeExecApproval, interactionAnswer, pendingQuestion } from '../src/desktop-approval.mjs';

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

test('pendingQuestion ignores turnId and reads execApproval', () => {
  const item = {
    interactionId: 'i1',
    turnId: 't1',
    execApproval: { operation: { command: 'npm test' } }
  };
  assert.deepEqual(pendingQuestion(item), { kind: 'execApproval', value: item.execApproval });
  assert.equal(pendingQuestion({ interactionId: 'i2', turnId: 't2' }), undefined);
});

test('interactionAnswer auto-approves exec under full access and never treats turnId as a client task', () => {
  const item = { interactionId: 'i1', turnId: 't1', execApproval: { operation: { command: 'dir' } } };
  assert.deepEqual(interactionAnswer(item, { fullAccess: true, permission: '项目' }), {
    execApproval: { approved: true, answeredByThePerson: false }
  });
  assert.equal(interactionAnswer({ interactionId: 'i2', turnId: 't2' }, { fullAccess: true }), undefined);
});

test('interactionAnswer rejects ask-question so IM turns do not wait on the Cursor UI', () => {
  const item = {
    interactionId: 'i3',
    turnId: 't3',
    interactionQuery: { id: 7, askQuestionInteractionQuery: { toolCallId: 'q1' } }
  };
  const answer = interactionAnswer(item, { fullAccess: true, permission: '项目' });
  assert.equal(answer.interactionResponse.id, 7);
  assert.match(answer.interactionResponse.askQuestionInteractionResponse.result.rejected.reason, /IM 私聊/);
});