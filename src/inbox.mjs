import { transcribe } from './audio.mjs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

const inbox = 'inbox';
const limit = 50 * 1024 * 1024;
const domains = ['qq.com', 'multimedia.nt.qq.com.cn', 'gtimg.cn', 'gtimg.com', 'qpic.cn', 'qlogo.cn', 'myqcloud.com', 'qcloud.com'];

export function incoming(msg) {
  const items = [...(msg.attachments || []), ...(msg.msgElements || []).flatMap(e => e.attachments || [])];
  if (items.some(item => item?.load || item?.transcript)) return items;
  const withUrl = items.filter(item => typeof item?.url === 'string' && item.url.trim());
  return withUrl.length ? [...new Map(withUrl.map(item => [item.url, item])).values()] : items;
}

async function download(address, signal) {
  if (!address) throw Error('MISSING_URL');
  let url = new URL(address.trim().replaceAll('&amp;', '&'), 'https://invalid.invalid');
  for (let hop = 0; hop <= 4; hop++) {
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) {
      throw Error('UNSUPPORTED_ADDRESS');
    }
    // The older QQ host presents a certificate covering *.nt.qq.com.cn.
    if (url.hostname === 'multimedia.nt.qq.com') url.hostname = 'multimedia.nt.qq.com.cn';
    const response = await fetch(url, { redirect: 'manual', signal });
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location || response.status < 300 || response.status >= 400) throw Error('HTTP_' + response.status);
    url = new URL(location, url);
  }
  throw Error('TOO_MANY_REDIRECTS');
}

function isImage(bytes) {
  const header = bytes.toString('hex', 0, 8);
  return /^(89504e470d0a1a0a|ffd8ff|474946383[79]61)/.test(header) ||
    (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
}

async function save(item, folder, index) {
  if (item.voice && !item.transcript && !item.load && !item.url) throw Error('NO_TRANSCRIPT');
  if (item.transcript) return { transcript: item.transcript };
  if (Number(item.size) > limit) throw Error('TOO_LARGE');
  const signal = AbortSignal.timeout(90000);
  const response = item.load ? await item.load(signal) : await download(item.url, signal);
  const name = String(item.filename || response.filename || 'attachment').normalize('NFC')
    .replace(/[\\/\p{Cc}\p{Cf}]/gu, '_').replace(/^[. ]+/, '');
  const safeName = Array.from(name).slice(-60).join('') || 'attachment';
  const path = join(folder, index + '-' + safeName);
  const prefix = Buffer.alloc(12);
  async function* bounded(source) {
    let size = 0;
    for await (const chunk of source) {
      if (size < prefix.length) prefix.set(chunk.subarray(0, prefix.length - size), size);
      size += chunk.length;
      if (size > limit) throw Error('TOO_LARGE');
      yield chunk;
    }
    if (!size) throw Error('EMPTY_FILE');
  }
  const body = Buffer.isBuffer(response.body) ? [response.body] : response.body;
  await pipeline(body, bounded, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
  if (item.voice) {
    try {
      return { transcript: await transcribe(await readFile(path), item.recognize) };
    } catch (error) {
      if (error.message === 'VOICE_LENGTH') throw error;
      throw Error('NO_TRANSCRIPT');
    }
  }
  return { path, image: isImage(prefix) };
}

export function attachmentFailure(error) {
  const code = error.cause?.code || error.code || error.message;
  if (error.name === 'TimeoutError' || code === 'ABORT_ERR') return '下载超时';
  if (code === 'TOO_LARGE') return '单个附件最大 50 MiB';
  if (code === 'VOICE_LENGTH') return '单条语音最大 60 秒';
  if (code === 'NO_TRANSCRIPT') return '语音识别失败，请检查转写权限或 IM_STT_BIN 配置';
  if (code === 'MISSING_URL') return '未提供下载链接';
  if (code === 'UNSUPPORTED_ADDRESS') return 'QQ 附件地址暂不支持';
  if (code === 'EMPTY_FILE') return '下载内容为空';
  if (code === 'HTTP_403' || code === 'HTTP_404') return '附件链接不可用（' + code + '）';
  return /^[A-Z0-9_]{2,48}$/.test(code) ? '附件接收失败（' + code + '）' : '附件接收失败';
}

export async function receiveFiles(items, text, root = inbox) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(resolve(root, 'im-'));
  const files = [];
  try {
    for (const item of items) files.push(await save(item, folder, files.length + 1));
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  const images = files.filter(f => f.image).map(f => ({ type: 'localImage', path: f.path }));
  const words = [text, ...files.map(file => file.transcript)].filter(Boolean).join('\n');
  const paths = files.map(f => f.path).filter(Boolean);
  if (!paths.length) {
    await rm(folder, { recursive: true, force: true });
    return words;
  }
  const prompt = words || '请查看我发来的图片或文件，用中文简要说明内容，等我进一步指示。';
  return [{ type: 'text', text: prompt + '\n附件本机路径：' + JSON.stringify(paths), text_elements: [] }, ...images];
}
