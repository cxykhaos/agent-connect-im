import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { handler } from './bridge.mjs';
import { connect, login } from './channels.mjs';
import { applySystemProxy, cliVersion, resolveCliBin } from './spawn-cli.mjs';

const usage = '用法：npm start -- <qq|weixin|feishu|wecom> <项目目录> [--agent codex|cursor] [--login]\n' +
  'QQ 和微信支持扫码，--login 可重新扫码。飞书和企业微信的环境变量见 README。';
const channels = new Map([['qq', 'QQ'], ['weixin', '微信'], ['feishu', '飞书'], ['wecom', '企业微信']]);
const variables = {
  qq: { appId: 'QQ_APP_ID', appSecret: 'QQ_APP_SECRET' },
  weixin: { botToken: 'WEIXIN_BOT_TOKEN', baseUrl: 'WEIXIN_BASE_URL' },
  feishu: { appId: 'FEISHU_APP_ID', appSecret: 'FEISHU_APP_SECRET' },
  wecom: { botId: 'WECOM_BOT_ID', secret: 'WECOM_SECRET' }
};

function read(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

function processAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireBridgeLock(stateDir) {
  const lockPath = join(stateDir, 'bridge.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, String(process.pid));
      const release = () => {
        try { closeSync(fd); } catch {}
        try { unlinkSync(lockPath); } catch {}
      };
      process.on('exit', release);
      process.on('SIGINT', () => process.exit(0));
      process.on('SIGTERM', () => process.exit(0));
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const pid = Number(readFileSync(lockPath, 'utf8'));
        if (processAlive(pid)) return fail('已有桥接在运行（PID ' + pid + '）。请只保留一个接收进程。');
      } catch {}
      try { unlinkSync(lockPath); } catch { return fail('无法获取桥接锁，请结束多余的 cli.mjs 后重试。'); }
    }
  }
  return fail('无法获取桥接锁。');
}

function save(path, value) {
  const tmp = path + '.' + randomBytes(8).toString('hex') + '.tmp';
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

function fromEnvironment(channel) {
  const values = {};
  for (const [key, variable] of Object.entries(variables[channel])) values[key] = process.env[variable];
  for (const fields of Object.values(variables)) {
    for (const variable of Object.values(fields)) delete process.env[variable];
  }
  return Object.values(values).some(Boolean) ? values : undefined;
}

function valid(channel, credentials) {
  return Object.keys(variables[channel]).every(key => credentials?.[key]) &&
    (channel !== 'weixin' || credentials.baseUrl.startsWith('https://'));
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) return console.log(usage);
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      agent: { type: 'string', default: process.env.IM_AGENT ?? 'codex' }, login: { type: 'boolean' }
    } });
  } catch {
    return fail(usage);
  }
  const [channel, path] = parsed.positionals;
  const { agent, login: flag } = parsed.values;
  const scan = channel === 'qq' || channel === 'weixin';
  if (!channels.has(channel) || !path || parsed.positionals.length !== 2 || (flag && !scan) || !['codex', 'cursor'].includes(agent)) {
    return fail(usage);
  }
  const project = realpathSync(path);
  if (!statSync(project).isDirectory()) return fail('请指定项目目录。');
  applySystemProxy();
  const env = fromEnvironment(channel);
  const { variable, bin } = resolveCliBin(agent);
  process.env[variable] = bin;
  if (cliVersion(bin).status !== 0) {
    return fail('无法启动 ' + agent + '。请检查 PATH 或设置 ' + variable + ' 为可执行文件的绝对路径。');
  }
  const root = resolve(process.env.IM_STATE_DIR || join(homedir(), '.agent-connect-im'));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const location = relative(project, realpathSync(root));
  if (!isAbsolute(location) && location.split(sep)[0] !== '..') return fail('请将 IM_STATE_DIR 设在项目目录外。');
  const dir = join(root, channel);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, 'credentials.json');
  let credentials = flag ? undefined : env ?? (scan && read(file));
  if (!credentials && scan) {
    credentials = await login(channel);
    if (valid(channel, credentials)) save(file, credentials);
  }
  if (!valid(channel, credentials)) return fail('请检查 ' + Object.values(variables[channel]).join(' 和 ') + '。');
  const account = credentials.appId || credentials.botId || credentials.accountId || credentials.botToken;
  const key = createHash('sha256').update(JSON.stringify([account, project])).digest('hex').slice(0, 24);
  const state = join(dir, key);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  acquireBridgeLock(state);
  process.chdir(state);
  const binding = read('binding.json', {});
  if (!binding.owner) {
    binding.code = randomBytes(8).toString('hex');
    console.log('请私聊机器人发送配对码：', binding.code);
  }
  console.log(channels.get(channel), agent, '项目', project, '状态目录', state);
  const workspace = { path: project };
  const createReceiver = media => handler({
    agent, project: workspace, channel: channels.get(channel), binding, media,
    saveOwner: owner => save('binding.json', { owner }),
    allowFullAccess: (process.env.IM_ALLOW_FULL_ACCESS ?? '1') === '1', report: console.log
  });
  await connect(channel, credentials, workspace, createReceiver, {
    read: () => read('cursor.json', ''), save: value => save('cursor.json', value)
  });
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

main(process.argv.slice(2)).catch(() => {
  fail('启动或连接失败。请检查目录、网络和凭据。QQ 和微信可用 --login 重新扫码。');
});
