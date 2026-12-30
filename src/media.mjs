import { speak, voice } from './audio.mjs';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

function root(project) {
  return typeof project === 'function' ? project() : project?.path ?? project;
}

async function inspect(project, kind, path) {
  project = await realpath(root(project));
  const full = resolve(project, path);
  const pathInProject = relative(project, full);
  const local = !isAbsolute(pathInProject) && !pathInProject.split(sep).some(part => part.startsWith('.'));
  const real = await realpath(full);
  if (!local || real !== full || /[\x00-\x1f\u202a-\u202e]/.test(full)) throw Error();
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 50 * 1024 * 1024 || (process.getuid && stat.uid !== process.getuid())) throw Error();
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) throw Error();
    const header = buffer.toString('hex', 0, 8);
    if (kind === '图片' && !/^(89504e470d0a1a0a|ffd8ff|474946383[79]61)/.test(header)) throw Error();
    return { buffer, full };
  } finally {
    await file.close();
  }
}


export function attachments(bot, project, channel = 'qq') {
  return async function handle(input, target, reply) {
    const request = /^\/(图片|文件|语音|朗读) +([\s\S]+)$/.exec(input);
    if (!request) return false;
    const [, kind, value] = request;
    try {
      let data;
      if (kind === '朗读') {
        if (value.length > 500) return reply('朗读文本请限制在 500 字以内。');
        data = { buffer: await speak(value) };
      } else {
        data = await inspect(project, kind, value.trim()).catch(() => null);
        if (!data) return reply('附件不可用。请指定项目内普通文件，最大 50 MiB。图片支持 PNG、JPEG 和 GIF。');
        data.filename = basename(data.full);
      }
      const type = kind === '图片' ? 'image' : kind === '文件' ? 'file' : 'voice';
      if (type === 'voice') data = await voice(data.buffer, channel);
      if (channel !== 'qq') {
        await target(type, data);
        return;
      }
      const source = { buffer: data.buffer };
      let result;
      if (type === 'image') result = await bot.sendImage(target, source);
      if (type === 'voice') result = await bot.sendVoice(target, source);
      if (type === 'file') result = await bot.sendFile(target, source, { fileName: data.filename });
      if (!result?.message) return reply('未收到 QQ 附件消息回执，请核对会话。');
    } catch (err) {
      if (err.message === 'VOICE_LENGTH') return reply('语音须在 60 秒以内，较长音频可用 /文件 发送。');
      const code = Number(err?.code || err?.status);
      return reply(kind + '发送失败' + (code ? '，错误码 ' + code : '') + '。请检查格式、网络和机器人权限。');
    }
  };
}
