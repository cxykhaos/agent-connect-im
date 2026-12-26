import { spawn, spawnSync } from 'node:child_process';

export function cliInvocation(bin, args, platform = process.platform) {
  if (platform === 'win32') {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', bin, ...args] };
  }
  return { command: bin, args };
}

export function spawnCli(bin, args, options) {
  const launch = cliInvocation(bin, args);
  return spawn(launch.command, launch.args, { windowsHide: true, ...options });
}

export function cliVersion(bin) {
  const launch = cliInvocation(bin, ['--version']);
  return spawnSync(launch.command, launch.args, {
    stdio: 'ignore', timeout: 10000, windowsHide: true
  });
}
