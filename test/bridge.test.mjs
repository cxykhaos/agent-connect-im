import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handler } from '../src/bridge.mjs';
import { controls, optionsFor } from '../src/controls.mjs';
import { progress } from '../src/progress.mjs';
import { attachments } from '../src/media.mjs';
import { incoming, receiveFiles } from '../src/inbox.mjs';
import { compactContext, conversation, selectConversation } from '../src/session.mjs';

function sandbox(t) {
  const cwd = process.cwd();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'im-test-')));
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function chat(t, options) {
  const replies = [];
  const receive = handler({ project: sandbox(t), channel: 'QQ', binding: { owner: 'a' }, ...options });
  const send = (content, extra) => receive({ direct: true, sender: 'a', content,
    reply: async line => replies.push(line), ...extra });
  return { send, replies };
}

test('pairing requires a private code, persists once and ignores other accounts', async t => {
  const owners = [];
  const { send, replies } = chat(t, { binding: { code: 'pair' }, saveOwner: sender => owners.push(sender) });
  await send('pair', { direct: false });
  await send('guess');
  await send('pair');
  await send('/状态', { sender: 'b' });
  assert.deepEqual(owners, ['a']);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /配对成功/);
});

test('read-only default, Ultra setting and full access opt-in', async t => {
  const { send, replies } = chat(t, {});
  assert.equal(optionsFor(process.cwd(), controls().current()).sandbox, 'read-only');
  await send('/无沙箱 test');
  assert.match(replies[0], /未启用/);
  await send('/思考 ultra');
  await send('/权限 项目');
  const saved = controls().current();
  const opts = optionsFor(process.cwd(), saved);
  assert.equal(opts.config.model_reasoning_effort, 'ultra');
  assert.equal(opts.sandbox, 'workspace-write');
  assert.equal(optionsFor(process.cwd(), saved, true).sandbox, 'danger-full-access');
});

test('follow-ups reach a running turn, even if the RPC is still starting', async t => {
  const first = Promise.withResolvers();
  let onReady;
  const prompts = [];
  const { send, replies } = chat(t, { allowFullAccess: true, answer: async (prompt, settings, sender, observe, full, ready) => {
    onReady = ready;
    observe('item/completed', { type: 'commandExecution', id: '1' });
    return first.promise;
  } });
  const started = send('first');
  const followup = send('second');
  onReady(async prompt => { prompts.push(prompt); return true; });
  await followup;
  await send('/状态');
  await send('/无沙箱 third');
  first.resolve('finished');
  await started;
  assert.deepEqual(prompts, ['second']);
  assert.match(replies[1], /已执行 1 步/);
  assert.match(replies[2], /不能中途提高权限/);
  assert.match(replies.at(-1), /finished/);
});

test('a delayed result delivery does not swallow the next message', async t => {
  const delivered = Promise.withResolvers();
  const sending = Promise.withResolvers();
  const { send, replies } = chat(t, { answer: async prompt => 'result ' + prompt });
  const first = send('first', { reply: async () => { sending.resolve(); await delivered.promise; } });
  await sending.promise;
  await send('second');
  delivered.resolve();
  await first;
  assert.match(replies[0], /result second/);
});

test('QQ resumes only unconfirmed segments with a fresh reply window', async t => {
  const answer = '进度🎸'.repeat(1800);
  let runs = 0;
  const { send, replies } = chat(t, { answer: async () => { runs++; return answer; } });
  const segments = [];
  const denied = () => { throw Object.assign(Error('denied'), { httpStatus: 403 }); };
  await send('test', {
    reply: text => {
      if (segments.length) denied();
      segments.push(text);
    },
    proactive: denied
  });
  assert.equal(segments.length, 1);
  await send('/续发', { sender: 'other' });
  assert.deepEqual(replies, []);
  const deliver = text => segments.push(text);
  await send('/续发', { reply: deliver, proactive: deliver });
  assert.equal(runs, 1);
  assert.ok(segments.every(text => Array.from(text).length <= 920));
  assert.equal(segments.join('').split('\n').slice(1).join('\n'), answer);
  await send('/续发');
  assert.match(replies[0], /没有待续发/);
});

test('QQ status recovers blocked pushes and /new clears pending replies', async t => {
  const { send, replies } = chat(t, { answer: async () => '长'.repeat(4600) });
  const blocked = { proactive: () => { throw { httpStatus: 403 }; } };
  await send('first', blocked);
  assert.match(replies.at(-1), /续发/);
  await send('/状态');
  assert.equal(replies.join('').match(/长/g).length, 4600);
  await send('second', blocked);
  await send('/new');
  await send('/续发');
  assert.match(replies.at(-1), /没有待续发/);
});

test('compaction uses the saved conversation and /new resets it', async t => {
  const requests = [];
  const { send, replies } = chat(t, { answer: async input => { requests.push(input); return '已压缩'; } });
  selectConversation({ threadId: 'abc', name: '测试', owner: 'a' });
  await send('/会话');
  assert.match(replies[0], /abc/);
  await send('/compact');
  assert.deepEqual(requests, [compactContext]);
  await send('/new');
  assert.deepEqual(conversation(), {});
});

test('QQ streaming shows successive counts, ignores duplicate steps and sends a separate result', async t => {
  let clock = 0;
  let refresh;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', callback => { refresh = callback; });
  const frames = [];
  const replies = [];
  const stream = { update: async text => frames.push(text), complete: async () => frames.push('done') };
  const task = progress(() => stream, async text => replies.push(text));
  const step = { id: '1', type: 'commandExecution', command: 'npm test' };
  task.observe('item/started', step);
  assert.match(task.status(), /正在运行测试/);
  task.observe('item/completed', step);
  task.observe('item/completed', step);
  await new Promise(resolve => setImmediate(resolve));
  clock = 4100;
  refresh();
  await new Promise(resolve => setImmediate(resolve));
  task.observe('item/completed', { id: '2', type: 'fileChange' });
  clock = 8300;
  refresh();
  await task.sendResult('answer');
  assert.ok(frames[1].startsWith(frames[0]));
  assert.match(frames[1], /已执行 1 步/);
  assert.ok(frames[2].startsWith(frames[1]));
  assert.match(frames[2], /已执行 2 步/);
  assert.match(frames[3], /处理结束/);
  assert.equal(frames[4], 'done');
  assert.match(replies[0], /answer/);
});

test('only explicit user commands can send project files, hidden files and symlinks are blocked', async t => {
  const sent = [];
  const bot = { sendFile: async (_, { buffer }) => { sent.push(buffer.toString()); return { message: {} }; } };
  const { send, replies } = chat(t, { answer: async () => '/文件 result.txt',
    media: (...args) => attachments(bot, process.cwd())(...args) });
  writeFileSync('result.txt', 'ok');
  writeFileSync('.env', 'hidden');
  symlinkSync('.env', 'alias.txt');
  await send('what is the result?');
  await send('/文件 alias.txt');
  await send('/文件 .env');
  await send('/文件 result.txt');
  assert.deepEqual(sent, ['ok']);
  assert.match(replies[0], /\/文件 result.txt/);
});

test('QQ receives image and file, checks size and redirect destinations', async t => {
  sandbox(t);
  const img = { url: 'https://example.qpic.cn/image', filename: '../image.png' };
  const file = { url: 'https://example.qpic.cn/file', filename: 'readme.txt' };
  const items = incoming({ attachments: [img, file], msgElements: [{ attachments: [img] }] });
  assert.equal(items.length, 2);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/redirect') return Response.redirect('https://example.org/');
    return new Response(url.pathname === '/image' ? Buffer.from('89504e470d0a1a0a', 'hex') : 'hello');
  });
  const [text, image] = await receiveFiles(items, '请查看');
  assert.match(text.text, /readme.txt/);
  assert.equal(image.type, 'localImage');
  assert.ok(image.path.startsWith(join(process.cwd(), 'inbox')));
  await assert.rejects(receiveFiles([{ ...img, size: 51 * 1024 ** 2 }]), /TOO_LARGE/);
  await assert.rejects(receiveFiles([{ url: 'https://example.qpic.cn/redirect' }]), /UNSUPPORTED_ADDRESS/);
});


test('Cursor acknowledges added messages and reports active status', async t => {
  const pending = Promise.withResolvers();
  const { send, replies } = chat(t, { agent: 'cursor', answer: async (...args) => {
    args.at(-1)(text => text === 'second');
    return pending.promise;
  } });
  const first = send('first');
  await send('second');
  await send('/状态');
  await send('/思考 Ultra');
  await send('/压缩');
  pending.resolve('done');
  await first;
  assert.match(replies[0], /已追加/);
  assert.match(replies[1], /Cursor · 用时/);
  assert.match(replies[2], /仅适用于 Codex/);
  assert.match(replies[3], /正在执行/);
  assert.match(replies[4], /done/);
});

test('Cursor CLI resumes only the selected permission and keeps Codex state separate', { skip: process.platform === 'win32' }, async t => {
  const { send, replies } = chat(t, { agent: 'cursor', allowFullAccess: true });
  selectConversation({ owner: 'a', threadId: 'codex-id', name: 'codex' });
  const bin = join(process.cwd(), 'mock-cursor');
  const original = process.env.CURSOR_BIN;
  process.env.CURSOR_BIN = bin;
  t.after(() => {
    if (original === undefined) delete process.env.CURSOR_BIN;
    else process.env.CURSOR_BIN = original;
  });
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    'const input = require("node:fs").readFileSync(0, "utf8");',
    'const id = args.includes("ask") ? "ask-id" : "write-id";',
    'const emit = obj => console.log(JSON.stringify(obj));',
    'emit({type:"system",subtype:"init",session_id:id});',
    'emit({type:"tool_call",subtype:"completed",call_id:"step",tool_call:{readToolCall:{}}});',
    'emit({type:"result",subtype:"success",result:args.join(" ")+" "+input.trim().split("\\n").at(-1)});'
  ].join('\n'), { mode: 0o700 });
  await send('/模型 local-test');
  await send('first');
  assert.match(replies.at(-1), /已执行 1 步/);
  assert.match(replies.at(-1), /--model local-test --sandbox enabled --mode ask first/);
  await send('second');
  assert.match(replies.at(-1), /--resume ask-id/);
  await send('/权限 项目');
  await send('third');
  assert.doesNotMatch(replies.at(-1), /--(?:resume|mode|force)\b/);
  await send('/无沙箱 one-off');
  assert.match(replies.at(-1), /--sandbox disabled --force one-off/);
  assert.doesNotMatch(replies.at(-1), /--resume/);
  await send('/new');
  await send('/会话');
  assert.match(replies.at(-1), /会创建 Cursor/);
  await send('/权限 只读');
  await send('/会话');
  assert.match(replies.at(-1), /ask-id/);
  assert.equal(conversation().threadId, 'codex-id');
  assert.equal(controls().current().model, '默认');
});


function mockCli(t, variable, source) {
  const original = process.env[variable];
  const path = join(process.cwd(), variable.toLowerCase() + '.cjs');
  writeFileSync(path, '#!/usr/bin/env node\n' + source, { mode: 0o700 });
  process.env[variable] = path;
  t.after(() => {
    if (original === undefined) delete process.env[variable];
    else process.env[variable] = original;
  });
}

test('Codex reports final errors once, keeps retries quiet and recovers next turn', { skip: process.platform === 'win32' }, async t => {
  const { send, replies } = chat(t, {});
  mockCli(t, 'CODEX_BIN', `
    const emit = data => console.log(JSON.stringify(data));
    const threadId = 'chat';
    const turnId = 'turn';
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line);
      if (method === 'thread/compact/start') {
        emit({id,error:{message:'HTTP 401 unauthorized, Authorization: Bearer secret-text'}});
        return;
      }
      emit({id,result:{thread:{id:threadId},turn:{id:turnId}}});
      if (method !== 'turn/start') return;
      const prompt = params.input[0].text;
      const error = {message:'Too many requests, api_key=secret-text',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:429}}};
      emit({method:'error',params:{threadId,turnId,error,willRetry:prompt !== 'limit'}});
      if (prompt === 'limit') return;
      if (prompt === 'fail') {
        emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed',error:{message:'HTTP 503 upstream unavailable, token=secret-text'}}}});
        return;
      }
      emit({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',text:'finished'}}});
      emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
    });
  `);
  await send('limit');
  await send('fail');
  await send('retry');
  await send('/compact');
  assert.equal(replies.length, 5);
  assert.match(replies[0], /Codex 请求失败（HTTP 429）。请求被限流/);
  assert.match(replies[1], /HTTP 503.*模型服务异常/);
  assert.match(replies[2], /finished/);
  assert.match(replies[4], /上下文压缩失败.*HTTP 401.*认证失败/);
  assert.match(replies[0], /报错：Too many requests/);
  assert.match(replies[1], /报错：HTTP 503 upstream unavailable/);
  assert.doesNotMatch(replies.join(''), /secret-text/);
});

test('Cursor errors from result and stderr reach the paired user without raw diagnostics', { skip: process.platform === 'win32' }, async t => {
  const { send, replies } = chat(t, { agent: 'cursor' });
  mockCli(t, 'CURSOR_BIN', `
    const input = require('node:fs').readFileSync(0, 'utf8');
    if (input.includes('quota')) {
      console.log(JSON.stringify({type:'result',is_error:true,result:'insufficient_quota balance exhausted, api_key=private-value'}));
    } else {
      console.error('HTTP 401 unauthorized, token=private-value');
    }
    process.exitCode = 1;
  `);
  await send('quota');
  await send('login');
  assert.match(replies[0], /Cursor 请求失败.*额度不足/);
  assert.match(replies[1], /Cursor 请求失败.*HTTP 401.*认证失败/);
  assert.match(replies[0], /报错：insufficient_quota balance exhausted/);
  assert.match(replies[1], /报错：HTTP 401 unauthorized/);
  assert.doesNotMatch(replies.join(''), /private-value/);
});

test('delivery failure sends one short fallback without repeating the request', async t => {
  let executions = 0;
  const { send, replies } = chat(t, { answer: async () => { executions++; return 'done'; } });
  await send('test', { reply: async text => {
    replies.push(text);
    if (replies.length === 1) throw Error('network error token=private-value');
  } });
  assert.equal(executions, 1);
  assert.equal(replies.length, 2);
  assert.match(replies[1], /回复失败/);
  assert.doesNotMatch(replies[1], /private-value/);
});


test('Cursor interrupts instead of waiting and saves compacted state only after the handoff', { skip: process.platform === 'win32', timeout: 8000 }, async t => {
  const { send, replies } = chat(t, { agent: 'cursor' });
  mockCli(t, 'CURSOR_BIN', `
    const fs = require('node:fs');
    const text = fs.readFileSync(0, 'utf8');
    const emit = event => console.log(JSON.stringify(event));
    const fresh = text.includes('以下是上个会话的摘要');
    emit({type:'system',subtype:'init',session_id:fresh ? 'new-id' : 'old-id'});
    if (fresh && (!text.includes('saved-summary') || process.argv.includes('--resume'))) process.exit(1);
    if (text.includes('original') && !text.includes('added')) {
      setTimeout(() => process.exit(1), 5000);
    } else {
      const result = text.includes('只总结') ? 'saved-summary' : text;
      emit({type:'result',subtype:'success',result});
    }
  `);
  const first = send('original');
  await send('added');
  await first;
  assert.match(replies[0], /已追加/);
  assert.match(replies.at(-1), /original[\s\S]*added/);
  await send('/compact');
  assert.match(replies.at(-1), /摘要新建会话/);
  assert.equal(conversation('cursor').sessions['只读'].threadId, 'new-id');
  await send('/压缩');
  assert.match(replies.at(-1), /压缩失败/);
  assert.equal(conversation('cursor').sessions['只读'].threadId, 'new-id');
});

test('voice replies use the text result and voice input is steered as text', async t => {
  const requests = [];
  const finish = Promise.withResolvers();
  const { send, replies } = chat(t, {
    media: async line => requests.push(line),
    answer: async (text, settings, user, observe, full, ready) => {
      ready(extra => { requests.push(extra); return true; });
      return finish.promise;
    }
  });
  const first = send('/语音回复 当前任务');
  await send('', { attachments: [{ transcript: '补充要求' }] });
  finish.resolve('回复内容');
  await first;
  assert.deepEqual(requests, ['补充要求', '/朗读 回复内容']);
  assert.match(replies.at(-1), /回复内容/);
});
