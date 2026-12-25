import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { restartBridge } from './restart.mjs';

const service = join(homedir(), '.local/share/qq-codex');
const originalHash = '058c9b510e6b3a0d0d65f11b188ce82eb567aa62ec2c32d13b41eb25ceb79aa0';
export function upgrade(source) {
  if (createHash('sha256').update(source).digest('hex') !== originalHash) throw Error('桥接版本已变化');
  return source.replace("import { attachments }", "import { argumentsFor, controls } from './controls.mjs';\nimport { attachments }")
    .replace(/export async function ask[\s\S]*?  const result =/,
      'export async function ask(history, settings) {\n  const args = argumentsFor(project, settings);\n  const result =')
    .replace('persist = save, media)', 'persist = save, media, config = controls(project))')
    .replace('if (media && input)', 'if (input)')
    .replace('if (await media(input', 'if (await config.handle(input, reply)) return;\n        if (media && await media(input')
    .replace('await answer(turns)', 'await answer(turns, config.current())')
    .replace('请检查 Mac 的网络和 本机第三方 API 配置。', '可用 /设置 检查模型和思考程度，或用 /设置 重置。');
}

if (import.meta.main) {
  process.umask(0o077);
  const live = join(service, 'bridge.mjs');
  const source = readFileSync(live, 'utf8');
  const updated = upgrade(source);
  const stage = mkdtempSync(join(service, 'update.'));
  const candidate = join(stage, 'bridge.mjs');
  copyFileSync(join(service, 'media.mjs'), join(stage, 'media.mjs'));
  copyFileSync(new URL('./controls.mjs', import.meta.url), join(stage, 'controls.mjs'));
  writeFileSync(candidate, updated);
  await import(pathToFileURL(candidate));
  writeFileSync(join(stage, 'original.mjs'), source);
  if (readFileSync(live, 'utf8') !== source) throw Error('服务版本已变化');
  renameSync(join(stage, 'controls.mjs'), join(service, 'controls.mjs'));
  renameSync(candidate, live);
  try {
    // Let the current QQ reply finish before launchd replaces the running process.
    restartBridge(55);
  } catch (error) {
    renameSync(join(stage, 'original.mjs'), live);
    throw error;
  }
}
