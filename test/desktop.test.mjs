import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopSummarizeRequest, desktopUserMessage, findDesktopPipe } from '../src/desktop.mjs';
import { cursorModel } from '../src/cursor.mjs';

test('desktop follow-ups use steered delivery and summarize keeps the session', () => {
  const steered = desktopUserMessage({
    sessionId: 's1', clientInstanceId: 'c1', text: '补充', mode: 1, delivery: 3
  });
  assert.equal(steered.delivery, 3);
  assert.equal(steered.action.userMessageAction.userMessage.text, '补充');
  const summary = desktopSummarizeRequest({ sessionId: 's1', clientInstanceId: 'c1', modelId: 'auto' });
  assert.deepEqual(summary.action, { summarizeAction: {} });
  assert.equal(summary.sessionId, 's1');
});

test('desktop pipe names ignore grep helpers', () => {
  assert.equal(findDesktopPipe(['grok-build-desktop-grep', 'other', 'grok-build-desktop-Microsoft-1']),
    'grok-build-desktop-Microsoft-1');
});

test('cursor thinking maps onto model effort suffixes', () => {
  assert.equal(cursorModel({ model: '默认', effort: '默认' }), '');
  assert.equal(cursorModel({ model: '默认', effort: '高' }), 'auto[effort=high]');
  assert.equal(cursorModel({ model: 'grok-4.7', effort: 'Ultra' }), 'grok-4.7[effort=max]');
  assert.equal(cursorModel({ model: '默认', effort: '默认', context: '500k' }), 'auto[context=500k]');
  assert.equal(cursorModel({ model: 'grok-4.7', effort: '高', context: '1m' }), 'grok-4.7[context=1m,effort=high]');
});
