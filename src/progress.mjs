import { replyLimit, withDeadline } from './qq-delivery.mjs';
import { qqLabel, qqTags } from './qq-text.mjs';

const actions = new Map([
  ['fileRead', '查看项目文件'], ['fileChange', '修改文件'], ['webSearch', '搜索资料'], ['imageView', '查看图片'],
  ['imageGeneration', '生成图片'], ['mcpToolCall', '调用工具'],
  ['dynamicToolCall', '调用工具'], ['collabAgentToolCall', '协调子任务'],
  ['functionCallOutput', '调用工具']
]);

function action(item) {
  if (item.type !== 'commandExecution') return actions.get(item.type);
  const command = item.command || '';
  if (/swift test|xcodebuild .*test|pytest|npm test|node --test/.test(command)) return '运行测试';
  if (/codesign|embeddedBinaryValidationUtility/.test(command)) return '检查或执行签名';
  if (/xcodebuild|swift build|swiftc|ditto -c/.test(command)) return '构建或打包';
  if (/git (status|diff|log)/.test(command)) return '检查 Git 变更';
  if (/git push/.test(command)) return '推送 Git 提交';
  if (/(^|[ '])(rg|ls|cat|head|tail|sed|find) /.test(command)) return '查看项目文件';
  return '执行命令';
}

// 对应 QQ SDK 的 ReplyLimiter 默认值。进度最多占两个回复名额。
const firstNoticeMs = 8000;
const secondNoticeMs = 30000;

function errorCode(error) {
  const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
  if (code) return '错误码 ' + code;
  const http = Number(error?.httpStatus ?? error?.status);
  return http ? 'HTTP ' + http : '网络或连接异常';
}

export function progress(source, reply, report = () => {}, label = 'Codex', proactive, delivery, { tags = false } = {}) {
  const start = performance.now();
  const running = new Map();
  const completed = new Set();
  let open = typeof source === 'function' ? source : undefined;
  let stream = open ? undefined : source;
  let last = '正在处理请求';
  let latest = '';
  let stoppedAt;
  let pending;
  let ordinary = !source;
  let accepted = '';
  let frames = 0;
  let retries = 0;
  let nextFrameAt = start;
  let notices = 0;
  let following = false;
  let streamCount = 0;
  let serial = 0;
  let streamVersion = 0;
  let noticeAt = start + firstNoticeMs;
  let lastActivityAt = start;

  function observe(method, item) {
    if (stoppedAt !== undefined || !item?.id || completed.has(item.id)) return;
    if (item.type === 'agentMessage') {
      if (method === 'item/completed' && item.phase === 'commentary' && item.text?.trim()) {
        lastActivityAt = performance.now();
        const chars = Array.from(item.text.trim());
        latest = chars.length > 420 ? chars.slice(0, 419).join('') + '…' : chars.join('');
      }
      return;
    }
    lastActivityAt = performance.now();
    const label = running.get(item.id) || action(item);
    if (!label) return;
    if (method === 'item/started') running.set(item.id, label);
    if (method === 'item/completed') {
      running.delete(item.id);
      completed.add(item.id);
      last = '刚刚' + label + '，正在分析结果';
    }
  }

  function summary() {
    const seconds = Math.floor(((stoppedAt ?? performance.now()) - start) / 1000);
    const clock = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
    return '用时 ' + clock + ' · 已执行 ' + completed.size + ' 步';
  }

  function status(note = '') {
    let current = last;
    if (running.size) current = '正在' + [...running.values()].at(-1);
    if (running.size > 1) current += ' · ' + running.size + ' 项进行中';
    if (stoppedAt !== undefined) current = '正在发送结果';
    let body = label + ' · ' + summary() + '\n';
    if (note?.trim()) body += qqTags.thinking + '\n' + note.trim() + '\n';
    body += current;
    return tags ? qqLabel(qqTags.progress, body) : body;
  }

  function log(message) {
    try { report(message); } catch {}
  }

  function restart() {
    running.clear();
    latest = '';
    last = '正在继续处理任务';
  }

  // /状态 continues the active stream. An additional instruction starts a fresh message.
  function follow(nextSource, nextReply, nextProactive, heading) {
    if (heading) {
      const snapshot = heading + '\n' + status(latest);
      if (stoppedAt !== undefined) return nextReply(snapshot);
      const job = Promise.resolve(pending).then(async () => {
        if (stoppedAt !== undefined) return withDeadline(nextReply(snapshot));
        if (stream && accepted && !ordinary) {
          try { await withDeadline(stream.complete()); } catch { stream.cancel?.(); }
        }
        stream = undefined;
        accepted = '';
        open = nextSource;
        ordinary = !open;
        following = true;
        reply = nextReply;
        proactive = nextProactive;
        notices = streamCount = retries = 0;
        streamVersion = ++serial;
        if (open) {
          try {
            stream = open();
            await withDeadline(stream.update(snapshot));
            accepted = snapshot;
            streamCount++;
            nextFrameAt = performance.now() + 15000;
            return;
          } catch {
            stream?.cancel?.();
            ordinary = true;
          }
        }
        notices++;
        noticeAt = performance.now() + secondNoticeMs;
        await withDeadline(nextReply(snapshot));
      }).catch(error => log('进度消息发送失败 · ' + errorCode(error))).finally(() => {
        if (pending === job) pending = undefined;
      });
      pending = job;
      return job;
    }
    if (stoppedAt !== undefined) return nextReply(status());
    following = true;
    reply = nextReply;
    proactive = nextProactive;
    open = nextSource || open;
    notices = 0;
    streamCount = 0;
    serial++;
    nextFrameAt = noticeAt = performance.now();
    return refresh();
  }

  async function sendNotice(now) {
    if (now < noticeAt) return;
    const limited = (source || proactive) && notices + streamCount >= 2;
    if (limited && !proactive) return;
    if (!following && !proactive && notices >= 2) return;
    const send = limited ? proactive : reply;
    if (!limited) notices++;
    noticeAt = now + (limited ? 60000 : secondNoticeMs);
    const lastNotice = notices >= 2 || (source && streamCount);
    const hint = lastNotice ? '\n发送 /状态 继续自动更新。' : '\n任务仍在进行时，30 秒后再更新。';
    try {
      const request = send(status() + (following || proactive ? '' : hint));
      await (delivery ? withDeadline(request) : request);
    } catch (error) {
      log('进度消息发送失败 · ' + errorCode(error));
    }
  }

  async function update(version) {
    if (stoppedAt !== undefined) return;
    const now = performance.now();
    if (ordinary && following && open && version !== streamVersion) {
      stream = undefined;
      accepted = '';
      ordinary = false;
      retries = 0;
    }
    if (ordinary) return sendNotice(now);
    if (now < nextFrameAt) return;
    if (accepted.length > 750) {
      try { await withDeadline(stream.complete()); } catch { stream.cancel?.(); }
      stream = undefined;
      accepted = '';
      if (!open || streamCount >= replyLimit - 1) {
        ordinary = true;
        return sendNotice(now);
      }
    }
    try {
      if (!stream) {
        streamVersion = version;
        stream = open();
      }
      // QQ only renders updates which extend the previously accepted text.
      const quietMs = performance.now() - lastActivityAt;
      const activity = running.size ? '正在' + [...running.values()].at(-1)
        : quietMs >= 90_000 ? '等待模型响应（' + Math.floor(quietMs / 1000) + ' 秒无新步骤，可发 /中断）'
          : '分析中';
      const line = summary() + ' · ' + activity;
      const next = accepted ? accepted + '\n' + line : status();
      await withDeadline(stream.update(next));
      if (!accepted && version === serial) streamCount++;
      accepted = next;
      frames++;
      retries = 0;
      const interval = frames < 5 ? 4000 : (following || frames < 10) ? 15000 : 60000;
      nextFrameAt = performance.now() + interval;
      noticeAt = performance.now() + firstNoticeMs;
      log('流式进度 · ' + summary());
    } catch (error) {
      if (error?.message === 'QQ_TIMEOUT') {
        stream?.cancel?.();
        stream = undefined;
        accepted = '';
        ordinary = true;
        noticeAt = performance.now();
        log('流式进度超时，改用普通消息');
        return;
      }
      if (streamVersion !== serial && open && stoppedAt === undefined) {
        stream?.cancel?.();
        stream = undefined;
        accepted = '';
        retries = 0;
        nextFrameAt = performance.now();
        return;
      }
      const http = Number(error?.httpStatus ?? error?.status);
      const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
      const limited = http === 429 || code === 429 || code === 50002;
      if (retries < 2 && (limited || !http || http === 408 || http >= 500)) {
        // SDK 在请求前递增 index，首帧未建立时需要从新会话的第 0 帧重试。
        if (!accepted && open) {
          stream?.cancel?.();
          stream = undefined;
        }
        nextFrameAt = performance.now() + (limited ? 4000 : 2000) * 2 ** retries;
        retries++;
        log('准备重试流式进度 · ' + errorCode(error));
        return;
      }
      ordinary = true;
      if (following) noticeAt = performance.now();
      stream?.cancel?.();
      log('改用普通进度消息 · ' + errorCode(error));
      if (stoppedAt === undefined) await sendNotice(performance.now());
    }
  }

  function refresh() {
    if (stoppedAt !== undefined) return pending;
    if (pending) return pending;
    const version = serial;
    const job = update(version).finally(() => {
      if (pending !== job) return;
      pending = undefined;
      if (version !== serial && stoppedAt === undefined) {
        nextFrameAt = noticeAt = performance.now();
        return refresh();
      }
    });
    pending = job;
    return job;
  }

  function stop() {
    stoppedAt ??= performance.now();
    clearInterval(timer);
    stream?.cancel?.();
  }

  async function finish() {
    stop();
    await pending;
    if (ordinary || !stream || !accepted) return false;
    try {
      await withDeadline(stream.update(accepted + '\n' + summary() + ' · 处理结束'));
      await withDeadline(stream.complete());
      log('QQ 已接受进度汇总 · ' + summary());
      return true;
    } catch (error) {
      stream.cancel?.();
      log('改用普通回复 · ' + errorCode(error));
      return false;
    }
  }

  async function sendResult(visible, attachments = 0) {
    const result = visible || label + ' 未返回文本。';
    await finish();
    const payload = tags ? qqLabel(qqTags.result, summary() + '\n' + result) : summary() + '\n' + result;
    if (delivery) {
      const spent = notices + streamCount + attachments;
      const used = Math.min(spent, Math.max(0, replyLimit - 1));
      return delivery.send(payload, reply, proactive, used);
    }
    const parts = Array.from(payload);
    const available = Math.max(1, replyLimit - notices - streamCount - attachments);
    const size = source ? Math.max(920, Math.ceil(parts.length / available)) : 920;
    for (let i = 0; i < parts.length; i += size) {
      const prefix = i === 0 ? '' : '';
      const text = prefix + parts.slice(i, i + size).join('');
      try {
        await reply(text);
      } catch (error) {
        if (!proactive) throw error;
        await proactive(text);
      }
    }
  }

  const timer = setInterval(refresh, 1000);
  refresh();
  return { observe, status, follow, finish, summary, sendResult, stop, restart };
}
