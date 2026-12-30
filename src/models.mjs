import { cliOutput } from './spawn-cli.mjs';

function capture(bin, args) {
  const result = cliOutput(bin, args);
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error((result.stderr || result.stdout || 'model list failed').trim());
  return (result.stdout || '').replace(/\u001b\[[0-9;]*m/g, '').trim();
}

export function formatCursorModels(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^available models$/i.test(line));
  if (!lines.length) throw Error('没有可用模型');
  return lines.join('\n');
}

export function formatCodexModels(text) {
  const catalog = JSON.parse(text);
  const models = (catalog.models || []).filter(model => model.visibility === 'list' && model.slug);
  if (!models.length) throw Error('没有可用模型');
  return models.map(model => model.display_name ? model.slug + ' - ' + model.display_name : model.slug).join('\n');
}

export function listModels(agent = 'codex') {
  if (agent === 'cursor') {
    return formatCursorModels(capture(process.env.CURSOR_BIN || 'cursor-agent', ['models']));
  }
  return formatCodexModels(capture(process.env.CODEX_BIN || 'codex', ['debug', 'models']));
}
