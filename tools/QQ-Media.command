#!/bin/zsh
set -eu
restartScript=${0:A:h}/qq-bridge/restart.mjs
cd "$HOME/.local/share/qq-codex"
node="$HOME/.local/node-v22/bin/node"
[[ -x "$node" ]] || node=node
service=gui/$UID/local.qq-codex
bridgeHash=$(shasum -a 256 bridge.mjs | cut -d ' ' -f1)
if [[ $bridgeHash == 5efb6d6236cfbfd6c773637fc520976cae667083218887107abdaedf971f8935 && -f media.mjs ]]; then
  [[ $(shasum -a 256 media.mjs | cut -d ' ' -f1) == bbd2502996ef40ec7356848eb1136554df459d1419d602b6cab30859055661bf ]] || exit 1
elif [[ $bridgeHash != bc586bd8e742a25ba62d610e53dcf0371786738e8800b7763aab6a300824b482 || -e media.mjs ]]; then
  echo '服务版本已变化或已安装，请检查。'
  exit 1
fi
launchctl print "$service" >/dev/null
umask 077
stage=$(mktemp -d ./update.XXXXXX)
# Both supported bridge versions already contain the user's project directory.
projectLine=$(grep -m 1 '^const project = ' bridge.mjs)
cat > "$stage/media.mjs" <<'DATA'
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

DATA
print -r -- "$projectLine" >> "$stage/media.mjs"
cat >> "$stage/media.mjs" <<'DATA'
async function inspect(kind, path) {
  const full = resolve(project, path);
  const local = full.startsWith(project + '/') && !full.slice(project.length).includes('/.');
  const screenshot = /^\/private\/tmp\/jixsnap[\w-]*\.png$/i.test(full);
  if ((!local && !screenshot) || await realpath(full) !== full || /[\x00-\x1f\u202a-\u202e]/.test(full)) throw Error();
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 50 * 1024 * 1024 || stat.uid !== process.getuid()) throw Error();
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) throw Error();
    const header = buffer.toString('hex', 0, 8);
    if ((kind === '图片' || screenshot) && !/^(89504e470d0a1a0a|ffd8ff|474946383[79]61)/.test(header)) throw Error();
    return { buffer, full };
  } finally {
    await file.close();
  }
}

export function attachments(bot) {
  return async function handle(input, target, reply) {
    const request = /^\/(图片|文件) +(.+)$/.exec(input);
    if (!request) return false;
    const [, kind, path] = request;
    const data = await inspect(kind, path.trim()).catch(() => null);
    if (!data) return reply('附件不可用。请指定项目内普通文件或 /private/tmp/jixsnap*.png，最大 50 MiB。图片支持 PNG、JPEG 和 GIF。');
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
DATA
"$node" --check "$stage/media.mjs"
cat > "$stage/bridge.mjs" <<'DATA'
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { promisify } from 'node:util';
import { qrConnect } from '@tencent-connect/qqbot-connector';
import { QQBot } from '@tencent-connect/qqbot-nodejs';

import { attachments } from './media.mjs';

process.umask(0o077);
const file = 'binding.json';
function save(binding) {
  writeFileSync(file + '.tmp', JSON.stringify(binding));
  renameSync(file + '.tmp', file);
}

DATA
print -r -- "$projectLine" >> "$stage/bridge.mjs"
cat >> "$stage/bridge.mjs" <<'DATA'
const tempDir = process.env.TMPDIR || execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
export async function ask(history) {
  const args = ['exec', '--ephemeral', '--sandbox', 'workspace-write',
    '-c', 'sandbox_workspace_write.network_access=true',
    '-c', 'sandbox_workspace_write.writable_roots=["' + project + '/.git"]', '-'];
  const result = promisify(execFile)(process.env.QQ_CODEX_BIN, args, {
    env: { ...process.env, TMPDIR: tempDir },
    cwd: project, timeout: 900000, maxBuffer: 32000000
  });
  result.child.stdin.on('error', () => {});
  result.child.stdin.end([
    '通过 QQ 私聊协作开发当前项目。根据最后一条请求实际使用工具检查、修改和测试，遵循 AGENTS.md。',
    '本机 Core 测试命令为 swift test --package-path Core --disable-sandbox -Xswiftc -target -Xswiftc x86_64-apple-macosx14.0。',
    '仅在用户明确要求发送图片或文件时，在最终回复末尾每个附件单独写一行 /图片 路径 或 /文件 路径，限项目内文件或 /private/tmp/jixsnap*.png，每个 50 MiB 以内，桥接服务将依次直接发送。',
    '仅当用户明确要求时才提交或推送。简洁报告实际结果。近期对话：',
    JSON.stringify(history)
  ].join(' '));
  const { stdout } = await result;
  if (!stdout.trim()) throw Error('empty response');
  return stdout.trim();
}

export function handler(binding, send, answer = ask, persist = save, media) {
  if (!binding.userOpenid && !binding.pairCode) {
    binding.pairCode = randomBytes(6).toString('hex');
    persist(binding);
  }
  let history = [];
  let busy = false;
  return async (_, msg) => {
    const sender = msg.author?.id || msg.senderId;
    if (msg.kind !== 'c2c' || !sender || msg.author?.isBot) return;
    const input = msg.content?.trim();
    const reply = text => send(msg.replyTarget, text);
    if (!binding.userOpenid) {
      if (input?.toLowerCase() !== binding.pairCode) {
        return reply('尚未配对。请在 Mac 桌面打开 QQ-Codex.command，把显示的配对码单独发给我。');
      }
      const paired = { ...binding, userOpenid: sender };
      delete paired.pairCode;
      persist(paired);
      delete binding.pairCode;
      binding.userOpenid = sender;
      return reply('配对成功，可以开始聊天了。');
    }
    if (sender !== binding.userOpenid) return;
    if (busy) return reply('上一条还在处理，请稍后再发。');
    if (media && input) {
      busy = true;
      try {
        if (await media(input, msg.replyTarget, reply) !== false) return;
      } finally {
        busy = false;
      }
    }
    if (input === '/new') {
      history = [];
      return reply('已开始新对话。');
    }
    if (!input) return reply('请发文字消息。');
    busy = true;
    try {
      const turns = [...history, { role: 'user', content: input }];
      const output = await answer(turns).catch(() => null);
      if (!output) return await reply('Codex 暂时无法回答，请检查 Mac 的网络和 本机第三方 API 配置。');
      const lines = output.trimEnd().split(/\r?\n/);
      let start = lines.length;
      while (media && start && /^\/(图片|文件) +\S/.test(lines[start - 1])) start--;
      const chars = Array.from(lines.slice(0, start).join('\n').trim());
      const visible = chars.slice(0, 3600).join('') + (chars.length > 3600 ? '…（已截断）' : '');
      const parts = Array.from(visible);
      for (let i = 0; i < parts.length; i += 920) {
        await reply(parts.slice(i, i + 920).join(''));
      }
      for (const request of lines.slice(start)) {
        await media(request, msg.replyTarget, reply);
      }
      history = [...turns, { role: 'assistant', content: visible }].slice(-12);
    } finally {
      busy = false;
    }
  };
}

async function main() {
  let binding;
  if (existsSync(file) && !process.argv.includes('--bind')) {
    binding = JSON.parse(readFileSync(file, 'utf8'));
  } else {
    [binding] = await qrConnect();
    if (!binding?.appId || !binding.appSecret) throw Error('binding failed');
    save(binding);
  }
  const bot = new QQBot({ appId: binding.appId, appSecret: binding.appSecret });
  const status = message => writeFileSync('message.state', new Date().toLocaleString('zh-CN') + ' ' + message);
  const receive = handler(binding, async (target, text) => {
    await bot.sendText(target, text);
    status('QQ 已接受回复');
  }, ask, save, attachments(bot));
  bot.on('message', async (ctx, msg) => {
    if (msg.kind !== 'c2c') return;
    if (binding.userOpenid && binding.userOpenid !== msg.senderId) return;
    status('已收到私聊');
    try {
      await receive(ctx, msg);
    } catch (err) {
      status('处理或回复失败 ' + (Number(err.code || err.status) || ''));
    }
  });
  bot.on('error', () => status('QQ 通信异常'));
  bot.on('connection', state => writeFileSync('connection.state', String(state)));
  await bot.start();
}
if (import.meta.main) main().catch(() => {
  console.error('连接失败，请检查网络并重试，或在启动时选择重新绑定。');
  process.exit(1);
});
DATA
"$node" --check "$stage/bridge.mjs"
"$node" -e 'import(process.argv[1]).catch(()=>process.exit(1))' "$stage/bridge.mjs"
cp bridge.mjs "$stage/original.mjs"
if [[ -f media.mjs ]]; then cp media.mjs "$stage/previous-media.mjs"; fi
mv "$stage/media.mjs" media.mjs
if ! mv "$stage/bridge.mjs" bridge.mjs || ! "$node" "$restartScript" "$@"; then
  if [[ -f "$stage/previous-media.mjs" ]]; then mv "$stage/previous-media.mjs" media.mjs; else mv media.mjs "$stage/media.mjs"; fi
  mv "$stage/original.mjs" bridge.mjs
  echo '重启失败，已还原代码。'
  exit 1
fi
echo "已安装私聊附件直发，旧版保存在 $stage。"
