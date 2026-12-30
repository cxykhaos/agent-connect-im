import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  activityHeartbeat, desktopSummarizeRequest, desktopUserMessage, findDesktopPipe,
  historyReply, normalizeDelivery, resumeDelivery, sessionUpdatedAt
} from '../src/desktop.mjs';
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

test('resume existing desktop sessions steers instead of queueing a silent turn', () => {
  assert.equal(resumeDelivery({ previous: 's1' }), 3);
  assert.equal(resumeDelivery({ previous: 's1', queuedCount: 2 }), 3);
  assert.equal(resumeDelivery({}), undefined);
});

test('normalizeDelivery reads numeric and named queue results', () => {
  assert.equal(normalizeDelivery(1), 1);
  assert.equal(normalizeDelivery('QUEUE'), 1);
  assert.equal(normalizeDelivery('AGENT_HOST_SEND_DELIVERY_QUEUE'), 1);
  assert.equal(normalizeDelivery(3), 3);
  assert.equal(normalizeDelivery('STEERED'), 3);
});

test('missing transcripts still expose session activity and history replies', () => {
  const store = mkdtempSync(join(tmpdir(), 'im-desktop-'));
  const sessionId = 'sess-1';
  mkdirSync(join(store, 'sessions', sessionId), { recursive: true });
  writeFileSync(join(store, 'sessions', sessionId, 'meta.json'), JSON.stringify({ updatedAtMs: 1798633888880 }));
  const previous = process.env.IM_DESKTOP_STORE;
  process.env.IM_DESKTOP_STORE = store;
  try {
    assert.equal(sessionUpdatedAt(sessionId), 1798633888880);
    assert.equal(sessionUpdatedAt('missing'), 0);
  } finally {
    if (previous === undefined) delete process.env.IM_DESKTOP_STORE;
    else process.env.IM_DESKTOP_STORE = previous;
  }
  const beat = activityHeartbeat(1798633888880);
  assert.equal(beat.item.type, 'agentMessage');
  assert.equal(beat.item.phase, 'commentary');
  assert.match(beat.item.text, /仍在执行/);
  assert.equal(historyReply({
    leafNodeId: 'n2',
    nodes: [
      { nodeId: 'n1', replyPreview: '旧答复' },
      { nodeId: 'n2', replyPreview: '当前答复' }
    ]
  }), '当前答复');
});

test('cursor thinking maps onto model effort suffixes', () => {
  assert.equal(cursorModel({ model: '默认', effort: '默认' }), '');
  assert.equal(cursorModel({ model: '默认', effort: '高' }), 'auto[effort=high]');
  assert.equal(cursorModel({ model: 'grok-4.7', effort: 'Ultra' }), 'grok-4.7[effort=max]');
  assert.equal(cursorModel({ model: '默认', effort: '默认', context: '500k' }), 'auto[context=500k]');
  assert.equal(cursorModel({ model: 'grok-4.7', effort: '高', context: '1m' }), 'grok-4.7[context=1m,effort=high]');
});
