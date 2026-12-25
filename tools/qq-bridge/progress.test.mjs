import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { progress } from './progress.mjs';
import { qqDelivery } from '../../src/qq-delivery.mjs';

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 });
  t.mock.method(performance, 'now', () => Date.now());
  return async seconds => {
    await setImmediate();
    for (let i = 0; i < seconds; i++) {
      t.mock.timers.tick(1000);
      await setImmediate();
    }
  };
}

test('进度按完成事件去重，收尾时冻结用时和步数', async t => {
  const tick = clock(t);
  const frames = [];
  const stream = { update: text => frames.push(text), complete: () => frames.push('done') };
  const replies = [];
  const task = progress(stream, text => replies.push(text));
  const command = { type: 'commandExecution', id: 'a', command: 'swift test' };
  const tool = { type: 'dynamicToolCall', id: 'b' };
  task.observe('item/started', command);
  await tick(1);
  assert.match(task.status(), /00:01 · 已执行 0 步\n正在运行测试/);
  task.observe('item/started', tool);
  await tick(1);
  assert.match(task.status(), /00:02 .*2 项进行中/s);
  task.observe('item/completed', tool);
  task.observe('item/completed', tool);
  task.observe('item/started', tool);
  task.observe('item/completed', { type: 'agentMessage', id: 'c' });
  await tick(1);
  assert.match(task.status(), /00:03 · 已执行 1 步\n正在运行测试$/);
  task.observe('item/completed', command);
  task.observe('item/completed', { type: 'functionCallOutput', id: 'd' });
  await tick(58);
  await task.sendResult('完成');
  assert.match(frames[2], /00:30.*01:00 · 已执行 3 步/s);
  assert.equal(frames.at(-1), 'done');
  assert.deepEqual(replies, ['用时 01:01 · 已执行 3 步\n完成']);
  task.observe('item/completed', { type: 'fileChange', id: 'e' });
  await tick(5);
  assert.equal(frames.length, 4);
  assert.equal(task.summary(), '用时 01:01 · 已执行 3 步');
});

test('QQ 拒绝流式时发送两次进度，为正文和附件留出名额', async t => {
  const tick = clock(t);
  const messages = [];
  const logs = [];
  const task = progress(() => {
    throw Object.assign(new Error('原始内容'), { httpStatus: 403, bizCode: 11234 });
  }, text => messages.push(text), log => logs.push(log));
  await tick(7);
  assert.equal(messages.length, 0);
  await tick(1);
  assert.match(messages[0], /00:08 · 已执行 0 步/);
  task.observe('item/completed', { type: 'fileChange', id: 'a' });
  await tick(30);
  assert.match(messages[1], /00:38 · 已执行 1 步/);
  await tick(60);
  assert.match(task.status(), /01:38/);
  const result = '测试中🎸'.repeat(900);
  await task.sendResult(result, 1);
  assert.equal(messages.length, 3);
  assert.equal(messages[2], task.summary() + '\n' + result);
  assert.equal(logs[0], '改用普通进度消息 · QQ 11234');
});

test('首帧短时故障和限流时重新开流，成功后继续自动更新', async t => {
  const tick = clock(t);
  const attempts = [];
  const frames = [];
  const errors = [{ httpStatus: 503 }, { bizCode: 50002, httpStatus: 400 }];
  const task = progress(() => {
    attempts.push(Date.now());
    return {
      async update(text) {
        if (errors.length) throw errors.shift();
        frames.push(text);
      },
      complete() {}
    };
  }, assert.fail);
  await tick(40);
  assert.deepEqual(attempts, [1_000_000, 1_002_000, 1_010_000]);
  assert.match(frames[0], /00:10/);
  assert.match(frames[1], /00:10.*00:40/s);
  assert.equal(await task.finish('完成'), true);
});

test('慢请求不会重叠，发送结果前等待进度结束', async t => {
  const tick = clock(t);
  const pending = Promise.withResolvers();
  const frames = [];
  const task = progress({
    update(text) { frames.push(text); return pending.promise; },
    complete() { frames.push('done'); }
  }, text => frames.push(text));
  await tick(2);
  const result = task.sendResult('结果');
  await tick(10);
  assert.equal(frames.length, 1);
  pending.resolve();
  await result;
  assert.deepEqual(frames.slice(1), ['done', '用时 00:02 · 已执行 0 步\n结果']);
});

function commentary(task, id, text) {
  task.observe('item/completed', { type: 'agentMessage', phase: 'commentary', id, text });
}

test('自动追加公开进展，过滤重复内容、内部事件和最终回复', async t => {
  const tick = clock(t);
  const frames = [];
  const logs = [];
  const task = progress({ update: text => frames.push(text), complete() {} }, assert.fail, text => logs.push(text));
  await tick(1);
  task.observe('item/completed', { type: 'reasoning', id: 'r', text: '内部' });
  task.observe('item/completed', { type: 'agentMessage', id: 'f', phase: 'final_answer', text: '最终结果' });
  task.observe('item/completed', { type: 'agentMessage', id: 'u', text: '无阶段' });
  task.observe('item/started', { type: 'commandExecution', id: 'cmd', command: 'swift test --不可外发' });
  commentary(task, 'a', '已定位计时问题，正在验证。');
  await tick(1);
  commentary(task, 'a', '已定位计时问题，正在验证。');
  await tick(2);
  assert.equal(frames.length, 2);
  assert.ok(frames[1].startsWith(frames[0] + '\n'));
  assert.match(frames[1], /已定位计时问题/);
  assert.match(task.status(), /正在运行测试/);
  await tick(28);
  assert.equal(frames.length, 3);
  assert.equal(frames.at(-1).match(/已定位计时问题/g).length, 1);
  assert.doesNotMatch(frames.join(''), /不可外发|内部|最终结果|无阶段/);
  assert.doesNotMatch(logs.join(''), /已定位计时问题/);
  task.stop();
});

test('流式拒绝后无需手动查询，持续主动推送，结束后停止', async t => {
  const tick = clock(t);
  const replies = [], pushes = [];
  const task = progress(() => { throw { httpStatus: 403 }; }, text => replies.push(text), undefined,
    'Codex', text => pushes.push(text));
  await tick(38);
  assert.equal(replies.length, 2);
  commentary(task, 'a', '已完成第一项，继续检查第二项。');
  await tick(15);
  assert.match(pushes[0], /已完成第一项/);
  await tick(120);
  assert.equal(pushes.length, 3);
  assert.doesNotMatch(pushes[1], /已完成第一项/);
  assert.doesNotMatch([...replies, ...pushes].join(''), /\/状态/);
  await task.sendResult('已完成', 1);
  await tick(120);
  assert.equal(replies.length, 3);
  assert.equal(pushes.length, 3);
  assert.match(replies.at(-1), /已完成$/);
});

test('两条流式消息写满后自动转为主动推送，保留结果和附件名额', async t => {
  const tick = clock(t);
  const streams = [], replies = [], pushes = [];
  const task = progress(() => {
    const frames = [];
    streams.push(frames);
    return { update: text => frames.push(text), complete() { frames.push('done'); } };
  }, text => replies.push(text), undefined, 'Codex', text => pushes.push(text));
  await tick(1);
  for (let i = 0; i < 6; i++) {
    commentary(task, String(i), i + '步' + '吉'.repeat(410));
    await tick(2);
  }
  await tick(61);
  assert.equal(streams.length, 2);
  for (const frames of streams) {
    assert.ok(frames.every(text => text.length <= 920));
    assert.equal(frames.at(-1), 'done');
  }
  assert.equal(pushes.filter(text => text.includes('5步')).length, 1);
  await task.sendResult('完成', 1);
  assert.equal(replies.length, 1);
});

test('手动查询与慢推送串行交接，新回复保留已执行步数', async t => {
  const tick = clock(t);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const events = [];
  const task = progress({ update: () => first.promise, complete: () => events.push('旧流结束') }, assert.fail);
  task.observe('item/completed', { type: 'fileRead', id: 'a' });
  await tick(1);
  const handoff = task.follow(() => ({
    update(text) { events.push(text); return second.promise; },
    complete() { events.push('新流结束'); }
  }), text => events.push(text));
  first.resolve();
  await tick(35);
  assert.equal(events.length, 2);
  assert.equal(events[0], '旧流结束');
  assert.match(events[1], /已执行 1 步/);
  const result = task.sendResult('已处理');
  second.resolve();
  await Promise.all([handoff, result]);
  assert.equal(events[2], '新流结束');
  assert.match(events[3], /已处理$/);
});

test('每次追加都生成新的状态消息，并在最后一条消息续更和发送结果', async t => {
  const tick = clock(t);
  const updates = [], replies = [];
  const open = () => {
    const frames = [];
    updates.push(frames);
    return { update: text => frames.push(text), complete: () => frames.push('done') };
  };
  const task = progress(open, assert.fail);
  task.observe('item/completed', { type: 'fileRead', id: '1' });
  commentary(task, '2', '正在核对计算结果。');
  await tick(6);
  await task.follow(open, assert.fail, undefined, '已追加');
  await task.follow(open, text => replies.push(text), undefined, '已追加');
  await tick(31);
  await task.sendResult('完成');
  assert.equal(updates.length, 3);
  for (const frames of updates.slice(1)) {
    assert.match(frames[0], /已追加.*00:06.*已执行 1 步.*核对计算结果.*查看项目文件/s);
    assert.equal(frames.at(-1), 'done');
  }
  assert.match(updates[2][1], /00:36/);
  assert.match(replies[0], /完成$/);
});

test('流式请求无响应时取消进度，最终回复仍可发送', async t => {
  const tick = clock(t);
  const sent = [];
  const stream = { update: () => new Promise(() => {}), cancel: () => sent.push('cancel') };
  const task = progress(stream, text => sent.push(text), undefined, 'Codex', assert.fail, qqDelivery());
  const done = task.sendResult('已完成');
  await tick(46);
  await done;
  assert.equal(sent[0], 'cancel');
  assert.match(sent[1], /已完成$/);
});

test('普通和主动发送均遇到临时故障时只重试当前分段', async t => {
  const tick = clock(t);
  const replies = [];
  let attempts = 0;
  const send = text => {
    attempts++;
    if (attempts === 2 || attempts === 3) throw { httpStatus: 503 };
    replies.push(text);
  };
  const delivery = qqDelivery();
  const answer = '段落🎸'.repeat(1800);
  const task = progress(undefined, send, undefined, 'Codex', send, delivery);
  const done = task.sendResult(answer);
  await tick(3);
  await done;
  assert.equal(attempts, replies.length + 2);
  assert.equal(replies.join('').split('\n')[1], answer);
  assert.equal(delivery.pending, false);
});

test('普通回复过期和主动进度失败后仍可发送最终结果', async t => {
  const tick = clock(t);
  const pushes = [];
  const task = progress(undefined, () => { throw Error('expired'); }, undefined, 'Codex', text => {
    pushes.push(text);
    if (pushes.length === 1) throw Error('offline');
  });
  await tick(100);
  await task.sendResult('结果');
  assert.equal(pushes.length, 3);
  assert.match(pushes.at(-1), /结果$/);
});
