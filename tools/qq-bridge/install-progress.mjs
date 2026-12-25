import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { restartBridge } from './restart.mjs';

const service = join(homedir(), '.local/share/qq-codex');
const bridgeHash = 'a667cf8b477c78749f677bdbbacbe17b63d63b5d154eb46b5a647d4cc90cff30';
const progressHash = '9284d5cead0b2c49374fa0fe91ab46d01bcfbc0c5858ff74dd1cb52bdc07dfa1';
const installedBridgeHash = 'db957187e7eb5e7b691bd15470629d9104280f6777d1fc6c151b6a5f9db3e3f8';
const installedProgressHash = '5af68f59787df17970df25d39261919a28d8dcbe26490b8d04eac76b97b63237';
const followBridgeHash = '9e98d8a8bf1a0bf19e658e39b0cab75497988edbd20e7c620183474f139328fd';
const deliveryBridgeHash = '167040cb8effc3a49760b41e0e9eda7cbd8d15d6e65c23477fbed7aee12a6e7b';
const hash = source => createHash('sha256').update(source).digest('hex');

function upgradeStream(source) {
  const version = hash(source);
  if (version === followBridgeHash) return source;
  if (version !== bridgeHash && version !== installedBridgeHash) throw Error('QQ 桥接版本已变化，请先核对服务版本。');
  const bridge = version === installedBridgeHash ? source : source
    .replace('const stream = target?.msgId && target.scope === \'c2c\' ? openStream?.(target) : undefined;',
      "const stream = target?.msgId && target.scope === 'c2c' && openStream ? () => openStream(target) : undefined;")
    .replace(/      const parts = Array\.from\(visible\);[\s\S]*?      for \(const request/,
      '      await active.sendResult(visible, lines.length - start);\n      for (const request')
    .replace('      active = undefined;', '      active?.stop();\n      active = undefined;');
  return bridge.replace('      active = progress(stream, reply, report);',
    "      const proactive = text => send({ scope: 'c2c', targetId: target.targetId }, text);\n" +
    "      active = progress(stream, reply, report, 'Codex', proactive);");
}

export function upgradeBridge(source) {
  const bridge = upgradeStream(source);
  const files = bridge.includes('const files = incoming(msg);') ? '!files.length && ' : '';
  const status = '    if (' + files + "input === '/状态') {";
  const resume = [
    '    if (' + files + "(input === '/续发' || (input === '/状态' && !active && delivery.pending))) {",
    "      return delivery.resume(reply, text => send({ scope: 'c2c', targetId: msg.replyTarget.targetId }, text));",
    '    }', status
  ].join('\n');
  const updated = bridge
    .replace('import { progress }', 'import { progress, qqDelivery }')
    .replace('  let active;', '  const delivery = qqDelivery(report);\n  let active;')
    .replace(status, resume)
    .replace('      selectConversation({});', '      selectConversation({});\n      delivery.clear();')
    .replace("progress(stream, reply, report, 'Codex', proactive)", "progress(stream, reply, report, 'Codex', proactive, delivery)")
    .replace(/      const chars = Array\.from\((lines\.slice.*)\);\n      const visible = chars\.slice.*;/,
      '      const visible = $1;');
  if (!updated.includes('delivery.resume(') || !updated.includes('proactive, delivery)') || updated.includes('已截断')) {
    throw Error('无法更新 QQ 续发逻辑，请核对桥接版本。');
  }
  return updated;
}

// Keep the local project instructions, binding and media handlers. Switch to a
// complete, import-tested IM runtime by atomically replacing only the entry point.
async function installRuntime(directory, original, restart) {
  const entry = join(directory, 'bridge.mjs');
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const local = name => readFileSync(join(directory, name), 'utf8');
  const modules = new Map();
  for (const name of ['bridge', 'cursor', 'session', 'qq-delivery', 'errors']) {
    modules.set(name + '.mjs', read('../../src/' + name + '.mjs'));
  }
  modules.set('standalone.mjs', read('./standalone.mjs'));
  modules.set('progress.mjs', read('./progress.mjs').replace('../../src/qq-delivery.mjs', './qq-delivery.mjs'));
  modules.set('inbox.mjs', "export * from '../inbox.mjs';\n");
  modules.set('controls.mjs', local('controls.mjs')
    .replace("'权限 ' + settings.permission", "'沙箱设置 ' + settings.permission")
    .replace('/无沙箱 任务内容（仅本条，使用 Mac 当前用户权限）', '/中断 停止当前任务\n/无沙箱 或 /沙箱 切换会话权限，可附任务内容'));
  const version = hash([...modules.values()].join('\n')).slice(0, 16);
  if (original.includes('// IM runtime ' + version)) return;
  const stage = mkdtempSync(join(directory, 'runtime.'));
  const prefix = './' + basename(stage) + '/';
  for (const [name, text] of modules) writeFileSync(join(stage, name), text, { mode: 0o600 });
  const template = original.replace(/^\/\/ IM runtime .*\n/, '')
    .replace(/^import .*from '\.\/runtime\..*';\n/gm, '')
    .replace(/^import .*from '\.\/(session|controls|inbox|progress|errors)\.mjs';\n/gm, '');
  const imports = [
    '// IM runtime ' + version,
    "import { receiver } from '" + prefix + "standalone.mjs';",
    "import { handler as imHandler } from '" + prefix + "bridge.mjs';",
    "import { runTurn } from '" + prefix + "session.mjs';",
    "import { optionsFor, controls } from '" + prefix + "controls.mjs';"
  ];
  const candidate = imports.join('\n') + '\n' + template
    .replace('fullAccess = false, onReady)', 'fullAccess = false, onReady, signal)')
    .replace('instructions, observe, onReady);', "instructions, observe, onReady, 'QQ', signal, process.env.QQ_CODEX_BIN);")
    .replace(/  let live;[\s\S]*?\n}\n\nasync function main/, [
      '  return receiver(imHandler, { binding, project, answer, persist, config, media, send, openStream, report, reportAttachment });',
      '}', '', 'async function main'
    ].join('\n'));
  const backup = join(stage, 'original-bridge.mjs');
  const next = join(stage, 'next.mjs');
  writeFileSync(backup, original, { mode: 0o600 });
  writeFileSync(next, candidate.replaceAll("from './", "from '../").replace("import './qq-dns.mjs'", "import '../qq-dns.mjs'"), { mode: 0o600 });
  await import(pathToFileURL(next));
  writeFileSync(next, candidate, { mode: 0o600 });
  if (local('bridge.mjs') !== original) throw Error('安装期间服务版本发生了变化。');
  renameSync(next, entry);
  try {
    await restart();
  } catch (error) {
    renameSync(backup, entry);
    throw error;
  }
  console.log('QQ 会话控制已安装，备份在 ' + stage);
}

export async function install(directory, restart) {
  const bridge = join(directory, 'bridge.mjs');
  const progress = join(directory, 'progress.mjs');
  const original = readFileSync(bridge, 'utf8');
  if ([deliveryBridgeHash, followBridgeHash].includes(hash(original)) || original.startsWith('// IM runtime ')) {
    return installRuntime(directory, original, restart);
  }
  const previous = readFileSync(progress, 'utf8');
  // The standalone bridge installs progress as a single atomically replaced module.
  const delivery = readFileSync(new URL('../../src/qq-delivery.mjs', import.meta.url), 'utf8');
  const updated = readFileSync(new URL('./progress.mjs', import.meta.url), 'utf8')
    .replace("import { replyLimit, withDeadline } from '../../src/qq-delivery.mjs';", () => delivery);
  if (updated === previous && original.includes('delivery.resume(')) {
    console.log('QQ 自动进度已安装。');
    return;
  }
  const candidate = upgradeBridge(original);
  const versions = new Map([[bridgeHash, progressHash], [installedBridgeHash, installedProgressHash]]);
  if (hash(previous) !== versions.get(hash(original))) throw Error('进度模块已变化，请先核对服务版本。');
  const stage = mkdtempSync(join(directory, 'update.progress.'));
  const stagedBridge = join(stage, 'bridge.mjs');
  const stagedProgress = join(stage, 'progress.mjs');
  writeFileSync(stagedProgress, updated);
  const modules = ['session.mjs', 'controls.mjs', 'media.mjs'];
  for (const name of modules) {
    copyFileSync(join(directory, name), join(stage, name));
  }
  writeFileSync(stagedBridge, candidate);
  await import(pathToFileURL(stagedBridge));
  const oldBridge = join(stage, 'original-bridge.mjs');
  const oldProgress = join(stage, 'original-progress.mjs');
  writeFileSync(oldBridge, original);
  writeFileSync(oldProgress, previous);
  if (readFileSync(bridge, 'utf8') !== original || readFileSync(progress, 'utf8') !== previous) {
    throw Error('安装期间服务版本发生了变化。');
  }
  // 先替换兼容原调用方式的进度模块，再切换桥接入口。
  renameSync(stagedProgress, progress);
  try {
    renameSync(stagedBridge, bridge);
    await restart();
  } catch (error) {
    renameSync(oldBridge, bridge);
    renameSync(oldProgress, progress);
    throw error;
  }
  console.log('QQ 自动进度已安装，旧版备份在 ' + stage);
}

if (import.meta.main) {
  process.umask(0o077);
  const target = 'gui/' + process.getuid() + '/local.qq-codex';
  try {
    execFileSync('/bin/launchctl', ['print', target], { stdio: 'ignore' });
    await install(service, () => restartBridge(process.argv.includes('--after-reply') ? 55 : 0));
  } catch (error) {
    console.error('安装 QQ 自动进度失败。' + error.message);
    process.exitCode = 1;
  }
}
