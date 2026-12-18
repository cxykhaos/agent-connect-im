import { collectDiagnostics } from './errors.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { conversation, selectConversation } from './session.mjs';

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

export async function runCursor({ project, settings, input, owner, instructions, observe, fullAccess, channel }) {
  // Resuming an Ask chat without --mode can keep it in Ask mode.
  const state = conversation('cursor');
  const saved = cursorConversation(settings.permission, state);
  const previous = !fullAccess && saved.owner === owner ? saved.threadId : undefined;
  const args = ['--print', '--output-format', 'stream-json', '--workspace', project];
  if (previous) args.push('--resume', previous);
  if (settings.model !== '默认') args.push('--model', settings.model);
  if (fullAccess) {
    args.push('--sandbox', 'disabled', '--force');
  } else {
    args.push('--sandbox', 'enabled');
    if (settings.permission !== '项目') args.push('--mode', 'ask');
  }
  // QQ includes the local paths of all attachments in the text part.
  const text = Array.isArray(input) ? input.filter(item => item.type === 'text').map(item => item.text).join('\n') : input;
  const child = spawn(process.env.CURSOR_BIN || 'cursor-agent', args, {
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
  const idle = setTimeout(() => {
    timedOut = true;
    child.kill();
    forceKill = setTimeout(() => child.kill('SIGKILL'), 3000);
  }, 15 * 60 * 1000);
  const lines = createInterface({ input: child.stdout });
  child.stdin.on('error', () => child.kill());
  child.stdin.end(instructions + '\n\n' + text + '\n');
  let result;
  let threadId;
  let name;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (!timedOut) idle.refresh();
      if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
        threadId = event.session_id;
        name = previous === threadId ? saved.name : channel + ' · Cursor · ' + new Date().toLocaleString('zh-CN');
        if (!fullAccess) {
          const sessions = { ...state.sessions, [settings.permission]: { owner, threadId, name } };
          selectConversation({ sessions }, 'cursor');
        }
      }
      if (event.type === 'tool_call' && ['started', 'completed'].includes(event.subtype)) {
        observe('item/' + event.subtype, toolItem(event));
      }
      if (event.type === 'error') errorEvent = event;
      if (event.type === 'result') result = event;
    }
    const code = await exited;
    if (timedOut) throw Error('IDLE_TIMEOUT');
    if (startupError) throw startupError;
    if (code !== 0 || !threadId || result?.subtype !== 'success' || result.is_error || !result.result?.trim()) {
      throw Error('Cursor turn failed', { cause: { errorEvent, result, stderr: diagnostics() } });
    }
    if (fullAccess) return 'Cursor 单次会话：' + threadId + '\n' + result.result.trim();
    const prefix = previous === threadId ? '' : 'Cursor 会话：' + name + '\n';
    return prefix + result.result.trim();
  } finally {
    clearTimeout(idle);
    clearTimeout(forceKill);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
