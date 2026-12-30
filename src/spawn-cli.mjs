import { spawn, spawnSync } from 'node:child_process';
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
