import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { listModels } from './models.mjs';

const permissions = new Map([['只读', 'read-only'], ['项目', 'workspace-write']]);
const efforts = new Map([['低', 'low'], ['中', 'medium'], ['高', 'high'], ['极高', 'xhigh'], ['Ultra', 'ultra']]);
const defaults = { permission: '只读', model: '默认', effort: '默认', context: '默认' };
const fields = new Map([['权限', 'permission'], ['模型', 'model'], ['思考', 'effort'], ['上下文', 'context']]);
const contextChoices = ['默认', '272k', '500k', '1m'];

export function parseContext(value) {
  if (value == null) return;
  const text = String(value).trim();
  if (!text) return;
  if (text === '默认') return '默认';
  const match = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(text.replace(/,/g, ''));
  if (!match) return;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return;
  const unit = (match[2] || '').toLowerCase();
  const tokens = unit === 'm' ? Math.round(amount * 1_000_000) : unit === 'k' ? Math.round(amount * 1000) : Math.round(amount);
  if (tokens < 8000 || tokens > 2_000_000) return;
  if (unit === 'm' || tokens % 1_000_000 === 0 && tokens >= 1_000_000) return (tokens / 1_000_000) + 'm';
  if (unit === 'k' || tokens % 1000 === 0) return (tokens / 1000) + 'k';
  return String(tokens);
}

export function contextTokens(value) {
  const parsed = parseContext(value);
  if (!parsed || parsed === '默认') return;
  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(parsed);
  const amount = Number(match[1]);
  return match[2] === 'm' ? Math.round(amount * 1_000_000) : match[2] === 'k' ? Math.round(amount * 1000) : amount;
}

function valid({ permission, model, effort, context = '默认' }) {
  return permissions.has(permission) && (effort === '默认' || efforts.has(effort)) &&
    Boolean(parseContext(context)) &&
    typeof model === 'string' && (model === '默认' || /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(model));
}

export function optionsFor(project, settings, fullAccess = false) {
  if (!valid(settings)) throw Error('invalid settings');
  const config = {};
  if (!fullAccess && settings.permission === '项目') {
    config.sandbox_workspace_write = { network_access: true, writable_roots: [project + '/.git'] };
  }
  if (settings.effort !== '默认') config.model_reasoning_effort = efforts.get(settings.effort);
  const tokens = contextTokens(settings.context);
  if (tokens) config.model_context_window = tokens;
  const options = { sandbox: fullAccess ? 'danger-full-access' : permissions.get(settings.permission), config };
  if (settings.model !== '默认') options.model = settings.model;
  return options;
}

export function controls({ allowFullAccess = true, media = false, agent = 'codex', path = agent === 'cursor' ? 'cursor-preferences.json' : 'preferences.json' } = {}) {
  let settings = { ...defaults };
  try {
    const saved = { ...defaults, ...JSON.parse(readFileSync(path, 'utf8')) };
    if (!valid(saved)) throw Error('invalid settings');
    settings = saved;
  } catch (err) {
    if (err.code !== 'ENOENT') settings = { ...defaults, permission: '只读' };
  }
  const codex = agent === 'codex';
  const status = () => (codex ? 'Codex' : 'Cursor') + '｜沙箱设置 ' + settings.permission + '｜模型 ' + settings.model +
    '｜思考 ' + settings.effort + '｜上下文 ' + settings.context;
  const help = [
    '/状态 查询进度', '/会话 查看会话名称和编号', '/压缩 或 /compact 压缩上下文',
    '/new 开始新会话', '/项目 查看或切换项目目录', '/权限 只读|项目', '/模型 查看列表，或 /模型 模型ID|默认',
    '/思考 低|中|高|极高|Ultra|默认', '/上下文 查看当前窗口，或 /上下文 500k|1m|默认',
    '/中断 停止当前任务，保留会话',
    allowFullAccess && '/无沙箱 或 /沙箱 切换当前会话权限，可附任务内容',
    media && '/图片、/文件、/语音 + 路径\n/朗读 文字 或 /语音回复 问题', '/设置 重置'
  ].filter(Boolean).join('\n');
  return {
    current: () => ({ ...settings }),
    async handle(input, reply) {
      const [command, value, ...extra] = input.slice(1).split(/\s+/);
      const field = fields.get(command);
      if (!input.startsWith('/') || !(field || command === '设置')) return false;
      if (command === '模型' && !value) {
        try {
          await reply(status() + '\n可用模型：\n' + listModels(agent));
        } catch {
          await reply('暂时无法读取模型列表。' + status());
        }
        return true;
      }
      if (command === '上下文' && !value) {
        await reply(status() + '\n可用窗口：' + contextChoices.join('、') + '。也可发送具体 token 数，例如 500000。实际可用上限取决于当前模型。');
        return true;
      }
      const choice = field === 'effort' && value?.toLowerCase() === 'ultra' ? 'Ultra'
        : field === 'context' ? parseContext(value) : value;
      const next = field ? { ...settings, [field]: choice } : { ...defaults };
      if (input === '/设置 重置' || (field && value && !extra.length && choice && valid(next))) {
        const changedMode = !codex && settings.permission !== next.permission;
        try {
          writeFileSync(path + '.tmp', JSON.stringify(next), { mode: 0o600 });
          renameSync(path + '.tmp', path);
          settings = next;
        } catch {
          await reply('保存失败。' + status());
          return true;
        }
        const note = changedMode ? '\nCursor 按权限分别续聊。发送 /会话 查看当前模式的会话。' : '';
        await reply('已保存，下次请求生效。' + status() + note);
      } else {
        await reply(status() + '\n' + help);
      }
      return true;
    }
  };
}
