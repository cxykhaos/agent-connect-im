import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('result delivery success does not send a separate handler failure after media errors', async t => {
  const { send, replies } = chat(t, {
    answer: async () => 'done',
    media: async () => { throw Error('tts down'); }
  });
  await send('/语音回复 ok');
  const text = replies.join('\n');
  assert.match(text, /done/);
  assert.doesNotMatch(text, /消息处理或回复失败/);
  assert.match(text, /语音未发送/);
});

test('undefined agent output still finishes without outer reply failure', async t => {
  const { send, replies } = chat(t, { agent: 'cursor', answer: async () => undefined });
  await send('好吧');
  const text = replies.join('\n');
  assert.doesNotMatch(text, /消息处理或回复失败/);
  assert.match(text, /未返回文本/);
});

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

test('inbound messages are serialized while a reply is still sending', async t => {
  const order = [];
  const gate = Promise.withResolvers();
  const { send } = chat(t, { agent: 'cursor' });
  const first = send('/状态', {
    reply: async text => {
      order.push('first-start');
      await gate.promise;
      order.push('first-end');
      return text;
    }
  });
  const second = send('/状态', { reply: async () => order.push('second') });
  await Promise.resolve();
  assert.deepEqual(order, ['first-start']);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second']);
});

test('explicit full access opt-out, sandbox settings and Ultra', async t => {
  const { send, replies } = chat(t, { allowFullAccess: false });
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
    observe('item/completed', { type: 'agentMessage', id: '2', phase: 'commentary', text: '正在核对结果' });
    observe('item/completed', { type: 'agentMessage', id: '3', phase: 'final_answer', text: '最后的答复' });
    return first.promise;
  } });
  const started = send('first');
  const followup = send('second');
  onReady(async prompt => { prompts.push(prompt); return true; });
  await followup;
  await send('/状态');
  await send('third');
  first.resolve('finished');
  await started;
  assert.deepEqual(prompts, ['second', 'third']);
  assert.match(replies[1], /已执行 1 步/);
  assert.match(replies[2], /已追加.*无沙箱.*已执行 1 步.*正在核对结果/s);
  assert.doesNotMatch(replies[2], /最后的答复/);
  assert.match(replies.at(-1), /finished/);
});

test('interrupt during startup, restore session access after restart and default new sessions to full access', async t => {
  const modes = [];
  const answer = async (prompt, settings, owner, observe, full, ready, signal) => {
    modes.push(full);
    if (prompt === 'starting') {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    return 'ok';
  };
  const { send, replies } = chat(t, { answer });
  const first = send('starting');
  await send('/stop');
  await first;
  assert.equal(replies.length, 1);
  assert.match(replies[0], /已中断/);
  await send('/沙箱');
  const receive = handler({ project: process.cwd(), channel: 'QQ', binding: { owner: 'a' }, answer });
  const resume = content => receive({ direct: true, sender: 'a', content, reply: async text => replies.push(text) });
  await resume('restricted');
  await resume('/无沙箱');
  await resume('next');
  await resume('/沙箱');
  await resume('/new');
  await resume('fresh');
  assert.deepEqual(modes, [true, false, true, true]);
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
  let linked = true;
  try {
    symlinkSync('.env', 'alias.txt');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    linked = false;
  }
  await send('what is the result?');
  if (linked) await send('/文件 alias.txt');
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
  const { send, replies } = chat(t, { agent: 'cursor', answer: async (input, settings, sender, observe, full, ready) => {
    ready(text => text === 'second');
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
  assert.match(replies[2], /已保存/);
  assert.match(replies[2], /思考 Ultra/);
  assert.match(replies[3], /正在执行/);
  assert.match(replies[4], /done/);
});

test('Cursor CLI resumes only the selected permission and keeps Codex state separate', async t => {
  const { send, replies } = chat(t, { agent: 'cursor', allowFullAccess: true });
  selectConversation({ owner: 'a', threadId: 'codex-id', name: 'codex' });
  mockCli(t, 'CURSOR_BIN', `
    const args = process.argv.slice(2);
    const input = require('node:fs').readFileSync(0, 'utf8');
    const id = args.includes('ask') ? 'ask-id' : 'write-id';
    const emit = obj => console.log(JSON.stringify(obj));
    emit({type:'system',subtype:'init',session_id:id});
    emit({type:'tool_call',subtype:'completed',call_id:'step',tool_call:{readToolCall:{}}});
    emit({type:'result',subtype:'success',result:args.join(' ')+' '+input.trim().split('\\n').at(-1)});
  `);
  await send('/模型 local-test');
  await send('/沙箱');
  await send('first');
  assert.match(replies.at(-1), /已执行 1 步/);
  assert.match(replies.at(-1), /--model local-test --sandbox enabled --mode ask/);
  assert.match(replies.at(-1), /--add-dir /);
  assert.match(replies.at(-1), /first/);
  await send('second');
  assert.match(replies.at(-1), /--resume ask-id/);
  await send('/权限 项目');
  await send('third');
  assert.doesNotMatch(replies.at(-1), /--(?:resume|mode|force)\b/);
  await send('/无沙箱 fourth');
  assert.match(replies.at(-1), /--resume write-id .*--sandbox disabled --force/);
  assert.match(replies.at(-1), /fourth/);
  await send('fifth');
  assert.match(replies.at(-1), /--resume write-id .*--sandbox disabled --force/);
  assert.match(replies.at(-1), /fifth/);
  await send('/new');
  await send('/会话');
  assert.match(replies.at(-1), /会创建 Cursor/);
  await send('fresh');
  assert.match(replies.at(-1), /--sandbox disabled --force/);
  assert.match(replies.at(-1), /fresh/);
  assert.doesNotMatch(replies.at(-1), /--resume/);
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

test('Codex interrupts, switches permissions in the same thread and resumes with a fresh progress message',
  { timeout: 9000 }, async t => {
  const { send, replies } = chat(t, {});
  selectConversation({ threadId: 'existing', owner: 'a', name: 'legacy' });
  mockCli(t, 'CODEX_BIN', `
    const emit = msg => console.log(JSON.stringify(msg));
    const threadId = 'existing', turnId = 'abc';
    const fs = require('node:fs');
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      fs.appendFileSync('calls', JSON.stringify({method, params}) + '\\n');
      emit({id, result:{thread:{id:threadId}, turn:{id:turnId}, turnId}});
      if (method === 'turn/interrupt') {
        emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'interrupted'}}});
      }
      if (method !== 'turn/start') return;
      emit({method:'item/completed',params:{threadId,turnId,item:{id:'file',type:'fileRead'}}});
      if (params.input[0].text === 'hold') return;
      emit({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',text:'done'}}});
      emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
    });
  `);
  const frames = [];
  const openStream = () => {
    const messages = [];
    frames.push(messages);
    return { update: text => messages.push(text), complete() {} };
  };
  const task = send('hold', { openStream });
  await send('extra', { openStream });
  assert.equal(frames.length, 2);
  assert.match(frames[1][0], /已追加.*已执行 1 步.*查看项目文件/s);
  await send('/无沙箱 more', { openStream });
  await task;
  assert.match(replies.at(-1), /done/);
  assert.equal(conversation().fullAccess, true);
  await send('later');
  const second = send('hold');
  await send('extra');
  await send('/中断', {sender: 'other'});
  await send('/中断');
  await second;
  assert.match(replies.at(-1), /已中断/);
  assert.doesNotMatch(replies.join(''), /请求失败/);
  await send('/沙箱');
  await send('restricted');
  await send('/new');
  await send('new');
  const calls = readFileSync('calls','utf8').trim().split('\n').map(line => JSON.parse(line));
  const requests = method => calls.filter(call => call.method === method).map(call => call.params);
  assert.deepEqual(requests('turn/interrupt'), Array(2).fill({threadId:'existing', turnId:'abc'}));
  assert.match(requests('turn/start')[1].input[0].text, /hold.*extra.*more/s);
  assert.deepEqual(requests('thread/resume').map(p => p.sandbox),
    ['read-only','danger-full-access','danger-full-access','danger-full-access','read-only']);
  assert.equal(requests('thread/start')[0].sandbox, 'danger-full-access');
});

test('Codex reports final errors once, keeps retries quiet and recovers next turn', async t => {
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

test('Cursor errors from result and stderr reach the paired user without raw diagnostics', async t => {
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
    if (!/续发|回复失败/.test(text)) throw Error('network error token=private-value');
  } });
  assert.equal(executions, 1);
  assert.match(replies.join('\n'), /续发|回复失败/);
  assert.doesNotMatch(replies.join('\n'), /private-value/);
});


test('Cursor switches access in the same session and stops without resuming again', { timeout: 8000 }, async t => {
  const { send, replies } = chat(t, { agent: 'cursor' });
  mockCli(t, 'CURSOR_BIN', `
    const fs = require('node:fs');
    const text = fs.readFileSync(0, 'utf8');
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'running'}));
    if (text.includes('hold') && !text.includes('continue')) {
      setTimeout(() => process.exit(1), 5000);
    } else {
      console.log(JSON.stringify({type:'result',subtype:'success',result:process.argv.join(' ') + text}));
    }
  `);
  await send('/沙箱');
  await send('start');
  const first = send('hold');
  await send('/无沙箱 continue');
  await first;
  assert.match(replies.at(-1), /--resume running.*--sandbox disabled.*hold.*continue/s);
  const second = send('hold');
  await send('/中断');
  await second;
  assert.match(replies.at(-1), /已中断/);
  assert.equal(conversation('cursor').sessions['只读'].fullAccess, true);
});

test('Cursor interrupts instead of waiting and saves compacted state only after the handoff', { timeout: 8000 }, async t => {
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

test('context window command accepts 500K and writes Codex token limits', async t => {
  const { send, replies } = chat(t, {});
  await send('/上下文');
  assert.match(replies[0], /上下文 默认/);
  assert.match(replies[0], /500k/);
  await send('/上下文 500K');
  assert.match(replies[1], /已保存/);
  assert.match(replies[1], /上下文 500k/);
  const saved = controls().current();
  assert.equal(saved.context, '500k');
  assert.equal(optionsFor(process.cwd(), saved).config.model_context_window, 500000);
  await send('/上下文 1m');
  assert.equal(optionsFor(process.cwd(), controls().current()).config.model_context_window, 1000000);
  await send('/上下文 默认');
  assert.equal(controls().current().context, '默认');
  assert.equal(optionsFor(process.cwd(), controls().current()).config.model_context_window, undefined);
});

test('project switch requires an existing absolute directory and starts a new session', async t => {
  const { send, replies } = chat(t, { answer: async () => 'ok' });
  const next = realpathSync(mkdtempSync(join(tmpdir(), 'im-project-')));
  t.after(() => rmSync(next, { recursive: true, force: true }));
  await send('/项目');
  assert.match(replies[0], /当前项目/);
  await send('/项目 relative');
  assert.match(replies[1], /绝对路径/);
  await send('/项目 ' + join(next, 'missing'));
  assert.match(replies[2], /不可用/);
  selectConversation({ threadId: 'old', name: '旧会话', owner: 'a' });
  await send('/项目 ' + next);
  assert.match(replies[3], /已切换项目/);
  assert.deepEqual(conversation(), {});
});

test('non-QQ long replies are segmented and can resume', async t => {
  const answer = '飞书'.repeat(2000);
  const { send, replies } = chat(t, { channel: '飞书', answer: async () => answer });
  const segments = [];
  await send('test', {
    reply: text => {
      if (segments.length && !/续发/.test(text)) throw Object.assign(Error('denied'), { httpStatus: 403 });
      segments.push(text);
    }
  });
  assert.equal(segments.filter(text => !/续发/.test(text)).length, 1);
  await send('/续发', { reply: text => segments.push(text) });
  const delivered = segments.filter(text => !/续发/.test(text));
  assert.ok(delivered.every(text => Array.from(text).length <= 3600));
  assert.equal(delivered.join('').includes(answer), true);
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
