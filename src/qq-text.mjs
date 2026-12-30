export function qqMarkdownEnabled() {
  if (process.env.QQ_MARKDOWN === '0' || process.env.QQBOT_MARKDOWN === '0') return false;
  if (process.env.QQ_MARKDOWN === '1' || process.env.QQBOT_MARKDOWN === '1') return true;
  return true;
}

/** Plain-text mode: show readable content without markdown markers. */
export function stripMarkdown(text) {
  if (!text) return text;
  const blocks = [];
  let out = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_, body) => {
    const i = blocks.length;
    blocks.push(body.replace(/^\n|\n$/g, ''));
    return `\x00B${i}\x00`;
  });
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
  out = out.replace(/__([^_]+)__/g, '$1');
  out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1$2');
  out = out.replace(/^#{1,6}\s+/gm, '');
  out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  return out.replace(/\x00B(\d+)\x00/g, (_, index) => blocks[Number(index)] ?? '');
}

/** QQ markdown does not treat *** like GitHub; normalize to bold. */
export function normalizeQQMarkdown(text) {
  if (!text) return text;
  return text.replace(/\*\*\*([^*][\s\S]*?)\*\*\*/g, '**$1**');
}

export function formatQQOutbound(text) {
  return qqMarkdownEnabled() ? text : stripMarkdown(text);
}

export const qqTags = {
  progress: '【进度】',
  thinking: '【思考】',
  result: '【结果】'
};

export function qqLabel(tag, text) {
  const body = text?.trim();
  return body ? tag + '\n' + body : tag;
}