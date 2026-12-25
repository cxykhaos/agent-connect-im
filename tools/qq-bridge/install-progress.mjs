import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { restartBridge } from './restart.mjs';

const service = join(homedir(), '.local/share/qq-codex');
const bridgeHash = 'a667cf8b477c78749f677bdbbacbe17b63d63b5d154eb46b5a647d4cc90cff30';
const progressHash = '9284d5cead0b2c49374fa0fe91ab46d01bcfbc0c5858ff74dd1cb52bdc07dfa1';
const installedBridgeHash = 'db957187e7eb5e7b691bd15470629d9104280f6777d1fc6c151b6a5f9db3e3f8';
const installedProgressHash = '5af68f59787df17970df25d39261919a28d8dcbe26490b8d04eac76b97b63237';
const followBridgeHash = '9e98d8a8bf1a0bf19e658e39b0cab75497988edbd20e7c620183474f139328fd';
const followProgressHash = '10f9ceb71b4c0f415d1c4e24572bbdb46330da18f4c37f4d3a2c0761f44c48c3';
const autoProgressHash = '20b51b180bce566b38ab065711cc7128b96a7e93362bb5c2b1ea988421995b9e';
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

export async function install(directory, restart) {
  const bridge = join(directory, 'bridge.mjs');
  const progress = join(directory, 'progress.mjs');
  const original = readFileSync(bridge, 'utf8');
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
  const versions = new Map([[bridgeHash, progressHash], [installedBridgeHash, installedProgressHash],
    [followBridgeHash, followProgressHash]]);
  const knownAuto = hash(original) === followBridgeHash && hash(previous) === autoProgressHash;
  if (!knownAuto && hash(previous) !== versions.get(hash(original))) throw Error('进度模块已变化，请先核对服务版本。');
  const stage = mkdtempSync(join(directory, 'update.progress.'));
  const stagedBridge = join(stage, 'bridge.mjs');
  const stagedProgress = join(stage, 'progress.mjs');
  writeFileSync(stagedProgress, updated);
  const modules = ['session.mjs', 'controls.mjs', 'media.mjs'];
  if (hash(original) === followBridgeHash) modules.push('qq-dns.mjs', 'inbox.mjs', 'errors.mjs');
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
