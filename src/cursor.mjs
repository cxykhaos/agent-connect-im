import { collectDiagnostics } from './errors.mjs';
import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compactDesktopTurn, desktopEnabled, hostHasSession, runDesktopTurn, steerDesktopTurn } from './desktop.mjs';
import { compactContext, conversation, selectConversation } from './session.mjs';
import { imUserPrompt } from './im-instructions.mjs';
import { spawnCli } from './spawn-cli.mjs';

const efforts = { 低: 'low', 中: 'medium', 高: 'high', 极高: 'xhigh', Ultra: 'max' };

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

export function cursorModel(settings) {
  const params = [];
  if (settings.context && settings.context !== '默认') params.push('context=' + settings.context);
  const effort = efforts[settings.effort];
  if (effort) params.push('effort=' + effort);
  const base = settings.model === '默认' ? (params.length ? 'auto' : '') : settings.model;
  if (!base) return '';
  return params.length ? base + '[' + params.join(',') + ']' : base;
}

function dedupeAttachmentLines(text) {
  const seen = new Set();
  return text.split('\n').filter(line => {
    if (!line.startsWith('附件本机路径：')) return true;
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  }).join('\n');
}

function asText(input) {
  if (typeof input === 'string') return dedupeAttachmentLines(input);
  const texts = input.filter(item => item.type === 'text').map(item => item.text);
  const images = input.filter(item => item.type === 'localImage' && item.path).map(item => item.path);
  let joined = dedupeAttachmentLines(texts.join('\n'));
  if (images.length && !images.every(path => joined.includes(path))) {
    joined = [joined, '附件本机路径：' + JSON.stringify(images)].filter(Boolean).join('\n');
  }
  return dedupeAttachmentLines(joined);
}

function inboxDir() {
  const path = resolve('inbox');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

export async function runCursor(options) {
  const { settings, input, owner, fullAccess, channel, onReady, signal, notify } = options;
  const state = conversation('cursor');
  const saved = cursorConversation(settings.permission, state);
  let previous = saved.owner === owner ? saved.threadId : undefined;
  let name = saved.name;
  let desktop = saved.desktop === true;
  function save(threadId, onDesktop = desktop) {
    if (previous !== threadId) name = channel + ' · Cursor · ' + new Date().toLocaleString('zh-CN');
    previous = threadId;
    desktop = onDesktop;
    const sessions = { ...state.sessions, [settings.permission]: { owner, threadId, name, fullAccess, desktop } };
    selectConversation({ sessions }, 'cursor');
  }
  if (input === compactContext) {
    if (!previous) return '当前还没有会话可压缩。';
    if (desktop && desktopEnabled() && await hostHasSession(previous).catch(() => false)) {
      const compacted = await compactDesktopTurn({
        project: options.project, settings, previous, fullAccess, observe: options.observe, signal,
        modelId: cursorModel(settings), notify: options.notify
      });
      return compacted.text;
    }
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
  onReady?.(async extra => {
    if (closed || signal?.aborted) return false;
    const text = asText(extra);
    if (desktop) {
      try {
        if (await steerDesktopTurn(text)) {
          messages.push(text);
          return true;
        }
      } catch {}
    }
    messages.push(text);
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

async function execute(options, previous, text, restart, onInit) {
  const { project, settings, instructions, observe, fullAccess, signal: stop, channel, notify } = options;
  const signal = restart && stop ? AbortSignal.any([restart, stop]) : restart ?? stop;
  signal?.throwIfAborted();
  const resumed = Boolean(previous);
  if (desktopEnabled()) {
    const onDesktop = previous && await hostHasSession(previous).catch(() => false) ? previous : undefined;
    if (!onDesktop) {
      writeFileSync(join(inboxDir(), 'im-collab-rules.txt'), instructions + '\n', { mode: 0o600 });
    }
    try {
      return await runDesktopTurn({
        project, settings, previous: onDesktop, prompt: imUserPrompt(instructions, text, Boolean(onDesktop)),
        fullAccess, observe, signal, notify, onInit: threadId => onInit?.(threadId, true),
        title: channel + ' · Cursor · ' + new Date().toLocaleString('zh-CN'),
        modelId: cursorModel(settings)
      });
    } catch (error) {
      if (signal?.aborted || onDesktop) throw error;
    }
  }
  return executeCli(options, previous, text, restart, onInit);
}

function cliPrompt(prompt, args) {
  const limit = process.platform === 'win32' ? 6000 : 24000;
  if (prompt.length <= limit) {
    args.push('--', prompt);
    return;
  }
  const file = join(inboxDir(), 'prompt-' + Date.now() + '.txt');
  writeFileSync(file, prompt, { mode: 0o600 });
  args.push('--', '请阅读并执行这个文件中的完整请求：' + file);
}

async function executeCli({ project, settings, instructions, observe, fullAccess, signal: stop }, previous, text, restart, onInit) {
  const signal = restart && stop ? AbortSignal.any([restart, stop]) : restart ?? stop;
  signal?.throwIfAborted();
  if (!resumed) {
    writeFileSync(join(inboxDir(), 'im-collab-rules.txt'), instructions + '\n', { mode: 0o600 });
  }
  const args = ['--print', '--output-format', 'stream-json', '--workspace', project, '--add-dir', inboxDir()];
  if (previous) args.push('--resume', previous);
  const model = cursorModel(settings);
  if (model) args.push('--model', model);
  if (fullAccess) {
    args.push('--sandbox', 'disabled', '--force');
  } else {
    args.push('--sandbox', 'enabled');
    if (settings.permission !== '项目') args.push('--mode', 'ask');
  }
  const prompt = imUserPrompt(instructions, text, resumed);
  // Windows batch shims can drop stdin, so print mode also receives the prompt as an argument.
  cliPrompt(prompt, args);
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
  const configured = Number(process.env.IM_AGENT_IDLE_MS);
  const idleMs = Number.isFinite(configured) && configured > 0 ? configured : 12 * 60 * 1000;
  const idle = setTimeout(() => {
    timedOut = true;
    interrupt();
  }, idleMs);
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
        onInit?.(threadId, false);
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
