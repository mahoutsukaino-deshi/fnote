'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const MarkdownIt = require('markdown-it');
const { extendMarkdownPreview } = require('../dist/markdownPreview');

function preview(overrides = {}) {
  const settings = { tagStyles: {}, tagColor: '#00BFFF', tagBackgroundColor: '', ...overrides };
  const md = extendMarkdownPreview(new MarkdownIt({ html: true, linkify: true }), () => settings);
  return { md, settings };
}

test('Markdownプレビュー: 通常・階層・日付・未完了時刻タグに既存の文字色と背景色を適用する', () => {
  const { md } = preview({
    tagColor: '#123456', tagBackgroundColor: '#eeeeee',
    tagStyles: [
      { tag: 'TODO', color: '#ff0000', backgroundColor: '#330000' },
      { tag: 'TODO/child', color: '#00ff00', backgroundColor: '' },
      { tag: 'date', color: '#aabbcc' },
      { tag: '2026', color: '#112233' },
      { tag: 'Incomplete time tags', color: '#ffaa00' }
    ]
  });
  const html = md.render('# @TODO\n\n- @TODO/next @TODO/child @日本語 @2026/11/30 @2027/01/01 @11:00- @11:00-12:00');
  for (const [tag, style] of [
    ['TODO', 'color:#ff0000;background-color:#330000'],
    ['TODO/next', 'color:#ff0000;background-color:#330000'],
    ['TODO/child', 'color:#00ff00'],
    ['日本語', 'color:#123456;background-color:#eeeeee'],
    ['2026/11/30', 'color:#112233;background-color:#eeeeee'],
    ['2027/01/01', 'color:#aabbcc;background-color:#eeeeee'],
    ['11:00-', 'color:#ffaa00;background-color:#eeeeee'],
    ['11:00-12:00', 'color:#123456;background-color:#eeeeee']
  ]) assert.ok(html.includes(`<span class="fnote-tag" style="${style}">@${tag}</span>`), tag);
});

test('Markdownプレビュー: コード・エスケープ・メール・URL・HTML属性をタグとして着色しない', () => {
  const { md } = preview();
  const source = [
    '\\@escaped `@inline`', '', '```md', '@fenced', '```', '',
    '    @indented', '', '~~~md', '@tilde', '~~~', '',
    'user@example.com https://example.com/@path', '',
    '<a href="/@attribute">link</a>', '', '![alt @image](image.png "@title")', '',
    '[link](https://example.com/@destination "@title")', '',
    '**@TODO** *hello @日本語* @11:00-12:00'
  ].join('\n');
  const html = md.render(source);
  assert.equal((html.match(/class="fnote-tag"/g) || []).length, 3);
  assert.ok(html.includes('<code>@inline</code>'));
  assert.ok(html.includes('<a href="https://example.com/@path">https://example.com/@path</a>'));
  assert.ok(html.includes('alt="alt @image"'));
  assert.ok(html.includes('<strong><span class="fnote-tag"'));
  assert.ok(html.includes('hello <span class="fnote-tag"'));
  assert.ok(html.includes('<a href="/@attribute">link</a>'));
});

test('Markdownプレビュー: キャッシュしたトークンにも変更後の設定と従来形式の設定を適用する', () => {
  const { md, settings } = preview();
  const tokens = md.parse('@TODO', {});
  assert.match(md.renderer.render(tokens, md.options, {}), /color:#00BFFF/);
  settings.tagStyles = { TODO: { color: '#abcdef', backgroundColor: '#112233' } };
  assert.match(md.renderer.render(tokens, md.options, {}), /color:#abcdef;background-color:#112233/);
  settings.tagStyles = {};
  settings.tagColor = '#654321';
  settings.tagBackgroundColor = '#aabbcc';
  assert.match(md.renderer.render(tokens, md.options, {}), /color:#654321;background-color:#aabbcc/);
});

test('Markdownプレビュー: 見出しのテキストを維持し、設定値によるHTMLやCSSの挿入を防ぐ', () => {
  const { md } = preview({ tagStyles: { TODO: { color: 'red;display:none', backgroundColor: '"><script>alert(1)</script>' } } });
  const tokens = md.parse('# heading @TODO', {});
  const inline = tokens.find(token => token.type === 'inline');
  const plainText = inline.children.filter(token => token.type === 'text').map(token => token.content).join('');
  assert.equal(plainText, 'heading @TODO');
  assert.equal(md.renderInline('@TODO & <script>'), '<span class="fnote-tag" style="color:#00BFFF">@TODO</span> &amp; <script>');
  assert.ok(!md.render('@TODO').includes('display:none'));
});
