import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// launchctl submit creates a KeepAlive job. A delayed restart must run only once.
const restartWhenIdle = `
trap '/bin/launchctl bootout "$1"' EXIT
bridge_pid() {
  /bin/launchctl list | /usr/bin/awk -v label="$1" '$3 == label { print $1 }'
}
pid=$(bridge_pid "$2")
/bin/sleep "$3"
# A long Codex turn can outlast the delay. Allow time for the final QQ reply, too.
while [[ "$pid" == <-> ]] && /usr/bin/pgrep -P "$pid" >/dev/null; do
  /bin/sleep 5
  if ! /usr/bin/pgrep -P "$pid" >/dev/null; then /bin/sleep 5; fi
done
if [[ -n "$pid" && "$(bridge_pid "$2")" == "$pid" ]]; then
  /bin/launchctl kickstart -k "$4"
fi
`;

export function restartBridge(delaySeconds = 0, label = 'local.qq-codex') {
  const domain = 'gui/' + process.getuid();
  const target = domain + '/' + label;
  if (!delaySeconds) {
    execFileSync('/bin/launchctl', ['kickstart', '-k', target]);
    return;
  }

  const directory = mkdtempSync(join(tmpdir(), 'qq-restart-'));
  const plist = join(directory, 'restart.plist');
  const job = label + '.restart.' + process.pid;
  try {
    const config = {
      Label: job, RunAtLoad: true, KeepAlive: false, LaunchOnlyOnce: true,
      ProgramArguments: ['/bin/zsh', '-fc', restartWhenIdle, job, domain + '/' + job, label, String(delaySeconds), target]
    };
    const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], { input: JSON.stringify(config) });
    writeFileSync(plist, xml, { mode: 0o600 });
    execFileSync('/bin/launchctl', ['bootstrap', domain, plist]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) restartBridge(process.argv.includes('--after-reply') ? 45 : 0);
