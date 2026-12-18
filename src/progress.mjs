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
const replyLimit = 4;
const firstNoticeMs = 8000;
const secondNoticeMs = 30000;

function errorCode(error) {
  const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
  if (code) return '错误码 ' + code;
  const http = Number(error?.httpStatus ?? error?.status);
  return http ? 'HTTP ' + http : '网络或连接异常';
}

export function progress(source, reply, report = () => {}, label = 'Codex') {
  const start = performance.now();
  const running = new Map();
  const completed = new Set();
  const open = typeof source === 'function' ? source : undefined;
  let stream = open ? undefined : source;
  let last = '正在处理请求';
  let stoppedAt;
  let pending;
  let ordinary = !source;
  let accepted = '';
  let frames = 0;
  let retries = 0;
  let nextFrameAt = start;
  let notices = 0;
  let noticeAt = start + firstNoticeMs;

  function observe(method, item) {
    if (stoppedAt !== undefined || !item?.id || completed.has(item.id)) return;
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

  function status() {
    let current = last;
    if (running.size) current = '正在' + [...running.values()].at(-1);
    if (running.size > 1) current += ' · ' + running.size + ' 项进行中';
    if (stoppedAt !== undefined) current = '正在发送结果';
    return label + ' · ' + summary() + '\n' + current;
  }

  function log(message) {
    try { report(message); } catch {}
  }

  async function sendNotice(now) {
    if (now < noticeAt) return;
    notices++;
    const lastNotice = notices >= 2 || accepted.length > 0;
    if (lastNotice) clearInterval(timer);
    else noticeAt = now + secondNoticeMs;
    const hint = lastNotice ? '发送 /状态 可查看最新进度。' : '任务仍在进行时，30 秒后再更新。';
    try {
      await reply(status() + '\n' + hint);
    } catch (error) {
      log('进度消息发送失败 · ' + errorCode(error));
    }
  }

  async function update() {
    const now = performance.now();
    if (ordinary) return sendNotice(now);
    if (accepted.length > 750 || now < nextFrameAt) return;
    try {
      stream ??= open();
      // QQ only renders updates which extend the previously accepted text.
      const activity = running.size ? '正在' + [...running.values()].at(-1) : '分析中';
      const line = summary() + ' · ' + activity;
      const next = accepted ? accepted + '\n' + line : label + ' 正在处理';
      await stream.update(next);
      accepted = next;
      frames++;
      retries = 0;
      const interval = frames < 5 ? 4000 : frames < 10 ? 15000 : 60000;
      nextFrameAt = performance.now() + interval;
      noticeAt = performance.now() + firstNoticeMs;
      log('流式进度 · ' + summary());
    } catch (error) {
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
      stream?.cancel?.();
      log('改用普通进度消息 · ' + errorCode(error));
      if (stoppedAt === undefined) await sendNotice(performance.now());
    }
  }

  function refresh() {
    if (pending || stoppedAt !== undefined) return;
    pending = update().finally(() => { pending = undefined; });
  }

  function stop() {
    stoppedAt ??= performance.now();
    clearInterval(timer);
  }

  async function finish() {
    stop();
    await pending;
    if (ordinary || !stream) return false;
    try {
      await stream.update(accepted + '\n' + summary() + ' · 处理结束');
      await stream.complete();
      log('QQ 已接受进度汇总 · ' + summary());
      return true;
    } catch (error) {
      stream.cancel?.();
      log('改用普通回复 · ' + errorCode(error));
      return false;
    }
  }

  async function sendResult(visible) {
    const parts = Array.from(visible || label + ' 未返回文本。');
    await finish();
    const available = Math.max(1, replyLimit - notices - Number(Boolean(accepted)));
    const size = source ? Math.max(920, Math.ceil(parts.length / available)) : 920;
    for (let i = 0; i < parts.length; i += size) {
      const prefix = i === 0 ? summary() + '\n' : '';
      await reply(prefix + parts.slice(i, i + size).join(''));
    }
  }

  const timer = setInterval(refresh, 1000);
  refresh();
  return { observe, status, finish, summary, sendResult, stop };
}
