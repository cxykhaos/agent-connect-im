import { replyLimit, withDeadline } from '../../src/qq-delivery.mjs';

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

// Keep two passive replies for the final response and an attachment.
const progressLimit = replyLimit - 2;
const heartbeatMs = 30000;
const streamLimit = 920;

function errorCode(error) {
  const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
  if (code) return 'QQ ' + code;
  const http = Number(error?.httpStatus ?? error?.status);
  return http ? 'HTTP ' + http : '网络或连接异常';
}

// Each inbound QQ message has its own reply budget and stream identity.
function channel(source, reply, proactive) {
  const open = typeof source === 'function' ? source : undefined;
  return {
    open, stream: open ? undefined : source, reply, proactive,
    ordinary: !source, accepted: '', used: 0, retries: 0, earliest: 0,
    nextAt: performance.now() + (source ? 0 : 8000)
  };
}

export function progress(source, reply, report = () => {}, label = 'Codex', proactive, delivery) {
  const start = performance.now();
  const running = new Map();
  const completed = new Set();
  let current = channel(source, reply, proactive);
  let last = '正在处理请求';
  let latest = '';
  let delivered = '';
  let stoppedAt;
  let pending;

  function observe(method, item) {
    if (stoppedAt !== undefined || !item?.id || completed.has(item.id)) return;
    // Forward only completed, public progress messages. Final answers have a
    // separate delivery path, and tool arguments and reasoning stay local.
    if (item.type === 'agentMessage') {
      if (method !== 'item/completed' || item.phase !== 'commentary' || typeof item.text !== 'string') return;
      const text = item.text.trim();
      if (!text) return;
      const chars = Array.from(text);
      const note = chars.length > 420 ? chars.slice(0, 419).join('') + '…' : text;
      if (note === latest) return;
      latest = note;
      scheduleNote(current);
      return;
    }
    const activity = running.get(item.id) || action(item);
    if (!activity) return;
    if (method === 'item/started') running.set(item.id, activity);
    if (method === 'item/completed') {
      running.delete(item.id);
      completed.add(item.id);
      last = '刚刚' + activity + '，正在分析结果';
    }
  }

  function summary() {
    const seconds = Math.floor(((stoppedAt ?? performance.now()) - start) / 1000);
    const clock = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
    return '用时 ' + clock + ' · 已执行 ' + completed.size + ' 步';
  }

  function activity() {
    if (stoppedAt !== undefined) return '正在发送结果';
    if (!running.size) return last;
    const count = running.size > 1 ? ' · ' + running.size + ' 项进行中' : '';
    return '正在' + [...running.values()].at(-1) + count;
  }

  function status(note = latest) {
    return label + ' · ' + summary() + '\n' + (note ? note + '\n' : '') + activity();
  }

  function restart() {
    running.clear();
    last = '正在继续处理任务';
    latest = delivered = '';
  }

  function log(message) {
    try { report(message); } catch {}
  }

  function scheduleNote(target) {
    if (target.retries || latest === delivered) return;
    const next = Math.max(performance.now() + 1000, target.earliest);
    target.nextAt = Math.min(target.nextAt, next);
  }

  async function sendNotice(target) {
    const passive = target.used < progressLimit;
    const send = passive ? target.reply : target.proactive;
    if (!send) {
      target.nextAt = Infinity;
      return;
    }
    if (passive) target.used++;
    const note = target.snapshot ? target.snapshotNote : latest;
    try {
      const text = target.snapshot || status(note === delivered ? '' : note);
      await withDeadline(send(text));
      target.snapshot = undefined;
      delivered = note;
      log('已发送进度 · ' + summary());
    } catch (error) {
      log('进度消息发送失败 · ' + errorCode(error));
      if (passive && target.proactive) target.used = progressLimit;
    }
    target.earliest = performance.now() + 15000;
    target.nextAt = performance.now() + (passive ? heartbeatMs : 60000);
    if (latest !== note) scheduleNote(target);
  }

  async function closeStream(target) {
    if (!target.stream) return false;
    const stream = target.stream;
    target.stream = undefined;
    const started = !!target.accepted;
    target.accepted = '';
    if (!started) {
      stream.cancel?.();
      return false;
    }
    try {
      await withDeadline(stream.complete());
      return true;
    } catch (error) {
      stream.cancel?.();
      log('结束流式进度失败 · ' + errorCode(error));
      return false;
    }
  }

  async function update(target) {
    if (performance.now() < target.nextAt) return;
    if (target.ordinary) return sendNotice(target);
    const line = summary() + ' · ' + (latest && latest !== delivered ? latest : activity());
    // QQ clients display appended text more reliably than replacement frames.
    if (target.accepted && target.accepted.length + line.length + 1 > streamLimit) {
      await closeStream(target);
      if (stoppedAt !== undefined || current !== target) return;
      if (!target.open || target.used >= progressLimit) {
        target.ordinary = true;
        return sendNotice(target);
      }
    }
    const note = target.snapshot ? target.snapshotNote : latest;
    const next = target.accepted ? target.accepted + '\n' + line : target.snapshot || status();
    try {
      target.stream ??= target.open();
      await withDeadline(target.stream.update(next));
      if (!target.accepted) target.used++;
      target.accepted = next;
      target.snapshot = undefined;
      delivered = note;
      target.retries = 0;
      target.nextAt = performance.now() + heartbeatMs;
      scheduleNote(target);
      log('流式进度 · ' + summary());
    } catch (error) {
      if (target.snapshot) {
        target.stream?.cancel?.();
        target.stream = undefined;
        target.ordinary = true;
        return sendNotice(target);
      }
      if (error?.message === 'QQ_TIMEOUT') {
        target.stream?.cancel?.();
        target.stream = undefined;
        target.accepted = '';
        target.ordinary = true;
        target.nextAt = performance.now();
        log('流式进度超时，改用普通消息');
        return;
      }
      if (stoppedAt !== undefined || current !== target) return;
      const http = Number(error?.httpStatus ?? error?.status);
      const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
      const limited = http === 429 || code === 429 || code === 50002;
      if (target.retries < 2 && (limited || !http || http === 408 || http >= 500)) {
        // The SDK advances the frame index before sending. Reopen failed first frames.
        if (!target.accepted && target.open) await closeStream(target);
        target.nextAt = performance.now() + (limited ? 4000 : 2000) * 2 ** target.retries;
        target.retries++;
        log('准备重试流式进度 · ' + errorCode(error));
        return;
      }
      target.ordinary = true;
      target.retries = 0;
      target.stream?.cancel?.();
      target.stream = undefined;
      target.nextAt = latest || target.used ? performance.now() : Math.max(start + 8000, performance.now());
      log('改用普通进度消息 · ' + errorCode(error));
      if (performance.now() >= target.nextAt) await sendNotice(target);
    }
  }

  function track(work) {
    const job = work.finally(() => {
      if (pending === job) pending = undefined;
    });
    pending = job;
    return job;
  }

  function refresh() {
    if (pending || stoppedAt !== undefined || performance.now() < current.nextAt) return pending;
    return track(update(current));
  }

  // /状态 is an optional immediate refresh. Serialize handoff with any in-flight frame.
  function follow(nextSource, nextReply, nextProactive, heading) {
    const snapshot = heading && heading + '\n' + status();
    if (stoppedAt !== undefined) return nextReply(snapshot || status());
    const previous = current;
    const next = channel(nextSource, nextReply, nextProactive);
    next.snapshot = snapshot;
    next.snapshotNote = latest;
    next.nextAt = performance.now();
    current = next;
    return track(Promise.resolve(pending).then(async () => {
      await closeStream(previous);
      if (current !== next || stoppedAt !== undefined) {
        if (snapshot) return sendNotice(next);
        return;
      }
      delivered = '';
      await update(next);
    }));
  }

  function stop() {
    stoppedAt ??= performance.now();
    clearInterval(timer);
  }

  async function finish() {
    stop();
    await pending;
    return closeStream(current);
  }

  async function sendResult(visible, attachments = 0) {
    const result = visible || label + ' 未返回文本。';
    await finish();
    if (delivery) {
      return delivery.send(summary() + '\n' + result, current.reply, current.proactive, current.used + attachments);
    }
    const parts = Array.from(result);
    const available = Math.max(1, replyLimit - current.used - attachments);
    const size = Math.max(920, Math.ceil(parts.length / available));
    for (let i = 0; i < parts.length; i += size) {
      const prefix = i === 0 ? summary() + '\n' : '';
      const text = prefix + parts.slice(i, i + size).join('');
      try {
        await current.reply(text);
      } catch (error) {
        if (!current.proactive) throw error;
        await current.proactive(text);
      }
    }
  }

  const timer = setInterval(refresh, 1000);
  refresh();
  return { observe, status, follow, finish, summary, sendResult, stop, restart };
}
