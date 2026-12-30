function shorten(text, limit) {
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit - 1).join('') + '…';
}

export function describeExecApproval(exec = {}) {
  const operation = exec.operation && typeof exec.operation === 'object' ? exec.operation : exec;
  for (const key of ['command', 'cmd', 'shellCommand', 'executable', 'summary', 'description']) {
    const value = operation[key] ?? exec[key];
    if (typeof value === 'string' && value.trim()) return shorten(value.trim(), 720);
  }
  const cwd = operation.cwd ?? exec.cwd;
  if (typeof cwd === 'string' && cwd.trim()) return '工作目录：' + shorten(cwd.trim(), 720);
  try {
    const brief = JSON.stringify(exec);
    if (brief.length <= 720) return brief;
  } catch {}
  return '（未能解析命令内容，可在 Cursor 客户端查看详情）';
}

export function approvalNotice({ approved, fullAccess, permission, detail }) {
  const mode = fullAccess ? '无沙箱' : '沙箱（' + permission + '）';
  const verdict = approved ? '已自动允许执行' : '已自动拒绝执行';
  let hint = '';
  if (!approved) hint = '\n需要执行命令时请发 /无沙箱，或在 Cursor 客户端处理。';
  else if (fullAccess) hint = '\n无需在客户端点批准，桥接已代你确认。';
  return '【审批】' + mode + ' · ' + verdict + '\n' + detail + hint;
}

export function otherInteractionNotice(kind) {
  return '【审批】客户端有待处理：' + kind + '\n请在 Cursor 查看；若长期卡住可发 /中断 或 /无沙箱 后重试。';
}