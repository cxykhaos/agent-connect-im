import test from 'node:test';
import assert from 'node:assert/strict';
import { formatQQOutbound, normalizeQQMarkdown, qqMarkdownEnabled, stripMarkdown } from '../src/qq-text.mjs';

test('stripMarkdown removes emphasis markers', () => {
  assert.equal(stripMarkdown('***标题*** 与 **粗体**'), '标题 与 粗体');
});

test('normalizeQQMarkdown collapses triple asterisks', () => {
  assert.equal(normalizeQQMarkdown('***加粗斜体***'), '**加粗斜体**');
});

test('formatQQOutbound defaults to markdown and respects QQ_MARKDOWN=0', () => {
  const prev = process.env.QQ_MARKDOWN;
  delete process.env.QQ_MARKDOWN;
  assert.equal(qqMarkdownEnabled(), true);
  assert.equal(formatQQOutbound('***x***'), '***x***');
  process.env.QQ_MARKDOWN = '0';
  assert.equal(qqMarkdownEnabled(), false);
  assert.equal(formatQQOutbound('**x**'), 'x');
  if (prev === undefined) delete process.env.QQ_MARKDOWN;
  else process.env.QQ_MARKDOWN = prev;
});