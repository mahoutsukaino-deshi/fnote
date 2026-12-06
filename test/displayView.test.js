'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const Module = require('node:module');
const errors = [];
const original = Module._load;
let DisplayView;
try {
  Module._load = function (id, ...rest) {
    return id === 'vscode' ? { window: { showErrorMessage: message => errors.push(message) } } : original.call(this, id, ...rest);
  };
  ({ DisplayView } = require('../dist/displayView'));
} finally { Module._load = original; }

test('Display: タグ操作の送信・状態同期・フォーカス・保存失敗時の復元', async () => {
  let hostReceive, uiReceive, fail = false;
  const sent = [], changes = [];
  const document = { activeElement: undefined };
  class Element {
    children = []; dataset = {}; handlers = {}; checked = false; style = {};
    addEventListener(type, callback) { this.handlers[type] = callback; }
    setAttribute(name, value) { this[name] = value; }
    append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
    get nextElementSibling() { return this.parentElement.children[this.parentElement.children.indexOf(this) + 1]; }
    contains(element) { return element === this || this.children.some(child => child.contains(element)); }
    replaceChildren() { if (this.contains(document.activeElement)) document.activeElement = undefined; this.children = []; }
    querySelectorAll() { return this.children.flatMap(child => child.type === 'checkbox' ? [child] : child.querySelectorAll()); }
    matches() { return this.type === 'checkbox' && typeof this.dataset.tag === 'string'; }
    focus() { document.activeElement = this; }
  }
  const ids = Object.fromEntries(['show-archived', 'show-headings', 'display-tags', 'show-untagged', 'select-all-tags', 'clear-all-tags'].map(id => [id, new Element()]));
  document.getElementById = id => ids[id];
  document.createElement = () => new Element();
  const view = new DisplayView({ showArchived: true, showHeadings: true }, async (setting, value) => view.setOption(setting, value), async change => {
    if (fail) throw new Error('Save failed');
    changes.push(change);
  });
  const webview = {
    postMessage: async data => { uiReceive?.({ data }); },
    onDidReceiveMessage: callback => { hostReceive = callback; return { dispose() {} }; },
  };
  const nativeView = { webview, onDidDispose: () => ({ dispose() {} }) };
  view.resolveWebviewView(nativeView);
  vm.runInNewContext(webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    document,
    window: { addEventListener: (type, callback) => { uiReceive = callback; } },
    acquireVsCodeApi: () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))) }),
  });
  await hostReceive(sent.pop());
  assert.equal(ids['show-archived'].checked, true);
  assert.equal(ids['show-headings'].checked, true);
  const unsafeTag = 'tag</script><script>bad';
  const appearances = new Map([['TODO', { depth: 1, color: '#123456', mark: '$(book)' }], [unsafeTag, { depth: 0, color: '#abcdef', mark: '📚' }]]);
  await view.setTags(['TODO', unsafeTag], undefined, true, appearances);
  const list = ids['display-tags'];
  const todo = list.querySelectorAll()[0];
  assert.equal(list.children[1].children[2].textContent, unsafeTag, 'タグ名をHTMLとして解釈せず、@も付けない');
  assert.equal(list.children[1].children[1].textContent, '📚');
  assert.match(todo.nextElementSibling.style.mask, /url\("data:image\/svg\+xml;base64,/);
  assert.equal(todo.nextElementSibling['aria-hidden'], 'true');
  assert.equal(todo.nextElementSibling.nextElementSibling.style.color, '#123456');
  assert.equal(todo.parentElement.style.paddingInlineStart, '32px');
  assert.equal(todo.nextElementSibling.style.color, '#123456');
  await view.setTags(['TODO', unsafeTag], [unsafeTag], true, new Map([['TODO', { depth: 1, color: '#123456', mark: '⭐' }]]));
  assert.equal(list.querySelectorAll()[0], todo, 'アイコン更新でもフォーカスとチェックボックスを保つ');
  assert.equal(todo.nextElementSibling.textContent, '⭐');
  assert.equal(todo.nextElementSibling.style.mask, 'none');
  assert.equal(todo.nextElementSibling.style.backgroundColor, 'transparent');
  assert.equal(todo.nextElementSibling.hidden, false);
  todo.focus(); todo.checked = false;
  list.handlers.change({ target: todo });
  assert.deepEqual(sent.pop(), { type: 'displayTag', tag: 'TODO', value: false });
  await view.setTags(['TODO', unsafeTag], [unsafeTag], true);
  assert.equal(list.querySelectorAll()[0], todo, '選択更新でチェックボックスを作り直さない');
  assert.equal(document.activeElement, todo);
  await view.setTags(['TODO', unsafeTag], [unsafeTag], true, appearances);
  assert.equal(list.querySelectorAll()[0], todo, '色や階層の更新でチェックボックスを作り直さない');
  assert.equal(todo.parentElement.style.paddingInlineStart, '32px');
  assert.equal(todo.nextElementSibling.style.color, '#123456');
  await view.setTags(['TODO', 'NEW', unsafeTag], [unsafeTag], true);
  assert.equal(document.activeElement.dataset.tag, 'TODO', '候補が増えてもフォーカスを復元する');
  ids['clear-all-tags'].handlers.click();
  assert.deepEqual(sent.pop(), { type: 'displayAllTags', value: false });
  await view.setTags(['TODO'], [], false);
  assert.equal(list.querySelectorAll()[0].nextElementSibling.hidden, true, '空のアイコンは表示しない');
  assert.equal(ids['clear-all-tags'].disabled, true);
  assert.equal(ids['select-all-tags'].disabled, false);
  assert.equal(ids['show-untagged'].checked, false);
  ids['show-untagged'].checked = true;
  ids['show-untagged'].handlers.change();
  assert.deepEqual(sent.pop(), { type: 'displayUntagged', value: true });
  ids['select-all-tags'].handlers.click();
  await hostReceive(sent.pop());
  assert.deepEqual(changes.pop(), { type: 'displayAllTags', value: true });
  await hostReceive({ type: 'displayTag', tag: 'unknown', value: true });
  await hostReceive({ type: 'displayAllTags', value: 'true' });
  assert.equal(changes.length, 0, '未知のタグと不正な型の操作を無視する');
  fail = true;
  const input = list.querySelectorAll()[0];
  input.checked = true;
  list.handlers.change({ target: input });
  await hostReceive(sent.pop());
  assert.equal(input.checked, false, '保存失敗時は楽観的なチェックを元に戻す');
  assert.match(errors.pop(), /Save failed/);
  view.resolveWebviewView(nativeView);
  await view.setTags([unsafeTag], undefined, true);
  view.resolveWebviewView(nativeView);
  assert.match(webview.html, /tag&lt;\/script&gt;&lt;script&gt;bad/);
  assert.equal((webview.html.match(/<script /g) ?? []).length, 1);
  view.dispose();
});

test('Display: 非表示項目がある間はタイトル横に丸印を付け、全表示・候補更新・ビューの再表示に追従する', async () => {
  let disposeView;
  const display = new DisplayView({ showArchived: true, showHeadings: true }, async () => {}, async () => {});
  const native = {
    webview: { postMessage: async () => {}, onDidReceiveMessage: () => ({ dispose() {} }) },
    onDidDispose: callback => { disposeView = callback; return { dispose() {} }; },
  };
  await display.setTags(['TODO', 'DONE'], undefined, true);
  display.resolveWebviewView(native);
  assert.equal(native.description, undefined);
  await display.setTags(['TODO', 'DONE'], ['TODO'], true);
  assert.equal(native.description, '●');
  await display.setTags(['TODO'], ['TODO'], true);
  assert.equal(native.description, undefined, '非表示タグが消えて全項目がオンになると印を消す');
  await display.setTags(['TODO', 'NEW'], ['TODO'], true);
  assert.equal(native.description, '●', '未選択のタグが追加されると印を付ける');
  await display.setTags(['TODO', 'NEW'], undefined, true);
  assert.equal(native.description, undefined);
  await display.setTags(['TODO'], undefined, false);
  assert.equal(native.description, '●', 'タグなしがオフのときも印を付ける');
  await display.setOption('showArchived', false);
  assert.equal(native.description, '●', 'アーカイブの設定変更はタグの絞り込み中の印に影響しない');
  await display.setTags(['TODO'], undefined, true);
  assert.equal(native.description, undefined, 'アーカイブ非表示だけでは印を付けない');
  await display.setOption('showArchived', true);
  assert.equal(native.description, undefined);
  await display.setOption('showHeadings', false);
  assert.equal(native.description, undefined, '見出し非表示だけでは印を付けない');
  await display.setTags(['TODO'], [], true);
  assert.equal(native.description, '●');
  disposeView();
  await display.setTags(['TODO'], undefined, true);
  assert.equal(native.description, '●', '破棄したビューを更新しない');
  const reopened = { ...native };
  display.resolveWebviewView(reopened);
  assert.equal(reopened.description, undefined, '再表示時に現在の設定を反映する');
  await display.setOption('showArchived', false);
  await display.setTags(['TODO'], [], true);
  const filtered = { ...native };
  display.resolveWebviewView(filtered);
  assert.equal(filtered.description, '●', 'フィルター中にビューを再表示しても印を付ける');
  display.dispose();
});
