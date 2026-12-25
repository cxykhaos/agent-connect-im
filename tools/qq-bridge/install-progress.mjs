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
const hash = source => createHash('sha256').update(source).digest('hex');

export function upgradeBridge(source) {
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

export async function install(directory, restart) {
  const bridge = join(directory, 'bridge.mjs');
  const progress = join(directory, 'progress.mjs');
  const original = readFileSync(bridge, 'utf8');
  const previous = readFileSync(progress, 'utf8');
  const updated = readFileSync(new URL('./progress.mjs', import.meta.url), 'utf8');
  if (updated === previous && original.includes('await active.sendResult(')) {
    console.log('QQ 自动进度已安装。');
    return;
  }
  const candidate = upgradeBridge(original);
  const versions = new Map([[bridgeHash, progressHash], [installedBridgeHash, installedProgressHash],
    [followBridgeHash, followProgressHash]]);
  if (hash(previous) !== versions.get(hash(original))) throw Error('进度模块已变化，请先核对服务版本。');
  const stage = mkdtempSync(join(directory, 'update.progress.'));
  const stagedBridge = join(stage, 'bridge.mjs');
  const stagedProgress = join(stage, 'progress.mjs');
  writeFileSync(stagedProgress, updated);
  if (candidate === original) {
    // The current bridge already passes the C2C push callback and uses follow().
    await import(pathToFileURL(stagedProgress));
  } else {
    for (const name of ['session.mjs', 'controls.mjs', 'media.mjs']) {
      copyFileSync(join(directory, name), join(stage, name));
    }
    writeFileSync(stagedBridge, candidate);
    await import(pathToFileURL(stagedBridge));
  }
  const oldBridge = join(stage, 'original-bridge.mjs');
  const oldProgress = join(stage, 'original-progress.mjs');
  if (candidate !== original) writeFileSync(oldBridge, original);
  writeFileSync(oldProgress, previous);
  if (readFileSync(bridge, 'utf8') !== original || readFileSync(progress, 'utf8') !== previous) {
    throw Error('安装期间服务版本发生了变化。');
  }
  // 先替换兼容原调用方式的进度模块，再切换桥接入口。
  renameSync(stagedProgress, progress);
  try {
    if (candidate !== original) renameSync(stagedBridge, bridge);
    await restart();
  } catch (error) {
    if (candidate !== original) renameSync(oldBridge, bridge);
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
