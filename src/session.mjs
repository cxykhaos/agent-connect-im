import { collectDiagnostics } from './errors.mjs';
import { createInterface } from 'node:readline';
import { spawnCli } from './spawn-cli.mjs';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

function statePath(agent) {
  return agent === 'cursor' ? 'cursor-conversation.json' : 'conversation.json';
}
export const compactContext = Symbol('compactContext');
function userInput(value) {
  return Array.isArray(value) ? value : [{ type: 'text', text: value, text_elements: [] }];
}
export function conversation(agent = 'codex') {
  const path = statePath(agent);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}
export function selectConversation(state, agent = 'codex') {
  const path = statePath(agent);
  writeFileSync(path + '.tmp', JSON.stringify(state), { mode: 0o600 });
  renameSync(path + '.tmp', path);
}

// Store access on the selected conversation, never in global preferences.
export function setAccess(agent, permission, owner, fullAccess) {
  const state = conversation(agent);
  const current = agent === 'cursor' ? state.sessions?.[permission] : state;
  const saved = current?.owner === owner ? current : { owner };
  const updated = { ...saved, fullAccess };
  if (agent === 'cursor') {
    selectConversation({ sessions: { ...state.sessions, [permission]: updated } }, agent);
  } else {
    selectConversation(updated);
  }
}

async function compactThread(threadId, request, next) {
  // The RPC acknowledges scheduling. Only the completed turn confirms compaction.
  await request('thread/compact/start', { threadId });
  let compactedTurn;
  while (true) {
    const { method, params } = await next();
    if (params?.threadId !== threadId) continue;
    if (method === 'thread/compacted' ||
        (method === 'item/completed' && params.item.type === 'contextCompaction')) {
      compactedTurn = params.turnId;
    }
    if (method === 'error' && !params.willRetry) throw Error('Compaction failed', { cause: params.error });
    if (method !== 'turn/completed') continue;
    if (params.turn.status !== 'completed' || params.turn.id !== compactedTurn) {
      throw Error(params.turn.status, { cause: params.turn.error });
    }
    return;
  }
}

export async function runTurn(project, options, input, owner, instructions, observe, onReady, channel, signal, bin = process.env.CODEX_BIN || 'codex') {
  signal?.throwIfAborted();
  const saved = conversation();
  const previous = saved.owner === owner ? saved.threadId : undefined;
  if (input === compactContext && !previous) return '当前还没有会话可压缩。';
  const child = spawnCli(bin, ['app-server'], {
    cwd: project, stdio: ['pipe', 'pipe', 'pipe']
  });
  const diagnostics = collectDiagnostics(child.stderr);
  const exited = new Promise(resolve => child.once('close', resolve));
  let startupError;
  let timedOut = false;
  const idle = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 15 * 60 * 1000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.on('error', error => {
    startupError = error;
    child.stdout.destroy();
  });
  child.stdin.on('error', () => child.kill());
  let sequence = 0;
  const steering = new Map();
  let closed = false;
  let target;
  let forceKill;
  function interrupt() {
    if (target && !closed) {
      child.stdin.write(JSON.stringify({ id: ++sequence, method: 'turn/interrupt', params: target }) + '\n');
    } else {
      child.kill();
    }
    forceKill = setTimeout(() => child.kill('SIGKILL'), 5000);
  }
  signal?.addEventListener('abort', interrupt, { once: true });
  async function next() {
    const event = await lines.next();
    if (event.done) throw startupError ?? Error('Codex disconnected', { cause: diagnostics() });
    const data = JSON.parse(event.value);
    if (data.id != null || /^(item|turn)\//.test(data.method)) idle.refresh();
    if (data.method && data.id != null) {
      child.stdin.write(JSON.stringify({ id: data.id, error: { code: -32601, message: 'Non-interactive client' } }) + '\n');
    }
    return data;
  }
  async function request(method, params) {
    signal?.throwIfAborted();
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    while (true) {
      const event = await next();
      if (event.method || event.id !== id) continue;
      if (event.error) throw Error(method + ' failed', { cause: event.error });
      return event.result;
    }
  }
  try {
    await request('initialize', { capabilities: { experimentalApi: true }, clientInfo: { name: 'agent_connect_im', title: 'agent-connect-im', version: '0.1.0' } });
    const params = { ...options, cwd: project, approvalPolicy: 'never', developerInstructions: instructions };
    async function openThread() {
      if (!previous) return request('thread/start', params);
      const resume = { ...params, threadId: previous, excludeTurns: true };
      try {
        return await request('thread/resume', resume);
      } catch (error) {
        if (!error.cause?.message?.includes('active writer')) throw error;
        return request('thread/fork', resume);
      }
    }
    const { thread } = await openThread();
    const threadId = thread.id;
    const created = threadId !== previous;
    const name = created ? channel + ' 私聊 · ' + new Date().toLocaleString('zh-CN', {hour12:false}) : saved.name;
    const selected = { owner, threadId, name, fullAccess: options.sandbox === 'danger-full-access' };
    if (input === compactContext) {
      await compactThread(threadId, request, next);
      if (created) {
        await request('thread/name/set', { threadId, name }).catch(() => {});
        selectConversation(selected);
        return '已在新分支压缩上下文，接下来继续使用「' + name + '」。';
      }
      return '上下文已压缩，可以在当前会话继续聊。';
    }
    const { turn } = await request('turn/start', { threadId, input: userInput(input) });
    target = { threadId, turnId: turn.id };
    if (created) selectConversation(selected);
    // The turn loop owns stdout, including acknowledgements for concurrent follow-ups.
    onReady?.(text => {
      if (closed || signal?.aborted) return false;
      const id = ++sequence;
      const params = { threadId, expectedTurnId: turn.id, input: userInput(text) };
      return new Promise((resolve, reject) => {
        steering.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method: 'turn/steer', params }) + '\n');
      });
    });
    let result = '';
    while (true) {
      const event = await next();
      if (!event.method && steering.has(event.id)) {
        const pending = steering.get(event.id);
        if (event.error) pending.reject(Error('Steering failed', { cause: event.error }));
        else pending.resolve(event.result?.turnId === turn.id);
        steering.delete(event.id);
        continue;
      }
      const { method, params: data } = event;
      if (data?.threadId !== threadId) continue;
      if (method === 'error' && !data.willRetry && (!data.turnId || data.turnId === turn.id)) {
        throw Error('Turn failed', { cause: data.error });
      }
      if (data.turnId === turn.id && data.item && (method === 'item/started' || method === 'item/completed')) {
        observe?.(method, data.item);
      }
      if (method === 'item/completed' && data.turnId === turn.id && data.item.type === 'agentMessage') {
        result = data.item.text;
      }
      if (method === 'turn/completed' && data.turn.id === turn.id) {
        closed = true;
        if (signal?.aborted && data.turn.status === 'interrupted') throw signal.reason;
        if (data.turn.status !== 'completed' || !result) throw Error(data.turn.status, { cause: data.turn.error });
        if (created) await request('thread/name/set', { threadId, name }).catch(() => {});
        return created ? 'Codex 会话：' + name + '\n' + result.trim() : result.trim();
      }
    }
  } catch (error) {
    if (timedOut) throw Error('IDLE_TIMEOUT');
    throw error;
  } finally {
    closed = true;
    signal?.removeEventListener('abort', interrupt);
    clearTimeout(forceKill);
    for (const { resolve } of steering.values()) resolve(false);
    clearTimeout(idle);
    child.stdin.end();
    // Wait for the writer lock to be released before resuming the same thread.
    const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(kill);
  }
}
