import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { aesEcbPaddedSize, buildCdnDownloadUrl, buildCdnUploadUrl, CDN_BASE_URL,
  decryptAesEcb, encryptAesEcb, parseAesKey, UploadMediaType } from 'wechat-ilink-client';
import { MessageItemType } from 'weixin-ilink';

export function qqAttachment(item) {
  if (item.asr_refer_text?.trim()) return { transcript: item.asr_refer_text.trim() };
  if (item.voice_wav_url || /^(audio|voice)/i.test(item.content_type) || /\.(silk|slk|amr)$/i.test(item.filename)) {
    return { ...item, voice: true, url: item.voice_wav_url || item.url };
  }
  return item;
}

export function feishuAttachment(client, message, data) {
  const key = data.image_key || data.file_key;
  if (!key) return [];
  const voice = message.message_type === 'audio';
  return [{
    voice, filename: data.file_name || (voice ? 'voice.opus' : undefined),
    async load() {
      const resource = await client.im.messageResource.get({
        params: { type: data.image_key ? 'image' : 'file' },
        path: { message_id: message.message_id, file_key: key }
      });
      return { body: resource.getReadableStream() };
    },
    async recognize(samples) {
      const result = await client.speech_to_text.speech.fileRecognize({ data: {
        speech: { speech: samples.toString('base64') },
        config: { file_id: randomUUID(), format: 'pcm', engine_type: '16k_auto' }
      } });
      return result.data?.recognition_text;
    }
  }];
}

export async function sendFeishu(client, send, type, { buffer, filename, duration }) {
  if (type === 'image') {
    const upload = await client.im.image.create({ data: { image_type: 'message', image: buffer } });
    if (!upload?.image_key) throw Error('Image upload failed');
    return send('image', { image_key: upload.image_key });
  }
  const audio = type === 'voice';
  const data = { file: buffer, file_name: filename, file_type: audio ? 'opus' : 'stream' };
  if (audio) data.duration = duration;
  const upload = await client.im.file.create({ data });
  if (!upload?.file_key) throw Error('File upload failed');
  return send(audio ? 'audio' : 'file', { file_key: upload.file_key });
}

export function wecomAttachments(client, parts) {
  return parts.flatMap(part => {
    if (part.voice) return [{ transcript: part.voice.content?.trim(), voice: true }];
    const item = part.image || part.file;
    if (!item?.url) return [];
    return [{ async load() {
      const { buffer, filename } = await client.downloadFile(item.url, item.aeskey);
      return { body: buffer, filename };
    } }];
  });
}

function weixinUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.weixin.qq.com') || url.username || url.password || url.port) {
    throw Error('INVALID_CDN');
  }
  return url;
}

export function weixinAttachments(items) {
  return items.flatMap(item => {
    if (item.voice_item?.text?.trim()) return [{ transcript: item.voice_item.text.trim() }];
    if (!item.image_item && !item.voice_item && !item.file_item) return [];
    const part = item.image_item || item.file_item || item.voice_item;
    return [{
      voice: Boolean(item.voice_item), size: part.len, filename: part.file_name,
      async load(signal) {
        const media = part.media;
        if (!media?.full_url && !media?.encrypt_query_param) throw Error('MEDIA_UNAVAILABLE');
        const url = media.full_url || buildCdnDownloadUrl(media.encrypt_query_param, CDN_BASE_URL);
        const response = await fetch(weixinUrl(url), { redirect: 'error', signal });
        if (!response.ok) throw Error('HTTP_' + response.status);
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 50 * 1024 ** 2 + 16) throw Error('TOO_LARGE');
          chunks.push(chunk);
        }
        const data = Buffer.concat(chunks);
        const key = part.aeskey ? Buffer.from(part.aeskey, 'hex') : media.aes_key && parseAesKey(media.aes_key);
        return { body: key ? decryptAesEcb(data, key) : data };
      }
    }];
  });
}

export async function sendWeixin(client, msg, type, { buffer, filename, duration }) {
  const filekey = randomBytes(16).toString('hex');
  const aeskey = randomBytes(16);
  const key = type.toUpperCase();
  const filesize = aesEcbPaddedSize(buffer.length);
  const upload = await client.getUploadUrl({
    filekey, media_type: UploadMediaType[key], to_user_id: msg.from_user_id,
    rawsize: buffer.length, rawfilemd5: createHash('md5').update(buffer).digest('hex'),
    filesize, no_need_thumb: true, aeskey: aeskey.toString('hex')
  });
  if (!upload.upload_full_url && !upload.upload_param) throw Error('No upload URL');
  const url = upload.upload_full_url || buildCdnUploadUrl({ uploadParam: upload.upload_param, filekey, cdnBaseUrl: CDN_BASE_URL });
  const response = await fetch(weixinUrl(url), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/octet-stream' }, body: encryptAesEcb(buffer, aeskey)
  });
  await response.body?.cancel();
  const downloadParam = response.headers.get('x-encrypted-param');
  if (!response.ok || !downloadParam) throw Error('Media upload failed');
  const media = { encrypt_query_param: downloadParam, aes_key: Buffer.from(aeskey.toString('hex')).toString('base64'), encrypt_type: 1 };
  const item = { type: MessageItemType[key] };
  if (type === 'voice') item.voice_item = { media, encode_type: 6, bits_per_sample: 16, sample_rate: 16000, playtime: duration };
  if (type === 'file') item.file_item = { media, file_name: filename, len: String(buffer.length) };
  if (type === 'image') item.image_item = { media, mid_size: filesize };
  await client.sendMedia(msg.from_user_id, item, msg.context_token);
}
