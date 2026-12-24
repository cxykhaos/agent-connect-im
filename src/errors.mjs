// Only read message fields, never serialize whole errors into the IM reply.
function messageOf(detail, depth = 0) {
  if (depth > 5) return '';
  if (typeof detail === 'string') return detail;
  if (!detail || typeof detail !== 'object') return '';
  for (const key of ['error', 'message', 'errorEvent', 'result', 'stderr']) {
    const value = messageOf(detail[key], depth + 1);
    if (value) return value;
  }
  return '';
}

function diagnostic(error) {
  const detail = error?.cause ?? error;
  let message = messageOf(detail);
  if (error?.message === 'Codex disconnected' || (typeof detail?.stderr === 'string' && message === detail.stderr)) {
    message = message.split(/\r?\n/).find(line => /error|failed|HTTP [45]\d\d|timeout|错误|失败/i.test(line)) || '';
  }
  const json = message.indexOf('{');
  if (json >= 0) {
    const prefix = message.slice(0, json);
    try {
      const body = JSON.parse(message.slice(json));
      message = prefix + (messageOf(body?.error) || messageOf(body?.message));
    } catch {
      message = prefix;
    }
  }
  const safe = message.split(/[\r\n]|\b(?:request body|response body|headers|prompt|input_text|instructions|payload|stack trace)\s*[:=]/i)[0]
    .replace(/\x1b\[[\d;]*m/g, '')
    .replace(/(?:https?|wss?):\/\/\S+|(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|var|tmp|root|etc)\/)[^\s]+/gi, '[已隐藏]')
    .replace(/\b(?:authorization|cookie|bearer|basic|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|token|appsecret)\b["'\s:=]+.*/gi, '[已隐藏]')
    .replace(/\b(?:secret|private|token|password)[_-][\w-]+/gi, '[已隐藏]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.=-]+|[\w-]{28,}|\b[\w.-]+@[\w.-]+\b/g, '[已隐藏]')
    .replace(/\b(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}\b/g, '[已隐藏]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
  if (!safe || /^(?:IDLE_TIMEOUT|failed|Turn failed|Cursor turn failed|interrupted|cancelled|canceled)$/i.test(safe)) return '';
  return Array.from(safe).slice(0, 320).join('');
}
function describe(text, status) {
  if (text.includes('IDLE_TIMEOUT')) return '连续 15 分钟没有执行事件，本次任务已停止。';
  if (/context.?window.?exceeded|context.?length|too many tokens|上下文过长/i.test(text) || status === 413) {
    return '输入或上下文过长，请缩短消息或发送 /new 开始新会话。';
  }
  if (/insufficient.quota|usage.?limit|quota.exceeded|insufficient.balance|余额不足|额度已用完/i.test(text) || status === 402) {
    return '模型服务的可用额度不足，请检查账户余额或额度重置时间。';
  }
  if (status === 401 || /unauthori[sz]ed|authentication failed|unauthenticated|invalid.api.key|not logged in|please (log|sign) in|token.expired/i.test(text)) {
    return '认证失败，请检查本机登录状态或 API Key。';
  }
  if (status === 403 || /forbidden|permission denied|access denied|EACCES|EPERM/i.test(text)) {
    return '访问被拒绝，请检查模型授权和项目权限。';
  }
  if (status === 429 || /rate.?limit|too many requests|限流/i.test(text)) return '请求被限流，请稍后重试。';
  if (/model[_ ]not[_ ]found|(?:unknown|invalid|unsupported) model|model.*(?:not supported|not available|does not exist)|unsupported.*effort/i.test(text)) {
    return '当前模型或参数不可用，请检查 /设置 或发送 /模型 默认。';
  }
  if (status === 408 || status === 504 || /timeout|timed out|超时/i.test(text)) return '请求超时，请检查网络后重试。';
  if (status >= 500 || /server.?overloaded|internal.?server.?error/i.test(text)) return '模型服务异常，请稍后重试。';
  if (status === 404) return '资源不存在，请检查模型名称、服务地址或会话。';
  if (status === 400 || status === 422 || /bad.?request|invalid.request/i.test(text)) return '请求参数无效，请检查模型和输入内容。';
  if (/disconnected|connection.?failed|stream.?error|ENOTFOUND|ECONN|fetch failed|network error|broken pipe/i.test(text)) {
    return '连接中断，请检查本机代理、网络和模型服务地址。';
  }
  if (/Workspace Trust Required/i.test(text)) return '请先在本机项目目录运行 cursor-agent 确认工作区信任。';
  if (/ENOENT/.test(text)) return '本机找不到所需文件，请检查 CLI 路径和项目目录。';
  if (/ENOSPC/.test(text)) return '本机磁盘空间不足，请清理后重试。';
  if (/interrupted|cancelled|canceled/i.test(text)) return '任务已中断，请确认执行进度后再试。';
  return '请检查本机 CLI 和模型服务状态，确认执行进度后再试。';
}

export function failure(label, error, action = '请求') {
  const detail = error?.cause ?? error;
  const fields = [error?.message, error?.code, detail?.message, detail?.code];
  try {
    fields.push(typeof detail === 'string' ? detail : JSON.stringify(detail));
  } catch {
    // Some HTTP clients attach circular references to their errors.
  }
  const text = fields.join(' ');
  const explicit = /(?:http(?:\/\d(?:\.\d)?)?|status(?:_?code)?|error|response)["'\s:=]*([45]\d\d)\b/i.exec(text);
  const standard = /\b([45]\d\d)\s+(?:unauthorized|forbidden|not found|too many requests|bad gateway|internal server error)/i.exec(text);
  const status = Number(explicit?.[1] ?? standard?.[1]);
  const code = status ? '（HTTP ' + status + '）' : '';
  const reason = action === '消息处理或回复' ? '' : diagnostic(error);
  return label + ' ' + action + '失败' + code + '。' + describe(text, status) + (reason ? '\n报错：' + reason : '');
}

export function collectDiagnostics(stream) {
  let tail = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => { tail = (tail + chunk).slice(-4096); });
  return () => tail;
}
