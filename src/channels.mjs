import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { ILinkClient, loginWithQR, MessageType } from 'weixin-ilink';
import qrcode from 'qrcode-terminal';
import { feishuAttachment, qqAttachment, sendFeishu, sendWeixin, wecomAttachments, weixinAttachments } from './channel-media.mjs';
import { attachments } from './media.mjs';
import { qqMarkdownEnabled } from './qq-text.mjs';
import { qqMessenger } from './qq-send.mjs';

// The SDK callbacks must return quickly so the next message can steer a live turn.
export function dispatchTo(receive) {
  const recent = new Set();
  const fingerprints = new Map();
  const inFlight = new Set();
  const duplicateMs = 3000;
  const commandDuplicateMs = 10000;
  return function dispatch(message) {
    if (!message?.direct || !message.sender) return;
    const content = typeof message.content === 'string' ? message.content.trim() : '';
    const now = Date.now();
    const slashOnly = content.startsWith('/') && !/\s/.test(content.slice(1));
    const fingerprint = content
      ? message.sender + '\0' + content + '\0' + (message.attachments?.length ?? 0)
      : '';
    if (fingerprint && (slashOnly || !message.id)) {
      const window = slashOnly ? commandDuplicateMs : duplicateMs;
      const seenAt = fingerprints.get(fingerprint);
      if (seenAt !== undefined && now - seenAt < window) return;
      fingerprints.set(fingerprint, now);
      if (fingerprints.size > 500) {
        for (const [key, at] of fingerprints) {
          if (now - at > commandDuplicateMs) fingerprints.delete(key);
        }
      }
    }
    if (slashOnly && fingerprint && inFlight.has(fingerprint)) return;
    if (message.id) {
      const key = JSON.stringify([message.sender, message.id]);
      if (recent.has(key)) return;
      recent.add(key);
      if (recent.size > 1000) recent.delete(recent.values().next().value);
    }
    if (slashOnly && fingerprint) inFlight.add(fingerprint);
    Promise.resolve(receive(message)).finally(() => {
      if (slashOnly && fingerprint) inFlight.delete(fingerprint);
    }).catch(() => console.error('处理或回复失败，请检查连接和机器人权限。'));
  };
}

export function qqMessage(bot, msg) {
  const target = msg.replyTarget;
  const deliver = qqMessenger(bot);
  return {
    direct: msg.kind === 'c2c' && !msg.author?.isBot && target?.scope === 'c2c',
    sender: msg.author?.id || msg.senderId, id: msg.messageId,
    content: msg.content, attachments: msg.attachments?.map(qqAttachment), msgElements: msg.msgElements,
    replyTarget: target,
    reply: text => deliver(target, text),
    proactive: text => deliver({ scope: 'c2c', targetId: target.targetId }, text),
    openStream: target?.msgId ? () => bot.openStream({ target }) : undefined
  };
}

export function feishuMessage(client, { sender, message }) {
  if (message?.chat_type !== 'p2p' || sender?.sender_type !== 'user') return;
  let data;
  try { data = JSON.parse(message.content); } catch { return; }
  async function send(type, payload) {
    const result = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: message.chat_id, msg_type: type, content: JSON.stringify(payload) }
    });
    if (result.code) throw Error('Feishu delivery failed');
  }
  return {
    direct: true, sender: sender.sender_id?.open_id, id: message.message_id, content: data.text,
    attachments: feishuAttachment(client, message, data),
    replyTarget: (type, file) => sendFeishu(client, send, type, file),
    reply: text => send('text', { text })
  };
}

export function wecomMessage(client, frame) {
  const body = frame.body;
  if (body?.chattype !== 'single') return;
  const sender = body.from?.userid;
  const parts = body.mixed?.msg_item || [body];
  return {
    direct: true, sender, id: body.msgid, content: parts.map(p => p.text?.content).filter(Boolean).join('\n'),
    attachments: wecomAttachments(client, parts),
    async replyTarget(type, { buffer, filename }) {
      const upload = await client.uploadMedia(buffer, { type, filename });
      if (!upload.media_id) throw Error('Media upload failed');
      await client.sendMediaMessage(sender, type, upload.media_id);
    },
    reply: text => client.sendMessage(sender, { msgtype: 'markdown', markdown: { content: text } }),
    openStream: () => {
      const streamId = randomUUID();
      let last = '';
      return {
        update: async text => {
          last = text;
          await client.replyStream(frame, streamId, text, false);
        },
        complete: async () => {
          await client.replyStream(frame, streamId, last || '处理结束', true);
        }
      };
    }
  };
}

export function weixinMessage(client, msg) {
  if (msg.message_type !== MessageType.USER || msg.group_id || !msg.context_token) return;
  const content = msg.item_list?.map(item => item.text_item?.text).filter(Boolean).join('\n');
  // iLink IDs can exceed JS integer precision. A context token may cover multiple turns.
  const id = msg.client_id || msg.seq || (msg.message_id && [msg.message_id, msg.create_time_ms, content]);
  return {
    direct: true, sender: msg.from_user_id, id, content,
    attachments: weixinAttachments(msg.item_list || []),
    replyTarget: (type, file) => sendWeixin(client, msg, type, file),
    reply: text => client.sendTextChunked
      ? client.sendTextChunked(msg.from_user_id, text, msg.context_token)
      : client.sendText(msg.from_user_id, text, msg.context_token)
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
    const bot = new QQBot({ ...credentials, markdownSupport: qqMarkdownEnabled() });
    const dispatch = dispatchTo(createReceiver(attachments(bot, project)));
    bot.on('message', (_, msg) => dispatch(qqMessage(bot, msg)));
    bot.on('error', offline);
    bot.on('ready', ready);
    bot.on('resumed', ready);
    return bot.start();
  }
  const dispatch = dispatchTo(createReceiver(attachments(null, project, channel)));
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
