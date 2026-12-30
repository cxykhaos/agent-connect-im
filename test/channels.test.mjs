import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageType } from 'weixin-ilink';
import { dispatchTo, qqMessage, feishuMessage, wecomMessage, weixinMessage } from '../src/channels.mjs';

test('QQ dispatch ignores group messages, bots and duplicate events', async () => {
  const calls = [];
  const bot = { sendText: async (...args) => calls.push(args), openStream: ({ target }) => target };
  const replyTarget = { scope: 'c2c', msgId: 'mid' };
  const event = { kind: 'c2c', author: { id: 'a' }, messageId: 'mid', replyTarget, content: 'hello' };
  const dispatch = dispatchTo(async message => message.reply(message.content));
  dispatch(qqMessage(bot, { ...event, kind: 'group', content: 'group' }));
  dispatch(qqMessage(bot, { ...event, author: { id: 'a', isBot: true }, content: 'bot' }));
  const message = qqMessage(bot, event);
  dispatch(message);
  dispatch(message);
  assert.equal(message.openStream(), replyTarget);
  assert.deepEqual(calls, [[replyTarget, 'hello']]);
});

test('QQ dispatch ignores the same slash command while the first reply is still sending', async () => {
  const calls = [];
  const bot = { sendText: async (...args) => calls.push(args), openStream: () => undefined };
  const replyTarget = { scope: 'c2c', targetId: 'u1' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const dispatch = dispatchTo(async message => {
    calls.push('handle');
    await message.reply('ok');
    await gate;
  });
  const base = { kind: 'c2c', author: { id: 'a' }, replyTarget, content: '/new' };
  const mapped1 = qqMessage(bot, { ...base, messageId: 'm1' });
  const mapped2 = qqMessage(bot, { ...base, messageId: 'm2' });
  mapped1.reply = async text => { calls.push('reply'); return text; };
  mapped2.reply = async text => { calls.push('reply'); return text; };
  dispatch(mapped1);
  dispatch(mapped2);
  await Promise.resolve();
  assert.equal(calls.filter(x => x === 'handle').length, 1);
  release();
  await Promise.resolve();
});

test('QQ dispatch drops rapid replays with a new message id but same text', async () => {
  const calls = [];
  const bot = { sendText: async (...args) => calls.push(args), openStream: () => undefined };
  const replyTarget = { scope: 'c2c', targetId: 'u1' };
  const dispatch = dispatchTo(async message => message.reply('ok'));
  const base = { kind: 'c2c', author: { id: 'a' }, replyTarget, content: '/状态' };
  dispatch(qqMessage(bot, { ...base, messageId: 'm1' }));
  dispatch(qqMessage(bot, { ...base, messageId: 'm2' }));
  assert.equal(calls.length, 1);
});

test('Feishu parses private user messages and replies to the originating chat', async () => {
  const calls = [];
  const client = { im: { message: { create: async params => { calls.push(params); return { code: 0 }; } } } };
  const sender = { sender_id: { open_id: 'a' }, sender_type: 'user' };
  const message = { chat_type: 'p2p', chat_id: 'chat', message_id: 'm', message_type: 'text', content: '{"text":"hi"}' };
  assert.equal(feishuMessage(client, { sender, message: { ...message, chat_type: 'group' } }), undefined);
  assert.equal(feishuMessage(client, { sender: { sender_type: 'app' }, message }), undefined);
  const mapped = feishuMessage(client, { sender, message });
  assert.equal(mapped.sender, 'a');
  assert.equal(mapped.content, 'hi');
  await mapped.reply('received');
  assert.equal(calls[0].data.receive_id, 'chat');
  assert.deepEqual(JSON.parse(calls[0].data.content), { text: 'received' });
});

test('WeCom single chat replies go to the sender', async () => {
  const calls = [];
  const client = { sendMessage: async (...args) => calls.push(args) };
  const body = { chattype: 'single', from: { userid: 'a' }, text: { content: 'hi' } };
  assert.equal(wecomMessage(client, { body: { ...body, chattype: 'group' } }), undefined);
  const mapped = wecomMessage(client, { body });
  assert.equal(mapped.content, 'hi');
  await mapped.reply('reply');
  assert.deepEqual(calls, [['a', { msgtype: 'markdown', markdown: { content: 'reply' } }]]);
});

test('Weixin keeps reply context and handles successive private messages', async () => {
  const calls = [];
  const client = { sendText: async (...args) => calls.push(args) };
  const msg = { message_type: MessageType.USER, from_user_id: 'a', context_token: 'ctx',
    item_list: [{ text_item: { text: 'hi' } }], message_id: 2 ** 56, create_time_ms: 1 };
  assert.equal(weixinMessage(client, { ...msg, group_id: 'g' }), undefined);
  assert.equal(weixinMessage(client, { ...msg, message_type: MessageType.BOT }), undefined);
  const dispatch = dispatchTo(async message => message.reply(message.content));
  dispatch(weixinMessage(client, msg));
  dispatch(weixinMessage(client, { ...msg, create_time_ms: 2 }));
  assert.deepEqual(calls, [['a', 'hi', 'ctx'], ['a', 'hi', 'ctx']]);
});
