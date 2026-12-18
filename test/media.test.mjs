import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageType } from 'weixin-ilink';
import { isSilk } from 'silk-wasm';
import { qqMessage, feishuMessage, wecomMessage, weixinMessage } from '../src/channels.mjs';
import { incoming, receiveFiles } from '../src/inbox.mjs';
import { attachments } from '../src/media.mjs';
import { voice } from '../src/audio.mjs';

const png = Buffer.from('89504e470d0a1a0a', 'hex');
function sound() {
  const header = Buffer.from('52494646240c000057415645666d74201000000001000100803e0000007d00000200100064617461000c0000', 'hex');
  return Buffer.concat([header, Buffer.alloc(3072)]);
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'demo.png'), png);
  await writeFile(join(root, 'demo.wav'), sound());
  return realpath(root);
}

async function sendAll(send, target) {
  const fail = async message => assert.fail(message);
  await send('/图片 demo.png', target, fail);
  await send('/语音 demo.wav', target, fail);
  await send('/文件 demo.wav', target, fail);
}

test('QQ recognizes platform voice text and sends image, SILK voice and file', async t => {
  const root = await setup(t);
  const events = [];
  const record = type => async (target, source) => {
    events.push([type, source.buffer]);
    return { message: {} };
  };
  const bot = { sendVoice: record('voice'), sendFile: record('file'), sendImage: record('image') };
  const msg = qqMessage(bot, { attachments: [{ asr_refer_text: '语音请求' }] });
  assert.equal(await receiveFiles(incoming(msg), '', root), '语音请求');
  await sendAll(attachments(bot, root), {});
  assert.deepEqual(events.map(event => event[0]), ['image', 'voice', 'file']);
  assert.ok(isSilk(events[1][1]));
});

test('Feishu streams images, recognizes audio and replies with native media keys', async t => {
  const root = await setup(t);
  const old = process.env.IM_STT_BIN;
  delete process.env.IM_STT_BIN;
  t.after(() => { if (old) process.env.IM_STT_BIN = old; });
  const calls = [];
  const client = {
    im: {
      image: { create: async () => ({ image_key: 'img' }) },
      file: { create: async ({ data }) => ({ file_key: data.file_type }) },
      messageResource: { get: async ({ params }) => ({
        getReadableStream: () => Readable.from([params.type === 'image' ? png : sound()])
      }) },
      message: { create: async ({ data }) => { calls.push(data); return { code: 0 }; } }
    },
    speech_to_text: { speech: { fileRecognize: async ({ data }) => {
      assert.equal(data.config.format, 'pcm');
      assert.ok(data.speech.speech);
      return { data: { recognition_text: '转写结果' } };
    } } }
  };
  const make = (type, content) => feishuMessage(client, {
    sender: { sender_type: 'user', sender_id: { open_id: 'user' } },
    message: { chat_type: 'p2p', message_id: 'id', chat_id: 'chat', message_type: type, content: JSON.stringify(content) }
  });
  const image = make('image', { image_key: 'key' });
  assert.equal((await receiveFiles(incoming(image), '', root))[1].type, 'localImage');
  const audio = make('audio', { file_key: 'voice' });
  assert.equal(await receiveFiles(incoming(audio), '', root), '转写结果');
  await sendAll(attachments(null, root, 'feishu'), image.replyTarget);
  assert.deepEqual(calls.map(data => data.msg_type), ['image', 'audio', 'file']);
  assert.equal(JSON.parse(calls[1].content).file_key, 'opus');
});

test('WeCom handles mixed text and image, ASR voice and three upload types', async t => {
  const root = await setup(t);
  const sent = [];
  const client = {
    downloadFile: async () => ({ buffer: png, filename: 'x.png' }),
    uploadMedia: async (buffer, options) => {
      if (options.type === 'voice') assert.match(buffer.toString('ascii', 0, 5), /#!AMR/);
      return { media_id: options.type };
    },
    sendMediaMessage: async (...args) => sent.push(args)
  };
  const make = body => wecomMessage(client, { body: { chattype: 'single', from: { userid: 'a' }, ...body } });
  const msg = make({ mixed: { msg_item: [{ text: { content: '描述' } }, { image: { url: 'source' } }] } });
  const [caption, image] = await receiveFiles(incoming(msg), msg.content, root);
  assert.match(caption.text, /描述/);
  assert.equal(image.type, 'localImage');
  assert.equal(await receiveFiles(incoming(make({ voice: { content: '你好' } })), '', root), '你好');
  await sendAll(attachments(null, root, 'wecom'), msg.replyTarget);
  assert.deepEqual(sent.map(args => args[1]), ['image', 'voice', 'file']);
});

test('Weixin encrypted CDN round trip keeps the reply context and attachment contents', async t => {
  const root = await setup(t);
  const sent = [];
  const bytes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      bytes.push(options.body);
      return new Response(null, { headers: { 'x-encrypted-param': String(bytes.length - 1) } });
    }
    return new Response(bytes[Number(url.searchParams.get('encrypted_query_param'))]);
  });
  const client = {
    getUploadUrl: async () => ({ upload_param: 'example' }),
    sendMedia: async (user, item, context) => {
      assert.equal(user, 'u');
      assert.equal(context, 'ctx');
      sent.push(item);
    }
  };
  const make = item_list => weixinMessage(client, {
    message_type: MessageType.USER, from_user_id: 'u', context_token: 'ctx', item_list
  });
  await sendAll(attachments(null, root, 'weixin'), make([]).replyTarget);
  assert.deepEqual(sent.map(item => item.type), [2, 3, 4]);
  assert.equal(sent[1].voice_item.encode_type, 6);
  assert.notDeepEqual(bytes[0], png);
  const [caption, image] = await receiveFiles(incoming(make([sent[0], sent[2]])), '', root);
  assert.equal(image.type, 'localImage');
  assert.match(caption.text, /demo.wav/);
  assert.equal(await receiveFiles(incoming(make([{ voice_item: { text: '转写' } }])), '', root), '转写');
  assert.ok(isSilk((await voice(sound(), 'weixin')).buffer));
});
