import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const permissions = new Map([['只读', 'read-only'], ['项目', 'workspace-write']]);
const efforts = new Map([['低', 'low'], ['中', 'medium'], ['高', 'high'], ['极高', 'xhigh'], ['Ultra', 'ultra']]);
const defaults = { permission: '只读', model: '默认', effort: '默认' };
const fields = new Map([['权限', 'permission'], ['模型', 'model'], ['思考', 'effort']]);

function valid({ permission, model, effort }) {
  return permissions.has(permission) && (effort === '默认' || efforts.has(effort)) &&
    typeof model === 'string' && (model === '默认' || /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(model));
}

export function optionsFor(project, settings, fullAccess = false) {
  if (!valid(settings)) throw Error('invalid settings');
  const config = {};
  if (!fullAccess && settings.permission === '项目') {
    config.sandbox_workspace_write = { network_access: true, writable_roots: [project + '/.git'] };
  }
  if (settings.effort !== '默认') config.model_reasoning_effort = efforts.get(settings.effort);
  const options = { sandbox: fullAccess ? 'danger-full-access' : permissions.get(settings.permission), config };
  if (settings.model !== '默认') options.model = settings.model;
  return options;
}

export function controls({ allowFullAccess = true, media = false, agent = 'codex', path = agent === 'cursor' ? 'cursor-preferences.json' : 'preferences.json' } = {}) {
  let settings = defaults;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!valid(saved)) throw Error('invalid settings');
    settings = saved;
  } catch (err) {
    if (err.code !== 'ENOENT') settings = { ...defaults, permission: '只读' };
  }
  const codex = agent === 'codex';
  const status = () => (codex ? 'Codex' : 'Cursor') + '｜沙箱设置 ' + settings.permission + '｜模型 ' + settings.model +
    (codex ? '｜思考 ' + settings.effort : '');
  const help = [
    '/状态 查询进度', '/会话 查看会话名称和编号', '/压缩 或 /compact 压缩上下文',
    '/new 开始新会话', '/权限 只读|项目', '/模型 模型ID|默认', codex && '/思考 低|中|高|极高|Ultra|默认',
    '/中断 停止当前任务，保留会话',
    allowFullAccess && '/无沙箱 或 /沙箱 切换当前会话权限，可附任务内容',
    media && '/图片、/文件、/语音 + 路径\n/朗读 文字 或 /语音回复 问题', '/设置 重置'
  ].filter(Boolean).join('\n');
  return {
    current: () => ({ ...settings }),
    async handle(input, reply) {
      const [command, value, ...extra] = input.slice(1).split(/\s+/);
      if (!codex && command === '思考') return reply('Cursor 请通过 /模型 选择模型，/思考 仅适用于 Codex。');
      const field = fields.get(command);
      if (!input.startsWith('/') || !(field || command === '设置')) return false;
      const choice = field === 'effort' && value?.toLowerCase() === 'ultra' ? 'Ultra' : value;
      const next = field ? { ...settings, [field]: choice } : defaults;
      if (input === '/设置 重置' || (field && value && !extra.length && valid(next))) {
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
