import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeInstructions, imUserPrompt, stripBridgeInstructions } from '../src/im-instructions.mjs';

test('imUserPrompt keeps only user text when session resumes', () => {
  const rules = bridgeInstructions(true);
  assert.equal(imUserPrompt(rules, '结论呢', true), '结论呢');
});

test('imUserPrompt uses a short session hint for new sessions', () => {
  const rules = bridgeInstructions(false);
  const prompt = imUserPrompt(rules, '你好', false);
  assert.match(prompt, /^【私聊协作】/);
  assert.doesNotMatch(prompt, /仅在明确要求时提交/);
  assert.match(prompt, /你好$/);
});

test('stripBridgeInstructions removes echoed rule blocks from replies', () => {
  const rules = bridgeInstructions(true);
  const noisy = rules + '\n\n这是正文';
  assert.equal(stripBridgeInstructions(noisy, rules), '这是正文');
});