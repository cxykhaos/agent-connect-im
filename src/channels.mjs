import { setTimeout as delay } from 'node:timers/promises';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { ILinkClient, loginWithQR, MessageType } from 'weixin-ilink';
import qrcode from 'qrcode-terminal';
import { attachments } from './media.mjs';

// The SDK callbacks must return quickly so the next message can steer a live turn.
export function dispatchTo(receive) {
  const recent = new Set();
  return function dispatch(message) {
    if (!message?.direct || !message.sender) return;
    if (message.id) {
      const key = JSON.stringify([message.sender, message.id]);
      if (recent.has(key)) return;
      recent.add(key);
      if (recent.size > 1000) recent.delete(recent.values().next().value);
    }
    receive(message).catch(() => console.error('处理或回复失败，请检查连接和机器人权限。'));
  };
}

export function qqMessage(bot, msg) {
  const target = msg.replyTarget;
  return {
    direct: msg.kind === 'c2c' && !msg.author?.isBot && target?.scope === 'c2c',
    sender: msg.author?.id || msg.senderId, id: msg.messageId,
    content: msg.content, attachments: msg.attachments, msgElements: msg.msgElements,
    replyTarget: target, reply: text => bot.sendText(target, text),
    openStream: target?.msgId ? () => bot.openStream({ target }) : undefined
  };
}

export function feishuMessage(client, { sender, message }) {
  if (message?.chat_type !== 'p2p' || sender?.sender_type !== 'user') return;
  let content;
  if (message.message_type === 'text') {
    try { content = JSON.parse(message.content).text; } catch { return; }
  }
  return {
    direct: true, sender: sender.sender_id?.open_id, id: message.message_id, content,
    async reply(text) {
      const result = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: message.chat_id, msg_type: 'text', content: JSON.stringify({ text }) }
      });
      if (result.code) throw Error('Feishu delivery failed');
    }
  };
}

export function wecomMessage(client, frame) {
  const body = frame.body;
  if (body?.chattype !== 'single') return;
  const sender = body.from?.userid;
  return {
    direct: true, sender, id: body.msgid, content: body.text?.content,
    reply: text => client.sendMessage(sender, { msgtype: 'markdown', markdown: { content: text } })
  };
}

export function weixinMessage(client, msg) {
  if (msg.message_type !== MessageType.USER || msg.group_id || !msg.context_token) return;
  const content = msg.item_list?.map(item => item.text_item?.text).filter(Boolean).join('\n');
  // iLink IDs can exceed JS integer precision. A context token may cover multiple turns.
  const id = msg.client_id || msg.seq || (msg.message_id && [msg.message_id, msg.create_time_ms, content]);
  return {
    direct: true, sender: msg.from_user_id, id, content,
    reply: text => client.sendText(msg.from_user_id, text, msg.context_token)
  };
}

export async function login(channel) {
  if (channel === 'qq') {
    const { qrConnect } = await import('@tencent-connect/qqbot-connector');
    const [binding] = await qrConnect();
    return { appId: binding.appId, appSecret: binding.appSecret };
  }
  return loginWithQR({
    onQRCode: url => qrcode.generate(url, { small: true }),
    onStatusChange: status => console.log('微信扫码', status)
  });
}

const quiet = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, fatal() {} };

export async function connect(channel, credentials, project, createReceiver, cursor) {
  const ready = () => console.log(channel, '已连接');
  const offline = () => console.error(channel, '连接异常，请检查网络和凭据。');
  if (channel === 'qq') {
    if (process.env.QQ_IPV4 === '1') await import('./qq-dns.mjs');
    const bot = new QQBot(credentials);
    const dispatch = dispatchTo(createReceiver(attachments(bot, project)));
    bot.on('message', (_, msg) => dispatch(qqMessage(bot, msg)));
    bot.on('error', offline);
    bot.on('ready', ready);
    bot.on('resumed', ready);
    return bot.start();
  }
  const dispatch = dispatchTo(createReceiver());
  if (channel === 'feishu') {
    const lark = await import('@larksuiteoapi/node-sdk');
    const options = { ...credentials, domain: lark.Domain.Feishu, logger: quiet };
    const client = new lark.Client(options);
    const socket = new lark.WSClient({ ...options, onReady: ready, onError: offline });
    const eventDispatcher = new lark.EventDispatcher({ logger: quiet }).register({
      'im.message.receive_v1': async data => dispatch(feishuMessage(client, data))
    });
    return socket.start({ eventDispatcher });
  }
  if (channel === 'wecom') {
    const { WSClient } = await import('@wecom/aibot-node-sdk');
    const client = new WSClient({ ...credentials, maxReconnectAttempts: -1, logger: quiet });
    client.on('authenticated', ready);
    client.on('error', offline);
    client.on('message', frame => dispatch(wecomMessage(client, frame)));
    client.connect();
    return;
  }
  const client = new ILinkClient({ baseUrl: credentials.baseUrl, token: credentials.botToken });
  client.cursor = cursor.read();
  let online = false;
  for (;;) {
    let result;
    try {
      result = await client.poll();
    } catch {
      online = false;
      offline();
      await delay(5000);
      continue;
    }
    if (result.ret || result.errcode) throw Error('Weixin login expired');
    if (!online) ready();
    online = true;
    for (const message of result.msgs ?? []) dispatch(weixinMessage(client, message));
    if (result.get_updates_buf) cursor.save(client.cursor);
  }
}
