const defaultSegment = 920;
export const replyLimit = 4;

function retryable(error) {
  const http = Number(error?.httpStatus ?? error?.status);
  const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
  return !http || http === 408 || http === 429 || http >= 500 || code === 50002;
}

// A stalled stream must not block the final response or later status requests.
export async function withDeadline(request) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('QQ_TIMEOUT')), 45000);
    });
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function sendPart(text, reply, proactive, current) {
  for (let attempt = 0; ; attempt++) {
    let transient = false;
    for (const send of [reply, proactive]) {
      if (!current()) return false;
      if (!send) continue;
      try {
        await withDeadline(send(text));
        return true;
      } catch (error) {
        transient ||= retryable(error);
      }
    }
    if (!transient || attempt >= 2) return false;
    await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
  }
}

// One queue per paired handler. Keep only unacknowledged text, never rerun the agent.
export function textDelivery(report, { segmentSize = defaultSegment, limit = replyLimit, label = '回复' } = {}) {
  const pending = [];
  let resuming = false;
  let generation = 0;

  async function deliver(parts, reply, proactive, used = 0) {
    const version = generation;
    const current = () => version === generation;
    for (let i = 0; i < parts.length; i++) {
      const preferReply = used + i < limit || !proactive || parts[i].includes('【结果】');
      if (await sendPart(parts[i], preferReply ? reply : undefined, proactive, current)) continue;
      if (reply && proactive && !preferReply && await sendPart(parts[i], reply, undefined, current)) continue;
      if (!current()) return;
      pending.unshift(parts.slice(i));
      try { report?.(label + '中断，待续发 ' + (parts.length - i) + ' 段'); } catch {}
      try { await withDeadline(reply('回复发送中断，请发 /续发 取回剩余内容。')); } catch {}
      return;
    }
  }

  return {
    get pending() { return pending.length > 0; },
    clear() {
      generation++;
      pending.length = 0;
    },
    send(text, reply, proactive, used) {
      const chars = Array.from(text);
      const parts = [];
      for (let i = 0; i < chars.length; i += segmentSize) {
        parts.push(chars.slice(i, i + segmentSize).join(''));
      }
      return deliver(parts, reply, proactive, used);
    },
    async resume(reply, proactive) {
      if (resuming) return reply('正在续发，请稍候。');
      if (!pending.length) return reply('当前没有待续发的回复。');
      resuming = true;
      try {
        await deliver(pending.shift(), reply, proactive);
      } finally {
        resuming = false;
      }
    }
  };
}

export function qqDelivery(report) {
  return textDelivery(report, { label: 'QQ 回复' });
}
