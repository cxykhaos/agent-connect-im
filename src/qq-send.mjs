import { MsgType } from '@tencent-connect/qqbot-nodejs';
import { formatQQOutbound, qqMarkdownEnabled } from './qq-text.mjs';

function markdownRejected(error) {
  const code = Number(error?.bizCode ?? error?.err_code ?? error?.code);
  const note = String(error?.bizMessage ?? error?.message ?? '');
  return code === 40034090 || /markdown|渲染|模版|模板/i.test(note);
}

/** C2C / group markdown is open per QQ docs; fall back to plain text if the robot still rejects it. */
function targetKey(target) {
  return JSON.stringify([target?.scope, target?.targetId, target?.msgId, target?.eventId]);
}

export function qqMessenger(bot) {
  let markdown = qqMarkdownEnabled();
  let warned;
  let lastSent = { key: '', text: '', at: 0 };

  async function deliver(target, text) {
    const outbound = formatQQOutbound(text);
    const key = targetKey(target);
    const now = Date.now();
    if (outbound === lastSent.text && key === lastSent.key && now - lastSent.at < 3000) return;
    const markSent = result => {
      lastSent = { key, text: outbound, at: Date.now() };
      return result;
    };
    if (markdown) {
      try {
        return await markSent(await bot.sendText(target, outbound));
      } catch (error) {
        if (!markdownRejected(error)) throw error;
        markdown = false;
        if (!warned) {
          warned = true;
          console.error('QQ Markdown 发送被拒绝，已自动改用纯文本。单聊一般无需申请；若持续失败可设 QQ_MARKDOWN=0。', error.bizMessage || error.message);
        }
      }
    }
    return markSent(await bot.send({ target, content: outbound, msgType: MsgType.TEXT }));
  }

  return deliver;
}