import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

async function inspect(project, kind, path) {
  const full = resolve(project, path);
  const pathInProject = relative(project, full);
  const local = !isAbsolute(pathInProject) && !pathInProject.split(sep).some(part => part.startsWith('.'));
  if (!local || await realpath(full) !== full || /[\x00-\x1f\u202a-\u202e]/.test(full)) throw Error();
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

export function attachments(bot, project) {
  return async function handle(input, target, reply) {
    const request = /^\/(图片|文件) +(.+)$/.exec(input);
    if (!request) return false;
    const [, kind, path] = request;
    const data = await inspect(project, kind, path.trim()).catch(() => null);
    if (!data) return reply('附件不可用。请指定项目内普通文件，最大 50 MiB。图片支持 PNG、JPEG 和 GIF。');
    try {
      const source = { buffer: data.buffer };
      const result = kind === '图片' ? await bot.sendImage(target, source)
        : await bot.sendFile(target, source, { fileName: basename(data.full) });
      if (result?.message) return;
    } catch (err) {
      const code = Number(err?.code || err?.status);
      return reply('QQ 未确认' + kind + '发送' + (code ? '，错误码 ' + code : '') + '。请检查网络和机器人权限。');
    }
    return reply('未收到 QQ 附件消息回执，请核对会话。');
  };
}
