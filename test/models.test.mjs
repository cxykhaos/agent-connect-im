import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCodexModels, formatCursorModels } from '../src/models.mjs';
import { assistantText, projectSlug } from '../src/desktop.mjs';

test('model lists keep ids and display names', () => {
  assert.equal(formatCursorModels('Available models\n\nauto - Auto\ngrok-4.7 - Grok 4.7\n'), 'auto - Auto\ngrok-4.7 - Grok 4.7');
  assert.equal(formatCodexModels(JSON.stringify({
    models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list' },
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' }
    ]
  })), 'gpt-6.2-sol - GPT-6.2-Sol');
});

test('desktop transcripts expose the project folder and last assistant reply', () => {
  assert.equal(projectSlug('C:\\code\\wordplace'), 'c-code-wordplace');
  assert.equal(assistantText([
    { role: 'user', message: { content: [{ type: 'text', text: 'hi' }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: '第一句' }] } },
    { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }, { type: 'text', text: '最后答复' }] } }
  ]), '最后答复');
});
