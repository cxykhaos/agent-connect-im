// Adapt the existing macOS pairing record and QQ SDK messages to the IM handler.
export function receiver(handler, { binding, project, answer, persist, config, media, send, openStream, report, reportAttachment }) {
  const paired = { owner: binding.userOpenid, code: binding.pairCode };
  const receive = handler({
    channel: 'QQ', project, answer, config, media, report, reportAttachment,
    standalone: true, binding: paired, allowFullAccess: (process.env.IM_ALLOW_FULL_ACCESS ?? '1') === '1',
    saveOwner(sender) {
      const updated = { ...binding, userOpenid: sender };
      delete updated.pairCode;
      persist(updated);
      binding.userOpenid = sender;
      delete binding.pairCode;
    }
  });
  const seen = new Set();
  return async (_, msg) => {
    const sender = msg.author?.id || msg.senderId;
    if (msg.kind !== 'c2c' || !sender || msg.author?.isBot) return;
    if (paired.owner && paired.owner !== sender) return;
    const target = msg.replyTarget;
    const reply = text => send(target, text);
    const content = msg.content?.trim() || '';
    if (!paired.owner && content.toLowerCase() !== paired.code) {
      return reply('尚未配对。请在 Mac 桌面打开 QQ-Codex.command，把显示的配对码单独发给我。');
    }
    if (msg.messageId) {
      if (seen.has(msg.messageId)) return;
      seen.add(msg.messageId);
      if (seen.size > 1000) seen.delete(seen.values().next().value);
    }
    return receive({
      ...msg, sender, direct: true, content: paired.owner ? content : content.toLowerCase(), reply,
      openStream: target?.msgId && target.scope === 'c2c' && openStream ? () => openStream(target) : undefined,
      proactive: text => send({ scope: 'c2c', targetId: target.targetId }, text)
    });
  };
}
