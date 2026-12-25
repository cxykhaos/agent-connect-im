import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

const permissions = new Map([['只读', 'read-only'], ['项目', 'workspace-write']]);
const efforts = new Map([['低', 'low'], ['中', 'medium'], ['高', 'high'], ['极高', 'xhigh'], ['Ultra', 'ultra']]);
const defaults = { permission: '项目', model: '默认', effort: '默认' };
const fields = new Map([['权限', 'permission'], ['模型', 'model'], ['思考', 'effort']]);

function valid({ permission, model, effort }) {
  return permissions.has(permission) && (effort === '默认' || efforts.has(effort)) &&
    typeof model === 'string' && (model === '默认' || /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(model));
}

export function argumentsFor(project, settings) {
  if (!valid(settings)) throw Error('invalid settings');
  const args = ['exec', '--ephemeral', '--sandbox', permissions.get(settings.permission)];
  if (settings.permission === '项目') {
    args.push('-c', 'sandbox_workspace_write.network_access=true',
      '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify([project + '/.git']));
  }
  if (settings.model !== '默认') args.push('--model', settings.model);
  if (settings.effort !== '默认') args.push('-c', 'model_reasoning_effort="' + efforts.get(settings.effort) + '"');
  return [...args, '-'];
}

async function buildPhone(project) {
  const script = project + '/tools/Build-iPhone.command';
  const source = readFileSync(script);
  if (createHash('sha256').update(source).digest('hex') !== 'a2059db2ce75e20467882e8266fec2205469a5ad71b2c0dd044b7c8d8843b09f') {
    return '打包脚本版本已变化，请核对后更新桥接服务。';
  }
  const { stdout } = await promisify(execFile)('/bin/zsh', ['-f', script], {
    cwd: project, timeout: 900000, maxBuffer: 16000000,
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: process.env.TMPDIR }
  });
  const result = stdout.trim().split('\n').at(-1);
  if (!result.startsWith('安装包已生成：' + project + '/dist/')) throw Error('missing build result');
  return result;
}

export function controls(project, path = 'preferences.json', build = buildPhone) {
  let settings = defaults;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (!valid(saved)) throw Error('invalid settings');
    settings = saved;
  } catch (err) {
    if (err.code !== 'ENOENT') settings = { ...defaults, permission: '只读' };
  }
  const status = () => '权限 ' + settings.permission + '｜模型 ' + settings.model + '｜思考 ' + settings.effort;
  const help = `/权限 只读|项目
/模型 模型ID|默认
/思考 低|中|高|极高|Ultra|默认
/打包 由 Mac 服务执行 iPhone 开发签名构建（限项目模式）
/设置 重置`;
  return {
    current: () => ({ ...settings }),
    async handle(input, reply) {
      const [command, value, ...extra] = input.slice(1).split(/\s+/);
      const field = fields.get(command);
      if (!input.startsWith('/') || !(field || command === '设置' || command === '打包')) return false;
      if (input === '/打包' && settings.permission === '项目') {
        await reply('开始在 Mac 上打包 iPhone 开发版。');
        const result = await build(project).catch(() => '打包失败，请检查 Mac 上的 Xcode 构建和开发签名配置。');
        await reply(result);
        return true;
      }
      const choice = field === 'effort' && value?.toLowerCase() === 'ultra' ? 'Ultra' : value;
      const next = field ? { ...settings, [field]: choice } : defaults;
      if (input === '/设置 重置' || (field && value && !extra.length && valid(next))) {
        try {
          writeFileSync(path + '.tmp', JSON.stringify(next), { mode: 0o600 });
          renameSync(path + '.tmp', path);
          settings = next;
        } catch {
          await reply('保存失败。' + status());
          return true;
        }
        await reply('已保存，下次请求生效。' + status());
      } else {
        await reply(status() + '\n' + help);
      }
      return true;
    }
  };
}
