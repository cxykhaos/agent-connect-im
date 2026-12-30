import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { approvalNotice, describeExecApproval, interactionAnswer, pendingQuestion } from './desktop-approval.mjs';

const service = '/agent.v1.AgentHostService/';
let live;

export function projectSlug(project) {
  return project.replace(/^[A-Za-z]:/, letter => letter[0].toLowerCase()).replace(/[:\\/]+/g, '-').replace(/-+$/g, '');
}

export function desktopStore() {
  return process.env.IM_DESKTOP_STORE || join(homedir(), '.grok', 'agent-host-daemon');
}

export const DELIVERY = { QUEUE: 1, NOW: 2, STEERED: 3, INTERRUPTED: 4 };

export function normalizeDelivery(value) {
  if (value === DELIVERY.QUEUE || value === 'QUEUE' || value === 'AGENT_HOST_SEND_DELIVERY_QUEUE') return DELIVERY.QUEUE;
  if (value === DELIVERY.NOW || value === 'NOW' || value === 'AGENT_HOST_SEND_DELIVERY_NOW') return DELIVERY.NOW;
  if (value === DELIVERY.STEERED || value === 'STEERED' || value === 'AGENT_HOST_SEND_DELIVERY_STEERED') return DELIVERY.STEERED;
  if (value === DELIVERY.INTERRUPTED || value === 'INTERRUPTED' || value === 'AGENT_HOST_SEND_DELIVERY_INTERRUPTED') return DELIVERY.INTERRUPTED;
  return 0;
}

export function resumeDelivery({ previous } = {}) {
  return previous ? DELIVERY.STEERED : undefined;
}

export function sessionUpdatedAt(sessionId) {
  if (!sessionId) return 0;
  try {
    const meta = JSON.parse(readFileSync(join(desktopStore(), 'sessions', sessionId, 'meta.json'), 'utf8'));
    return Number(meta.updatedAtMs) || 0;
  } catch {
    return 0;
  }
}

export function activityHeartbeat(updatedAtMs) {
  return {
    method: 'item/completed',
    item: {
      id: 'desktop-activity-' + updatedAtMs,
      type: 'agentMessage',
      phase: 'commentary',
      text: '桌面会话仍在执行'
    }
  };
}

export function historyReply(tree) {
  const nodes = Array.isArray(tree?.nodes) ? tree.nodes : [];
  const leafId = tree?.leafNodeId || tree?.leaf_node_id;
  const leaf = nodes.find(node => (node.nodeId || node.node_id) === leafId) || nodes.at(-1);
  return String(leaf?.replyPreview || leaf?.reply_preview || '').trim();
}

export function findDesktopPipe(names = readdirSync('\\\\.\\pipe\\')) {
  return names.find(name => /^grok-build-desktop-/i.test(name) && !/-grep$/i.test(name));
}

function socketName(name) {
  return /^grok-build-desktop-/i.test(name) && !/-grep$/i.test(name);
}

export function findDesktopEndpoint() {
  if (process.env.IM_DESKTOP_SOCKET) {
    const path = process.env.IM_DESKTOP_SOCKET.replace(/^unix:\/\//, '');
    return { path };
  }
  if (process.platform === 'win32') {
    try {
      const name = findDesktopPipe();
      return name ? { path: '\\\\.\\pipe\\' + name } : undefined;
    } catch {
      return undefined;
    }
  }
  const dirs = [tmpdir(), '/tmp', desktopStore(), join(homedir(), '.grok'), join(homedir(), '.cursor')];
  for (const dir of dirs) {
    try {
      for (const name of readdirSync(dir)) {
        if (socketName(name)) return { path: join(dir, name) };
      }
    } catch {}
  }
  return undefined;
}

function desktopAuthFile() {
  return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Cursor', 'auth.dpapi');
}

function unixToken() {
  return process.env.CURSOR_AUTH_TOKEN || process.env.CURSOR_API_KEY || '';
}

export function desktopEnabled() {
  if (process.env.IM_CURSOR_DESKTOP === '0') return false;
  const bin = process.env.CURSOR_BIN;
  if (bin && !/(^|[\\/])cursor-agent(\.cmd|\.exe|\.ps1)?$/i.test(bin)) return false;
  try {
    if (!findDesktopEndpoint()) return false;
    if (process.platform === 'win32') return existsSync(desktopAuthFile());
    return Boolean(unixToken());
  } catch {
    return false;
  }
}

function desktopAccessToken() {
  if (process.platform !== 'win32') {
    const token = unixToken();
    if (!token) throw Error('desktop auth unavailable');
    return token;
  }
  if (!existsSync(desktopAuthFile())) throw Error('desktop auth unavailable');
  const saved = JSON.parse(readFileSync(desktopAuthFile(), 'utf8'));
  if (!saved?.dpapi) throw Error('desktop auth unavailable');
  const script = "Add-Type -AssemblyName System.Security; $b64 = [Console]::In.ReadToEnd().Trim(); $bytes = [Convert]::FromBase64String($b64); $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser'); [Text.Encoding]::UTF8.GetString($plain)";
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    input: saved.dpapi, encoding: 'utf8', windowsHide: true, timeout: 15000
  });
  if (result.status !== 0) throw Error('desktop auth unavailable');
  const token = JSON.parse(result.stdout).accessToken;
  if (!token) throw Error('desktop auth unavailable');
  return token;
}

function tokenTimes(token) {
  const now = Math.floor(Date.now() / 1000);
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return { issuedAtMs: (payload.iat || now) * 1000, expiresAtMs: payload.exp ? payload.exp * 1000 : undefined };
  } catch {
    return { issuedAtMs: now * 1000 };
  }
}

function clientId() {
  const path = 'cursor-desktop.json';
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (saved.clientInstanceId) return saved.clientInstanceId;
  } catch {}
  const clientInstanceId = randomUUID();
  writeFileSync(path, JSON.stringify({ clientInstanceId }), { mode: 0o600 });
  return clientInstanceId;
}

function connect(path) {
  return http2.connect('http://localhost', {
    createConnection: () => net.connect(path)
  });
}

function unary(path, method, body) {
  return new Promise((resolve, reject) => {
    const client = connect(path);
    const data = Buffer.from(JSON.stringify(body ?? {}));
    const req = client.request({
      ':method': 'POST',
      ':path': service + method,
      'content-type': 'application/json',
      'connect-protocol-version': '1',
      'content-length': data.length
    });
    const chunks = [];
    let status = 0;
    const finish = error => {
      client.close();
      if (error) reject(error);
    };
    client.on('error', finish);
    req.on('response', headers => { status = headers[':status']; });
    req.on('data', chunk => chunks.push(chunk));
    req.on('error', finish);
    req.on('end', () => {
      client.close();
      const text = Buffer.concat(chunks).toString('utf8');
      if (status !== 200) return reject(Error(text || 'desktop request failed'));
      resolve(text ? JSON.parse(text) : {});
    });
    req.end(data);
  });
}

function envelope(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const frame = Buffer.alloc(5 + payload.length);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

function readEnvelopes(buffer, onMessage) {
  let offset = 0;
  while (offset + 5 <= buffer.length) {
    const flags = buffer[offset];
    const size = buffer.readUInt32BE(offset + 1);
    if (offset + 5 + size > buffer.length) break;
    const payload = buffer.subarray(offset + 5, offset + 5 + size).toString('utf8');
    offset += 5 + size;
    if (flags & 2) {
      const end = payload ? JSON.parse(payload) : {};
      if (end.error) throw Error(end.error.message || 'desktop stream failed');
    } else if (payload) {
      onMessage(JSON.parse(payload));
    }
  }
  return buffer.subarray(offset);
}

function stream(path, method, body, onMessage, signal) {
  const client = connect(path);
  const data = envelope(body ?? {});
  const req = client.request({
    ':method': 'POST',
    ':path': service + method,
    'content-type': 'application/connect+json',
    'connect-protocol-version': '1'
  });
  let pending = Buffer.alloc(0);
  const closed = new Promise((resolve, reject) => {
    const fail = error => {
      client.close();
      reject(error);
    };
    client.on('error', fail);
    req.on('error', fail);
    req.on('data', chunk => {
      try {
        pending = readEnvelopes(Buffer.concat([pending, chunk]), onMessage);
      } catch (error) {
        fail(error);
      }
    });
    req.on('end', () => {
      client.close();
      resolve();
    });
  });
  const stop = () => {
    req.close();
    client.close();
  };
  signal?.addEventListener('abort', stop, { once: true });
  req.end(data);
  return {
    closed,
    close() {
      signal?.removeEventListener('abort', stop);
      stop();
    }
  };
}

export async function hostHasSession(sessionId) {
  const endpoint = findDesktopEndpoint();
  if (!endpoint || !sessionId) return false;
  const result = await unary(endpoint.path, 'HasSession', { sessionId });
  return result.exists === true;
}

function transcriptPath(project, sessionId) {
  const direct = join(desktopStore(), 'projects', projectSlug(project), 'agent-transcripts', sessionId, sessionId + '.jsonl');
  if (existsSync(direct)) return direct;
  const root = join(desktopStore(), 'projects');
  if (!existsSync(root)) return direct;
  for (const name of readdirSync(root)) {
    const candidate = join(root, name, 'agent-transcripts', sessionId, sessionId + '.jsonl');
    if (existsSync(candidate)) return candidate;
  }
  return direct;
}

export function readTranscript(project, sessionId) {
  const path = transcriptPath(project, sessionId);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

export function assistantText(rows) {
  let text = '';
  for (const row of rows) {
    if (row.role !== 'assistant') continue;
    const chunk = (row.message?.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n').trim();
    if (chunk) text = chunk;
  }
  return text;
}

function toolItem(part, index) {
  const name = part.name || '';
  const id = part.id || name + '-' + index;
  if (/shell|bash|command/i.test(name)) return { id, type: 'commandExecution', command: part.input?.command };
  if (/write|edit|strreplace|delete/i.test(name)) return { id, type: 'fileChange' };
  if (/read|grep|glob|ls/i.test(name)) return { id, type: 'fileRead' };
  if (/websearch|search/i.test(name)) return { id, type: 'webSearch' };
  return { id, type: 'mcpToolCall' };
}

function observeTranscript(rows, seen, observe) {
  rows.forEach((row, rowIndex) => {
    (row.message?.content || []).forEach((part, index) => {
      if (part.type !== 'tool_use') return;
      const item = toolItem(part, rowIndex + '-' + index);
      if (seen.has(item.id)) return;
      seen.add(item.id);
      observe?.('item/started', item);
      observe?.('item/completed', item);
    });
  });
}

function permissions(fullAccess, permission) {
  if (fullAccess) return { approvalMode: 1, replaceLists: true, userConfiguredPolicy: { type: 1 } };
  if (permission === '只读') {
    return {
      approvalMode: 3, readBoundary: 2, promptWorkspaceWrites: true, replaceLists: true,
      userConfiguredPolicy: { type: 3 }
    };
  }
  return {
    approvalMode: 2, readBoundary: 2, promptWorkspaceWrites: false, replaceLists: true,
    userConfiguredPolicy: { type: 2 }
  };
}

function turnMode(fullAccess, permission) {
  return fullAccess || permission !== '只读' ? 1 : 2;
}

function attachmentRoot() {
  const path = resolve('inbox');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

export function desktopUserMessage({ sessionId, clientInstanceId, text, mode, modelId, delivery }) {
  return {
    sessionId,
    clientInstanceId,
    action: {
      userMessageAction: {
        userMessage: { text, messageId: randomUUID(), mode },
        sendToInteractionListener: true
      }
    },
    ...modelId ? { modelId } : {},
    ...delivery ? { delivery } : {}
  };
}

export function desktopSummarizeRequest({ sessionId, clientInstanceId, modelId }) {
  return {
    sessionId,
    clientInstanceId,
    action: { summarizeAction: {} },
    ...modelId ? { modelId } : {}
  };
}

export async function steerDesktopTurn(text) {
  if (!live) return false;
  const sent = await unary(live.path, 'SendAction', desktopUserMessage({
    sessionId: live.sessionId,
    clientInstanceId: live.clientInstanceId,
    text,
    mode: live.mode,
    modelId: live.modelId,
    delivery: 3
  }));
  live.settled = undefined;
  live.turnId = sent.turnId || live.turnId;
  return true;
}

async function answerInteractions(path, sessionId, fullAccess, permission, signal, notify) {
  const announced = new Set();
  const watch = stream(path, 'WatchSessionInteractions', { sessionId }, event => {
    const items = event.snapshot?.interactions || event.state?.interactions || event.interactions || [];
    for (const item of items) {
      const interactionId = item.interactionId || item.interaction_id;
      if (!interactionId || announced.has(interactionId)) continue;
      const pending = pendingQuestion(item);
      const answer = interactionAnswer(item, { fullAccess, permission });
      if (!pending || !answer) continue;
      announced.add(interactionId);
      if (pending.kind === 'execApproval') {
        const approved = Boolean(answer.execApproval?.approved);
        const detail = describeExecApproval(pending.value);
        Promise.resolve(notify?.(approvalNotice({ approved, fullAccess, permission, detail }))).catch(() => {});
      }
      unary(path, 'RespondToInteraction', { sessionId, interactionId, ...answer }).catch(() => {});
    }
  }, signal);
  return watch;
}

async function prepareDesktop({ project, settings, previous, fullAccess, title }) {
  const endpoint = findDesktopEndpoint();
  if (!endpoint) throw Error('desktop unavailable');
  const clientInstanceId = clientId();
  const accessToken = desktopAccessToken();
  const auth = await unary(endpoint.path, 'UpdateDaemonAuth', {
    accessToken, clientInstanceId, ...tokenTimes(accessToken)
  });
  if (auth.accepted !== true) throw Error('desktop auth unavailable');
  await unary(endpoint.path, 'RegisterAgentHostClient', { clientInstanceId, answersWorkspaceHookApprovals: true });
  let sessionId = previous;
  if (!sessionId || !(await hostHasSession(sessionId))) {
    sessionId = randomUUID();
    await unary(endpoint.path, 'CreateSession', {
      sessionId,
      clientInstanceId,
      local: {},
      sessionOptions: { workspacePaths: [project, attachmentRoot()] }
    });
    if (title) await unary(endpoint.path, 'SetSessionTitle', { sessionId, title }).catch(() => {});
  }
  const pushed = await unary(endpoint.path, 'PushAgentHostSessionPermissions', {
    sessionId, clientInstanceId, permissions: permissions(fullAccess, settings.permission)
  });
  if (pushed.accepted !== true) throw Error('desktop permissions unavailable');
  return { path: endpoint.path, clientInstanceId, sessionId };
}

async function waitForTurn({ path, clientInstanceId, sessionId, observe, signal, project, send, notify }) {
  let turnId;
  let settled;
  let expectedTurn;
  const seenSettled = [];
  let lastActivity = Date.now();
  let lastRows = 0;
  const touch = () => { lastActivity = Date.now(); };
  const ours = id => !expectedTurn || id === expectedTurn;
  const takeSettled = value => {
    if (!value || !ours(value.turnId)) return;
    settled = value;
    if (live) live.settled = value;
  };
  const turns = stream(path, 'WatchTurns', { clientInstanceId }, event => {
    if (event.turn?.sessionId !== sessionId) return;
    touch();
    if (event.turn.started?.turnId && ours(event.turn.started.turnId)) {
      turnId = event.turn.started.turnId;
      settled = undefined;
      if (live) {
        live.turnId = turnId;
        live.settled = undefined;
      }
    }
    if (event.turn.settled) {
      seenSettled.push(event.turn.settled);
      takeSettled(event.turn.settled);
    }
  }, signal);
  const interactions = await answerInteractions(path, sessionId, live?.fullAccess, live?.permission, signal, notify);
  const seen = new Set();
  let lastSessionUpdate = sessionUpdatedAt(sessionId);
  const poll = setInterval(() => {
    const rows = readTranscript(project, sessionId);
    if (rows.length !== lastRows) {
      lastRows = rows.length;
      touch();
    }
    observeTranscript(rows, seen, observe);
    const updatedAt = sessionUpdatedAt(sessionId);
    if (updatedAt && updatedAt !== lastSessionUpdate) {
      lastSessionUpdate = updatedAt;
      touch();
      const beat = activityHeartbeat(updatedAt);
      observe?.(beat.method, beat.item);
    }
  }, 1000);
  const interrupt = () => {
    if (turnId) unary(path, 'InterruptTurn', { sessionId, turnId, reason: 'im-interrupt' }).catch(() => {});
  };
  signal?.addEventListener('abort', interrupt, { once: true });
  try {
    const sent = await send();
    const deliveredAs = normalizeDelivery(sent.deliveredAs ?? sent.delivered_as);
    expectedTurn = sent.turnId;
    turnId = expectedTurn || turnId;
    if (live) live.turnId = turnId;
    settled = undefined;
    if (live) live.settled = undefined;
    if (deliveredAs === DELIVERY.QUEUE) {
      observe?.('item/completed', {
        id: 'desktop-queued-' + (expectedTurn || Date.now()),
        type: 'agentMessage',
        phase: 'commentary',
        text: '当前会话仍在执行，新消息已排队'
      });
    }
    for (const value of seenSettled) takeSettled(value);
    touch();
    while (!(settled || live?.settled)) {
      signal?.throwIfAborted();
      if (Date.now() - lastActivity > 15 * 60 * 1000) throw Error('IDLE_TIMEOUT');
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    settled ||= live?.settled;
    if (settled.outcome && settled.outcome !== 'AGENT_HOST_TURN_OUTCOME_COMPLETED' && settled.outcome !== 'COMPLETED') {
      throw Error(settled.detail || settled.error?.detail || 'Cursor turn failed');
    }
    return { turnId, seen };
  } finally {
    clearInterval(poll);
    signal?.removeEventListener('abort', interrupt);
    turns.close();
    interactions.close();
  }
}

export async function runDesktopTurn({ project, settings, previous, prompt, fullAccess, observe, signal, onInit, title, modelId, notify }) {
  const prepared = await prepareDesktop({ project, settings, previous, fullAccess, title });
  onInit?.(prepared.sessionId);
  live = {
    ...prepared, mode: turnMode(fullAccess, settings.permission), modelId,
    fullAccess, permission: settings.permission
  };
  try {
    const { seen } = await waitForTurn({
      ...prepared, observe, signal, project, notify,
      send: () => unary(prepared.path, 'SendAction', desktopUserMessage({
        sessionId: prepared.sessionId,
        clientInstanceId: prepared.clientInstanceId,
        text: prompt,
        mode: turnMode(fullAccess, settings.permission),
        modelId,
        delivery: resumeDelivery({ previous })
      }))
    });
    let rows = [];
    for (let i = 0; i < 20; i++) {
      rows = readTranscript(project, prepared.sessionId);
      if (assistantText(rows)) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    observeTranscript(rows, seen, observe);
    let text = assistantText(rows);
    if (!text) {
      const tree = await unary(prepared.path, 'GetHistoryTree', { sessionId: prepared.sessionId }).catch(() => ({}));
      text = historyReply(tree);
    }
    if (!text) throw Error('Cursor turn failed');
    return { threadId: prepared.sessionId, text };
  } finally {
    live = undefined;
  }
}

export async function compactDesktopTurn({ project, settings, previous, fullAccess, observe, signal, modelId, notify }) {
  if (!previous || !(await hostHasSession(previous))) throw Error('当前桌面会话不可用。');
  const prepared = await prepareDesktop({ project, settings, previous, fullAccess });
  live = {
    ...prepared, mode: turnMode(fullAccess, settings.permission), modelId,
    fullAccess, permission: settings.permission
  };
  try {
    await waitForTurn({
      ...prepared, observe, signal, project, notify,
      send: () => unary(prepared.path, 'SendAction', desktopSummarizeRequest({
        sessionId: prepared.sessionId,
        clientInstanceId: prepared.clientInstanceId,
        modelId: modelId || 'auto'
      }))
    });
    return { threadId: prepared.sessionId, text: 'Cursor 已压缩当前桌面会话。\n' + prepared.sessionId };
  } finally {
    live = undefined;
  }
}
