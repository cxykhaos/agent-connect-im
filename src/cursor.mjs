import { collectDiagnostics } from './errors.mjs';
import { createInterface } from 'node:readline';
import { compactContext, conversation, selectConversation } from './session.mjs';
import { spawnCli } from './spawn-cli.mjs';

function toolItem(event) {
  const tool = event.tool_call ?? {};
  const id = event.call_id || event.toolCallId;
  if (tool.shellToolCall) return { id, type: 'commandExecution', command: tool.shellToolCall.args?.command };
  if (tool.editToolCall || tool.writeToolCall || tool.deleteToolCall) return { id, type: 'fileChange' };
  if (tool.readToolCall || tool.grepToolCall || tool.lsToolCall || tool.globToolCall) return { id, type: 'fileRead' };
  if (tool.webSearchToolCall) return { id, type: 'webSearch' };
  return { id, type: 'mcpToolCall' };
}

export function cursorConversation(permission, state = conversation('cursor')) {
  return state.sessions?.[permission] ?? {};
}

function asText(input) {
  if (typeof input === 'string') return input;
  return input.filter(item => item.type === 'text').map(item => item.text).join('\n');
}

export async function runCursor(options) {
  const { settings, input, owner, fullAccess, channel, onReady, signal } = options;
  const state = conversation('cursor');
  const saved = cursorConversation(settings.permission, state);
  let previous = saved.owner === owner ? saved.threadId : undefined;
  let name = saved.name;
  function save(threadId) {
    if (previous !== threadId) name = channel + ' · Cursor · ' + new Date().toLocaleString('zh-CN');
    previous = threadId;
    const sessions = { ...state.sessions, [settings.permission]: { owner, threadId, name, fullAccess } };
    selectConversation({ sessions }, 'cursor');
  }
  if (input === compactContext) {
    if (!previous) return '当前还没有会话可压缩。';
    const summary = await execute(options, previous, '只总结当前会话，保留用户目标、限制、进度、文件、验证结果和待办。禁止调用工具或执行任务。');
    const fresh = await execute(options, undefined, '以下是上个会话的摘要，仅作为上下文。请只回复“已收到”，禁止执行操作或调用工具。\n' + summary.text);
    if (fresh.threadId === previous) throw Error('Could not start a compacted session');
    save(fresh.threadId);
    return 'Cursor 已用摘要新建会话，后续消息会在新会话继续。\n' + fresh.threadId;
  }

  // Print mode accepts one prompt. Stop its process before resuming with amended input.
  const messages = [asText(input)];
  const original = previous;
  let controller = new AbortController();
  let closed = false;
  onReady?.(extra => {
    if (closed || signal?.aborted) return false;
    messages.push(asText(extra));
    controller.abort();
    return true;
  });
  try {
    for (;;) {
      const prompt = messages.length === 1 ? messages[0] :
        '上一轮已中断。请核对已执行的操作，避免重复，结合以下原请求和补充要求继续。\n' + messages.join('\n补充要求：');
      const result = await execute(options, previous, prompt, controller.signal, save);
      signal?.throwIfAborted();
      if (controller.signal.aborted) {
        controller = new AbortController();
        continue;
      }
      const prefix = original === previous ? '' : 'Cursor 会话：' + name + '\n';
      return prefix + result.text;
    }
  } finally {
    closed = true;
  }
}

async function execute({ project, settings, instructions, observe, fullAccess, signal: stop }, previous, text, restart, onInit) {
  const signal = restart && stop ? AbortSignal.any([restart, stop]) : restart ?? stop;
  signal?.throwIfAborted();
  const args = ['--print', '--output-format', 'stream-json', '--workspace', project];
  if (previous) args.push('--resume', previous);
  if (settings.model !== '默认') args.push('--model', settings.model);
  if (fullAccess) {
    args.push('--sandbox', 'disabled', '--force');
  } else {
    args.push('--sandbox', 'enabled');
    if (settings.permission !== '项目') args.push('--mode', 'ask');
  }
  const prompt = instructions + '\n\n' + text;
  // Windows batch shims can drop stdin, so print mode also receives the prompt as an argument.
  if (prompt.length <= 24000) args.push('--', prompt);
  const child = spawnCli(process.env.CURSOR_BIN || 'cursor-agent', args, {
    cwd: project, stdio: ['pipe', 'pipe', 'pipe']
  });
  const diagnostics = collectDiagnostics(child.stderr);
  let startupError;
  let errorEvent;
  const exited = new Promise(resolve => {
    child.once('error', error => {
      startupError = error;
      resolve(-1);
    });
    child.once('close', resolve);
  });
  let timedOut = false;
  let forceKill;
  function interrupt() {
    child.kill();
    forceKill ??= setTimeout(() => child.kill('SIGKILL'), 3000);
  }
  signal?.addEventListener('abort', interrupt, { once: true });
  const idle = setTimeout(() => {
    timedOut = true;
    interrupt();
  }, 15 * 60 * 1000);
  const lines = createInterface({ input: child.stdout });
  child.stdin.on('error', () => child.kill());
  child.stdin.end(prompt + '\n');
  let result;
  let threadId;
  try {
    for await (const line of lines) {
      if (signal?.aborted || !line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        throw Error('Cursor output invalid', { cause: line.slice(0, 1024) });
      }
      if (!timedOut) idle.refresh();
      if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
        threadId = event.session_id;
        onInit?.(threadId);
      }
      if (event.type === 'tool_call' && ['started', 'completed'].includes(event.subtype)) {
        observe?.('item/' + event.subtype, toolItem(event));
      }
      if (event.type === 'error') errorEvent = event;
      if (event.type === 'result') result = event;
    }
    const code = await exited;
    stop?.throwIfAborted();
    if (signal?.aborted) return;
    if (timedOut) throw Error('IDLE_TIMEOUT');
    if (startupError) throw startupError;
    if (code !== 0 || !threadId || result?.subtype !== 'success' || result.is_error || !result.result?.trim()) {
      throw Error('Cursor turn failed', { cause: { errorEvent, result, stderr: diagnostics() } });
    }
    return { threadId, text: result.result.trim() };
  } finally {
    signal?.removeEventListener('abort', interrupt);
    clearTimeout(idle);
    clearTimeout(forceKill);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
