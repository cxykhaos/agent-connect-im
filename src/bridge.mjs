import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { failure } from './errors.mjs';
import { compactContext, conversation, selectConversation, setAccess, runTurn } from './session.mjs';
import { cursorConversation, runCursor } from './cursor.mjs';
import { desktopEnabled } from './desktop.mjs';
import { optionsFor, controls } from './controls.mjs';
import { attachmentFailure, incoming, receiveFiles } from './inbox.mjs';
import { progress } from './progress.mjs';
import { bridgeInstructions, stripBridgeInstructions } from './im-instructions.mjs';
import { textDelivery } from './qq-delivery.mjs';
import { promiseWithResolvers } from './promise-utils.mjs';

function continuation(inputs) {
  const instruction = '执行权限已切换。请先核对上轮已完成的操作和仍在运行的命令，避免重复执行，继续完成以下请求。';
  if (inputs.every(input => typeof input === 'string')) return [instruction, ...inputs].join('\n');
  return [instruction, ...inputs].flatMap(input => typeof input === 'string'
    ? [{ type: 'text', text: input + '\n', text_elements: [] }] : input);
}

export function handler({ agent = 'codex', project, channel, binding, saveOwner, media, allowFullAccess = true,
  report, answer, config = controls({ agent, allowFullAccess, media: Boolean(media) }), standalone = false, reportAttachment = report }) {
  const cursor = agent === 'cursor';
  const label = cursor ? 'Cursor' : 'Codex';
  const instructions = bridgeInstructions(Boolean(media));
  const workspace = project && typeof project === 'object' && 'path' in project ? project : { path: project };
  const delivery = textDelivery(report, channel === 'QQ'
    ? { label: 'QQ 回复' }
    : { segmentSize: 3600, limit: Number.MAX_SAFE_INTEGER, label: (channel || '回复') });
  answer ??= function ask(input, settings, owner, observe, fullAccess, onReady, signal, notify) {
    const current = workspace.path;
    if (cursor) {
      return runCursor({ project: current, settings, input, owner, instructions, observe, fullAccess, channel, onReady, signal, notify });
    }
    return runTurn(current, optionsFor(current, settings, fullAccess), input, owner, instructions, observe, onReady, channel, signal);
  };
  let live;
  let downloading;
  let compacting;
  let building = false;
  let downloadVersion = 0;

  function selected() {
    return cursor ? cursorConversation(config.current().permission) : conversation();
  }

  function access() {
    if (!allowFullAccess) return false;
    if (live) return live.fullAccess;
    const saved = selected();
    if (saved.owner !== binding.owner) return true;
    return saved.fullAccess === undefined ? !saved.threadId : saved.fullAccess === true;
  }

  function mode(full = access()) {
    return full ? '无沙箱' : '沙箱（' + config.current().permission + '）';
  }

  function remember(full, permission = config.current().permission) {
    setAccess(agent, permission, binding.owner, full);
  }

  function cursorSessionHint() {
    const saved = selected();
    if (!cursor || saved.owner !== binding.owner || !saved.threadId) return '';
    return '\nCursor 会话仍保留，可发 /会话 查看。';
  }

  let idleCommands = Promise.resolve();
  function isSlashOnly(input) {
    return input.startsWith('/') && !/\s/.test(input.slice(1));
  }
  async function deliverMessage(msg) {
    const outcome = { delivered: false };
    try {
      await handle(msg, outcome);
    } catch (error) {
      if (binding.owner !== msg.sender) throw error;
      if (outcome.delivered) return;
      try {
        live?.progress?.stop();
        await live?.progress?.finish?.();
      } catch {}
      await msg.reply(failure(label, error, '消息处理或回复'));
    }
  }

  return function receive(msg) {
    if (!msg.sender || !msg.direct) return;
    const input = msg.content?.trim() || '';
    if (isSlashOnly(input) && !live && !compacting && !downloading) {
      const run = idleCommands.then(() => deliverMessage(msg));
      idleCommands = run.catch(() => {});
      return run;
    }
    return deliverMessage(msg);
  };

  async function handle(msg, outcome = { delivered: false }) {
    const { sender, reply } = msg;
    const input = msg.content?.trim() || '';
    if (!binding.owner) {
      if (!binding.code || input !== binding.code) return;
      saveOwner(sender);
      binding.owner = sender;
      delete binding.code;
      return reply('配对成功，可以开始聊天了。');
    }
    if (sender !== binding.owner) return;
    const files = media || standalone ? incoming(msg) : [];
    if (!files.length && /^\/(中断|停止|stop|interrupt)$/i.test(input)) {
      const running = live ?? compacting;
      if (!running && !downloading) return reply('当前没有正在执行的 Agent 任务。');
      downloadVersion++;
      downloading = undefined;
      if (running) {
        running.stopping = true;
        running.progress?.stop();
        running.controller.abort();
        await running.done.promise;
      }
      return reply('已中断当前任务，会话已保留。' + (running?.progress ? '\n' + running.progress.summary() : ''));
    }
    if (!files.length && input === '/续发') return delivery.resume(reply, msg.proactive);
    if (!files.length && input === '/状态') {
      if (compacting) return reply('正在压缩当前会话的上下文。');
      if (live) return live.progress.follow(msg.openStream, reply, msg.proactive);
      if (delivery.pending) return delivery.resume(reply, msg.proactive);
      return reply(building ? '正在打包。' : label + ' 已连接，当前没有正在执行的任务。\n当前权限 ' + mode());
    }
    if (!files.length && input === '/会话') {
      const current = selected();
      const detail = current.owner === sender && current.threadId ? current.name + '\n' + current.threadId : '发送下一条消息后会创建 ' + label + ' 会话。';
      let desktop = '';
      if (cursor && current.owner === sender && current.threadId && current.desktop) {
        desktop = '\n可在桌面端打开同一项目后，按这个名称查看会话。';
      } else if (cursor && current.owner === sender && current.threadId && desktopEnabled()) {
        desktop = '\n这是 CLI 会话。下一条消息会改走桌面端并新建会话。';
      }
      return reply(detail + desktop + '\n当前项目 ' + workspace.path + '\n当前权限 ' + mode());
    }
    if (!files.length && /^\/项目(?:\s|$)/.test(input)) {
      const next = input.slice('/项目'.length).trim();
      if (!next) return reply('当前项目 ' + workspace.path);
      if (live || downloading || compacting) return reply('当前任务仍在执行，请完成后再切换项目。');
      try {
        if (!isAbsolute(next)) return reply('请发送项目的绝对路径。');
        const resolved = realpathSync(next);
        if (!statSync(resolved).isDirectory()) throw Error();
        workspace.path = resolved;
        if (cursor) selectConversation({ sessions: {} }, 'cursor');
        else selectConversation({});
        delivery.clear();
        return reply('已切换项目 ' + resolved + '。下一条消息会在新项目创建会话。');
      } catch {
        return reply('项目路径不可用。请发送已存在的绝对路径。');
      }
    }
    if (!input && !files.length) return reply(media ? '请发文字、图片、语音或文件。' : '此通道支持文字消息。');
    if (!files.length && /^(?:\/压缩|\/compact|\/?压缩上下文)$/i.test(input)) {
      if (compacting) return reply('正在压缩当前会话的上下文。');
      if (live || downloading) return reply('当前任务正在执行，请结束后发送 /压缩。');
      const current = selected();
      if (!current.threadId || current.owner !== sender) return reply('当前还没有会话可压缩。');
      const job = { controller: new AbortController(), done: promiseWithResolvers() };
      compacting = job;
      let result;
      try {
        const notice = Promise.resolve(reply('正在压缩当前会话的上下文。')).catch(() => {});
        result = await answer(compactContext, config.current(), sender, undefined, access(), undefined, job.controller.signal);
        if (!job.stopping) await notice;
      } catch (error) {
        result = failure(label, error, '上下文压缩');
      } finally {
        compacting = undefined;
        job.done.resolve();
      }
      if (!job.stopping) return reply(result);
      return;
    }
    const change = /^\/(?:权限\s+)?(无沙箱|沙箱)(?:\s+|$)/.exec(input);
    const requested = change ? change[1] === '无沙箱' : undefined;
    if (requested && !allowFullAccess) return reply('本机未启用无沙箱模式。');
    if (standalone && !files.length && input === '/打包') {
      if (building) return reply('正在打包。');
      building = true;
      try { return await config.handle(input, reply); } finally { building = false; }
    }
    if (!media && /^\/(图片|文件)(\s|$)/.test(input)) return reply('此通道支持文字消息。');
    if (!files.length && !change && /^\/(权限|设置|思考|模型|上下文)(\s|$)/.test(input)) {
      const reset = /^\/权限\s+(只读|项目)$/.test(input) || input === '/设置 重置';
      if (reset && (live || compacting)) return reply('请先发送 /中断，或用 /沙箱 切换并继续当前任务。');
      return config.handle(input, text => {
        if (reset && text.startsWith('已保存')) remember(false);
        return reply('当前权限 ' + mode() + '\n' + text);
      });
    }
    if (standalone && !files.length && media && /^\/(图片|文件) +.+/.test(input)) return media(input, msg.replyTarget, reply);
    if (!standalone && !files.length && media && /^\/(图片|文件|语音|朗读)(\s|$)/.test(input)) {
      if (!/^\/(图片|文件|语音|朗读) +[\s\S]+$/.test(input)) return reply('用法：/图片 路径、/文件 路径、/语音 路径 或 /朗读 文字');
      return media(input, msg.replyTarget, reply);
    }
    if (!files.length && input === '/new') {
      if (live || downloading || compacting) return reply('当前任务仍在执行，请完成后再开新会话。');
      if (cursor) {
        const { sessions = {} } = conversation('cursor');
        delete sessions[config.current().permission];
        selectConversation({ sessions }, 'cursor');
      } else {
        selectConversation({});
      }
      delivery.clear();
      return reply('已开始新对话。当前权限 ' + mode());
    }
    let prompt = change ? input.slice(change[0].length).trim() : input;
    const spoken = !standalone && media && /^\/语音回复(?:\s|$)/.test(prompt);
    if (spoken) {
      prompt = prompt.slice('/语音回复'.length).trim();
      if (!prompt && !files.length) return reply('用法：/语音回复 问题');
      prompt = '请用简短的中文口语回答，控制在 120 字以内。\n' + prompt;
    }
    const previous = downloading;
    const version = downloadVersion;
    if (compacting) await compacting.done.promise;
    if (version !== downloadVersion) return;
    if (live?.stopping) return reply('正在中断，请稍候。');
    if (live && change && live.fullAccess !== requested) {
      const running = live;
      if (running.switching) return reply('正在切换权限，请稍候。');
      running.switching = true;
      running.fullAccess = requested;
      if (prompt) {
        running.inputs.push(prompt);
        running.extra = prompt;
      }
      if (spoken) running.spoken = true;
      running.ready.resolve(null);
      running.ready = promiseWithResolvers();
      running.controller.abort();
      return running.progress.follow(msg.openStream, reply, msg.proactive, '正在切换至' + mode(requested) + '并继续任务');
    }
    if (change && !live) remember(requested);
    if (change && !prompt) return reply('当前会话权限 ' + mode());
    if (live) {
      const running = live;
      if (running.booting) {
        running.inputs.push(prompt);
        if (spoken) running.spoken = true;
        return running.progress.follow(msg.openStream, reply, msg.proactive, '已追加 · ' + mode(running.fullAccess));
      }
      const steer = await running.ready.promise;
      let accepted;
      try {
        accepted = steer && !running.stopping && await steer(prompt);
      } catch (error) {
        return reply(failure(label, error, '补充消息'));
      }
      if (accepted) {
        running.inputs.push(prompt);
        if (spoken) running.spoken = true;
        return running.progress.follow(msg.openStream, reply, msg.proactive, '已追加 · ' + mode(running.fullAccess));
      }
      if (running.sending || running.agentDone) {
        await running.done.promise;
        if (live === running) live = undefined;
      } else if (!running.stopping) {
        return reply('补充消息未确认送达，请稍后再发。' + cursorSessionHint());
      }
    }
    const notifyApproval = async text => {
      if (!text?.trim()) return;
      try {
        if (msg.proactive) await msg.proactive(text);
        else await reply(text);
      } catch {
        try { await reply(text); } catch {}
      }
    };
    const turn = {
      ready: promiseWithResolvers(), done: promiseWithResolvers(), controller: new AbortController(),
      fullAccess: access(), settings: config.current(), inputs: [prompt], spoken
    };
    const current = progress(msg.openStream, reply, report, label, msg.proactive, delivery, { tags: channel === 'QQ' });
    turn.progress = current;
    turn.booting = Boolean(files.length) || Boolean(previous);
    live = turn;
    if (files.length) {
      const transfer = receiveFiles(files, prompt);
      const batch = Promise.allSettled([previous, transfer]);
      downloading = batch;
      try {
        await previous;
        prompt = await transfer;
        turn.inputs[0] = prompt;
        reportAttachment?.('已下载 ' + files.length + ' 个附件');
      } catch (error) {
        if (live === turn) live = undefined;
        turn.ready.resolve(null);
        if (version !== downloadVersion) return;
        const cause = attachmentFailure(error);
        reportAttachment?.(cause);
        if (error.message === 'VOICE_LENGTH') return reply(cause + '，请分段后重发。');
        if (error.message === 'NO_TRANSCRIPT') return reply(cause + '，也可以发送文字。');
        return reply(cause + (error.message === 'TOO_LARGE' ? '，请压缩或拆分后重发。' : '，请重新发送原图或文件。'));
      } finally {
        if (downloading === batch) downloading = undefined;
        if (live === turn) turn.booting = false;
      }
    } else if (previous) {
      try {
        await previous;
      } finally {
        if (live === turn) turn.booting = false;
      }
    } else {
      turn.booting = false;
    }
    if (live !== turn || version !== downloadVersion) return;
    if (turn.inputs.length > 1) prompt = continuation(turn.inputs);
    let output;
    try {
      for (;;) {
        try {
          output = await answer(prompt, turn.settings, sender, current.observe, turn.fullAccess, turn.ready.resolve, turn.controller.signal, cursor ? notifyApproval : undefined);
        } catch (error) {
          if (!turn.controller.signal.aborted) throw error;
        }
        if (turn.stopping || !turn.switching) break;
        remember(turn.fullAccess, turn.settings.permission);
        // A result may win the race with the interrupt. Never replay finished work.
        if (output !== undefined && !turn.extra) break;
        if (output !== undefined) turn.inputs = [turn.extra];
        turn.switching = false;
        turn.controller = new AbortController();
        current.restart();
        prompt = output === undefined ? continuation(turn.inputs) : turn.extra;
        turn.extra = undefined;
        output = undefined;
      }
    } catch (error) {
      output = failure(label, error);
    } finally {
      turn.agentDone = true;
      current.stop();
      turn.sending = true;
      turn.done.resolve();
    }
    if (turn.stopping) {
      await current.finish();
      turn.ready.resolve(null);
      if (live === turn) live = undefined;
      return;
    }
    // Sending an IM reply can outlive the turn. New requests must start a fresh turn.
    let visible = stripBridgeInstructions((output ?? '').trim(), instructions);
    if (!visible) visible = label + ' 未返回文本。';
    try {
      if (standalone && media) {
        const lines = visible.split(/\r?\n/);
        let start = lines.length;
        while (start && /^\/(图片|文件) +\S/.test(lines[start - 1])) start--;
        await current.sendResult(lines.slice(0, start).join('\n').trim(), lines.length - start);
        outcome.delivered = true;
        for (const request of lines.slice(start)) {
          try {
            await media(request, msg.replyTarget, reply);
          } catch {
            try { await reply('附件未全部发送成功，请用 /图片 或 /文件 路径重试。'); } catch {}
          }
        }
        return;
      }
      await current.sendResult(visible);
      outcome.delivered = true;
      if (turn.spoken && visible) {
        const speech = visible.replace(/^(?:Codex|Cursor) (?:单次)?会话：[^\n]*\n/, '');
        try {
          await media('/朗读 ' + speech, msg.replyTarget, reply);
        } catch {
          try { await reply('语音未发送成功，请查看上方文字结果。'); } catch {}
        }
      }
    } catch (error) {
      if (outcome.delivered) return;
      const text = failure(label, error, '回复');
      try {
        await current.sendResult(text);
        outcome.delivered = true;
      } catch {
        try { await reply(failure(label, error, '消息处理或回复')); } catch {}
      }
    } finally {
      turn.sending = false;
      turn.ready.resolve(null);
      if (live === turn) live = undefined;
    }
  }
}
