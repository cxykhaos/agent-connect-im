
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { progress } from '../src/progress.mjs';
import { failure } from '../src/errors.mjs';

function clock(t) {
  let now = 0;
  let tick;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', fn => { tick = fn; });
  return async seconds => {
    await setImmediate();
    now += seconds * 1000;
    await tick();
  };
}

test('status continues the same QQ stream and rotates full frames to the latest reply window', async t => {
  const tick = clock(t);
  const streams = [];
  const results = [];
  const open = target => () => {
    const frames = [];
    streams.push({ target, frames });
    return { update: text => frames.push(text), complete: () => frames.push('done') };
  };
  const task = progress(open('original'), assert.fail);
  task.observe('item/completed', { type: 'fileChange', id: 'first' });
  await tick(4);
  await task.follow(open('new'), text => results.push(text));
  assert.equal(streams.length, 1);
  assert.match(streams[0].frames.at(-1), /已执行 1 步/);
  task.observe('item/completed', { type: 'fileChange', id: 'second' });
  for (let i = 0; i < 34; i++) await tick(15);
  assert.equal(streams[0].frames.at(-1), 'done');
  assert.equal(streams[1].target, 'new');
  assert.match(streams[1].frames[0], /已执行 2 步/);
  await task.sendResult('final');
  await tick(60);
  assert.equal(streams[1].frames.at(-1), 'done');
  assert.equal(results.length, 1);
  assert.match(results[0], /final/);
});

test('status restarts ordinary progress after the two initial notices and stops with the result', async t => {
  const tick = clock(t);
  const messages = [];
  const reply = text => messages.push(text);
  const task = progress(undefined, reply);
  await tick(8);
  await tick(30);
  await tick(30);
  assert.equal(messages.length, 2);
  await task.follow(undefined, reply);
  await tick(30);
  await tick(30);
  assert.equal(messages.length, 5);
  await task.sendResult('final');
  await tick(30);
  assert.equal(messages.length, 6);
});

test('a status request in flight recovers from expired QQ stream without duplicate results', async t => {
  const tick = clock(t);
  const frames = [];
  const results = [];
  const first = Promise.withResolvers();
  const task = progress(() => ({ update: () => first.promise }), assert.fail);
  const following = task.follow(() => ({ update: text => frames.push(text), complete() {} }), text => results.push(text));
  first.reject(Object.assign(Error('expired'), { status: 403 }));
  await following;
  await tick(15);
  assert.ok(frames.length >= 2);
  await task.sendResult('done');
  assert.equal(results.length, 1);
});

test('diagnostics expose the provider message but remove request data, credentials and paths', () => {
  const body = { error: { message: 'unknown model xl at https://example.org/private token=hidden' }, prompt: 'sensitive' };
  const text = failure('Codex', Error('HTTP 400 ' + JSON.stringify(body)));
  assert.match(text, /报错：HTTP 400 unknown model xl/);
  assert.doesNotMatch(text, /sensitive|example.org|hidden/);
  const error = Error('failed');
  error.cause = { message: 'read failed /home/test/private\nprompt: payload' };
  assert.doesNotMatch(failure('Cursor', error), /private|payload/);
});


test('QQ stream rejection switches to continuing notices with a reserved result reply', async t => {
  const tick = clock(t);
  const replies = [];
  const pushes = [];
  const open = () => { throw Object.assign(Error('denied'), { status: 403 }); };
  const task = progress(open, assert.fail);
  await tick(1);
  await task.follow(open, text => replies.push(text), text => pushes.push(text));
  await tick(30);
  await tick(30);
  assert.equal(replies.length, 2);
  assert.equal(pushes.length, 1);
  await task.sendResult('result');
  await tick(70);
  assert.match(replies.at(-1), /result/);
  assert.equal(pushes.length, 1);
});
