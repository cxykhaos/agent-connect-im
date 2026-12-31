import { spawn, spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function quoteWin(value) {
  const text = String(value);
  if (text.length && !/[ \t\n\v"]/.test(text)) return text;
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/g, '$1$1') + '"';
}

function nodeScript(bin) {
  return /\.(?:cjs|mjs|js)$/i.test(bin);
}

function powershellScript(bin) {
  return /\.ps1$/i.test(bin);
}

function preferCursorCmd(bin) {
  if (process.platform !== 'win32' || !/\.ps1$/i.test(bin)) return bin;
  const cmd = bin.replace(/\.ps1$/i, '.cmd');
  return existsSync(cmd) ? cmd : bin;
}

export function proxyFromServer(server) {
  const text = String(server || '').trim();
  if (!text) return '';
  if (!text.includes('=')) return text.includes('://') ? text : 'http://' + text;
  const parts = {};
  for (const item of text.split(';')) {
    const index = item.indexOf('=');
    if (index < 0) continue;
    parts[item.slice(0, index).trim().toLowerCase()] = item.slice(index + 1).trim();
  }
  const chosen = parts.https || parts.http || '';
  if (!chosen) return '';
  return chosen.includes('://') ? chosen : 'http://' + chosen;
}

function readWindowsProxy() {
  try {
    const enabled = execFileSync('reg', [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'
    ], { encoding: 'utf8', windowsHide: true });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(enabled)) return '';
    const server = execFileSync('reg', [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'
    ], { encoding: 'utf8', windowsHide: true });
    const match = server.match(/ProxyServer\s+REG_SZ\s+(.+)\s*$/im);
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

/** Codex CLI does not read the Windows system proxy. Hidden IM launches often have no proxy env. */
export function applySystemProxy(env = process.env, platform = process.platform, read = readWindowsProxy) {
  if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy) return env;
  if (platform !== 'win32') return env;
  const proxy = proxyFromServer(read());
  if (!proxy) return env;
  env.HTTP_PROXY = proxy;
  env.HTTPS_PROXY = proxy;
  env.ALL_PROXY = proxy;
  if (!env.NO_PROXY && !env.no_proxy) env.NO_PROXY = '127.0.0.1,localhost';
  return env;
}

/** Resolve Codex/Cursor CLI path; plan-task and watchdog launches often lack user PATH. */
export function resolveCliBin(agent, env = process.env) {
  const variable = agent === 'cursor' ? 'CURSOR_BIN' : 'CODEX_BIN';
  let bin = env[variable];
  if (!bin && agent === 'cursor' && process.platform === 'win32') {
    const root = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'cursor-agent');
    for (const name of ['cursor-agent.cmd', 'cursor-agent.exe', 'cursor-agent.ps1']) {
      const candidate = join(root, name);
      if (existsSync(candidate)) {
        bin = candidate;
        break;
      }
    }
  }
  if (!bin) bin = agent === 'cursor' ? 'cursor-agent' : 'codex';
  if (agent === 'cursor') bin = preferCursorCmd(bin);
  return { variable, bin };
}

export function cliInvocation(bin, args, platform = process.platform) {
  if (platform === 'win32' && powershellScript(bin)) {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bin, ...args]
    };
  }
  const script = nodeScript(bin);
  const command = script ? process.execPath : bin;
  const argv = script ? [bin, ...args] : [...args];
  if (platform === 'win32') {
    const line = [command, ...argv].map(quoteWin).join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', '"' + line.replace(/"/g, '""') + '"'],
      windowsVerbatimArguments: true
    };
  }
  return { command, args: argv };
}

function launchOptions(bin, args, extra = {}) {
  const launch = cliInvocation(bin, args);
  return { launch, options: { windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments, ...extra } };
}

export function spawnCli(bin, args, options) {
  const { launch, options: spawnOptions } = launchOptions(bin, args, options);
  return spawn(launch.command, launch.args, spawnOptions);
}

export function cliVersion(bin) {
  const { launch, options } = launchOptions(bin, ['--version'], { stdio: 'ignore', timeout: 10000 });
  return spawnSync(launch.command, launch.args, options);
}

export function cliOutput(bin, args) {
  const { launch, options } = launchOptions(bin, args, {
    encoding: 'utf8', timeout: 30000, maxBuffer: 2_000_000
  });
  return spawnSync(launch.command, launch.args, options);
}
