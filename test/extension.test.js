"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

test("拡張機能: 保存・再読込・子ノート移動・循環防止・検索・削除", async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "fnote-test-"));
  const contexts = new Map();
  const commands = new Map(),
    views = new Map(),
    errors = [],
    inputs = [],
    picks = [];
  const disposable = () => ({ dispose() {} });
  const uri = (p, fragment) => ({
    fsPath: p,
    path: p.split(path.sep).join('/'),
    fragment,
    toString: () => `file://${p}${fragment ? `#${fragment}` : ''}`,
    with: change => uri(p, change.fragment),
  });
  const fileError = (e) => {
    if (e.code === "ENOENT") e.code = "FileNotFound";
    throw e;
  };
  let html = "",
    resultHtmlWrites = 0,
    resultMessages = [],
    panelCount = 0,
    panelDisposeCount = 0,
    panelReveals = [],
    receiveMessage,
    configurationChanged,
    favoriteMessage,
    favoriteSnapshot = [],
    favoritePostedMessages = [],
    displayHtml = '',
    displayView,
    displayMessage,
    displayMessages = [],
    rootStatusWrites = 0,
    failHeadingWrite = false,
    failDisplayWrite = false,
    documentSaved,
    selectionChanged,
    shown,
    linkProvider,
    dropProvider;
  const documents = [];
  const editorStyles = [];
  const closeCalls = [];
  const openedAttachments = [];
  const attachmentSources = [];
  let previewRefreshes = 0;
  let closeResult = true;
  const settings = new Map([["defaultTagMark", "🏷️"]]);
  const labelSettings = new Map([['patterns', { '**/page.tsx': '${dirname}/page' }], ['enabled', false]]);
  const workspaceLabelSettings = new Map();
  const labelUpdates = [];
  const api = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    languages: {
      registerDocumentLinkProvider(selector, provider) {
        linkProvider = provider;
        return disposable();
      },
      registerDocumentDropEditProvider(selector, provider) {
        dropProvider = provider;
        return disposable();
      },
    },
    DocumentLink: class {
      constructor(range, target) { Object.assign(this, { range, target }); }
    },
    DocumentDropEdit: class {
      constructor(insertText) { this.insertText = insertText; }
    },
    ThemeColor: class { constructor(id) { this.id = id; } },
    Uri: {
      parse: value => ({ toString: () => value }),
      file: uri,
      joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)),
    },
    FileType: { File: 1, Directory: 2 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ViewColumn: { Active: -1 },
    TabInputText: class {
      constructor(uri) {
        this.uri = uri;
      }
    },
    TabInputWebview: class {
      constructor(viewType) {
        this.viewType = viewType;
      }
    },
    Range: class {
      intersection(other) {
        return this.start.offset <= other.end.offset && this.end.offset >= other.start.offset ? this : undefined;
      }
      constructor(start, end) {
        Object.assign(this, { start, end });
      }
    },
    TreeItem: class {
      constructor(label, collapsibleState) {
        Object.assign(this, { label, collapsibleState });
      }
    },
    EventEmitter: class {
      listeners = new Set();
      event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
      fire(value) { for (const listener of this.listeners) listener(value); }
      dispose() {}
    },
    RelativePattern: class {},
    DataTransferItem: class {
      constructor(value) { this.value = value; }
      async asString() { return String(this.value); }
    },
    WorkspaceEdit: class {
      ops = [];
      replace(u, range, value) {
        this.ops.push(async () => {
          const text = await fs.readFile(u.fsPath, "utf8");
          const updated = text.slice(0, range.start.offset) + value + text.slice(range.end.offset);
          await fs.writeFile(u.fsPath, updated);
          documents.find(doc => doc.uri.toString() === u.toString())?.setText?.(updated);
        });
      }
      createFile(u, options = {}) {
        this.ops.push(async () => {
          await fs.mkdir(path.dirname(u.fsPath), { recursive: true });
          const data = options.contents?.data ? await options.contents.data() : options.contents ?? [];
          await fs.writeFile(u.fsPath, Buffer.from(data), { flag: options.overwrite ? 'w' : 'wx' });
        });
      }
      renameFile(a, b) {
        this.ops.push(async () => {
          await fs.rename(a.fsPath, b.fsPath);
          for (const document of documents) {
            if (document.uri.fsPath === a.fsPath || document.uri.fsPath.startsWith(a.fsPath + path.sep)) {
              document.uri = uri(b.fsPath + document.uri.fsPath.slice(a.fsPath.length));
            }
          }
        });
      }
      deleteFile(a) {
        this.ops.push(() => fs.rm(a.fsPath, { recursive: true }));
      }
    },
    commands: {
      executeCommand: (name, ...args) =>
        name === "setContext"
          ? contexts.set(...args)
          : name === 'markdown.preview.refresh'
            ? previewRefreshes++
          : name === "vscode.open" || name === "revealFileInOS"
            ? openedAttachments.push({ name, uri: args[0] })
          : commands.get(name)(...args),
      registerCommand(name, fn) {
        commands.set(name, fn);
        return disposable();
      },
    },
    workspace: {
      workspaceFolders: [{ uri: uri(temp) }],
      textDocuments: documents,
      getConfiguration: section => {
        const values = section === 'workbench.editor.customLabels' ? labelSettings : settings;
        return {
          inspect: key => ({ globalValue: values.get(key), workspaceValue: section === 'workbench.editor.customLabels' ? workspaceLabelSettings.get(key) : undefined }),
          get: (key, fallback) => section === 'workbench.editor.customLabels' && workspaceLabelSettings.has(key)
            ? workspaceLabelSettings.get(key) : values.has(key) ? values.get(key) : fallback,
          update: async (key, value, target) => {
            labelUpdates.push({ key, value, target });
            (target === api.ConfigurationTarget.Workspace ? workspaceLabelSettings : values).set(key, value);
          },
        };
      },
      fs: {
        readDirectory: async (u) =>
          (
            await fs.readdir(u.fsPath, { withFileTypes: true }).catch(fileError)
          ).map((e) => [e.name, e.isDirectory() ? 2 : 1]),
        readFile: (u) => fs.readFile(u.fsPath).catch(fileError),
        writeFile: (u, data) => {
          if (failDisplayWrite && u.fsPath === path.join(temp, '.fnote/.status')) {
            failDisplayWrite = false;
            throw new Error('Display settings write failed');
          }
          if (failHeadingWrite && u.fsPath === path.join(temp, '.fnote/.favorite-headings')) {
            failHeadingWrite = false;
            throw new Error('Heading favorites write failed');
          }
          if (u.fsPath === path.join(temp, '.fnote/.status')) rootStatusWrites++;
          return fs.writeFile(u.fsPath, data);
        },
        createDirectory: (u) => fs.mkdir(u.fsPath, { recursive: true }),
        stat: async (u) => {
          const stat = await fs.stat(u.fsPath).catch(fileError);
          return { type: stat.isDirectory() ? 2 : 1 };
        },
        copy: async (source, target, options = {}) => {
          await fs.cp(source.fsPath, target.fsPath, { recursive: true, force: Boolean(options.overwrite) });
        },
      },
      applyEdit: async (edit) => {
        for (const op of edit.ops) await op();
        return true;
      },
      openTextDocument: async (u) => {
        const text =
          documents
            .find((doc) => doc.uri.toString() === u.toString())
            ?.getText() ?? (await fs.readFile(u.fsPath, "utf8"));
        return {
          uri: u,
          getText: () => text,
          positionAt: (offset) => ({ offset }),
        };
      },
      createFileSystemWatcher: () => ({
        ...disposable(),
        onDidCreate: disposable,
        onDidDelete: disposable,
        onDidChange: disposable,
      }),
      onDidChangeTextDocument: disposable,
      onDidSaveTextDocument: listener => { documentSaved = listener; return disposable(); },
      onDidCloseTextDocument: disposable,
      onDidChangeConfiguration: (listener) => {
        configurationChanged = listener;
        return disposable();
      },
    },
    window: {
      tabGroups: {
        all: [],
        close: async (tabs, preserveFocus) => {
          closeCalls.push({ tabs, preserveFocus });
          return closeResult;
        },
      },
      registerWebviewViewProvider: (id, provider) => {
        views.set(id, {
          treeDataProvider: provider.data,
          webviewProvider: provider,
        });
        if (id === 'fnote.display') {
          const webview = {
            postMessage: async message => { displayMessages.push(message); },
            onDidReceiveMessage: handler => { displayMessage = handler; return disposable(); },
          };
          displayView = { webview, onDidDispose: disposable };
          provider.resolveWebviewView(displayView);
          displayHtml = webview.html;
        }
        if (id === 'fnote.favorite') {
          favoriteSnapshot = [];
          provider.resolveWebviewView({ webview: {
            asWebviewUri: value => value,
            postMessage: async message => {
              favoritePostedMessages.push(message);
              if (message.type === 'notes') favoriteSnapshot = message.rows;
            },
            onDidReceiveMessage: handler => { favoriteMessage = handler; return disposable(); },
          } });
        }
        return disposable();
      },
      createTextEditorDecorationType: (options) => ({
        ...disposable(),
        options,
      }),
      visibleTextEditors: [],
      createTreeView: (id, options) => {
        const view = {
          ...disposable(),
          ...options,
          selection: [],
          reveal: async () => {},
        };
        views.set(id, view);
        return view;
      },
      showInputBox: async () => inputs.shift(),
      showQuickPick: async () => picks.shift(),
      showOpenDialog: async () => attachmentSources.shift(),
      showWarningMessage: async (message) => message.startsWith("Archive or unarchive") ? "Apply" : "Delete",
      showErrorMessage: (message) => errors.push(message),
      showTextDocument: async (doc, options) => {
        shown = { doc, options };
      },
      onDidChangeVisibleTextEditors: disposable,
      onDidChangeTextEditorSelection: listener => { selectionChanged = listener; return disposable(); },
      onDidChangeActiveTextEditor: disposable,
      createWebviewPanel: () => {
        panelCount++;
        let onDispose;
        return {
          dispose() {
            panelDisposeCount++;
            onDispose?.();
          },
          reveal(...args) { panelReveals.push(args); },
          onDidDispose: (handler) => {
            onDispose = handler;
            return disposable();
          },
          webview: {
            asWebviewUri: (value) => value.toString(),
            cspSource: "https://webview.test",
            postMessage: async message => { resultMessages.push(message); return true; },
            set html(value) {
              resultHtmlWrites++;
              html = value;
            },
            onDidReceiveMessage: (handler) => {
              receiveMessage = handler;
              return disposable();
            },
          },
        };
      },
    },
  };
  const original = Module._load;
  Module._load = function (name, ...rest) {
    return name === "vscode"
      ? api
      : name === "node:os"
        ? { ...os, homedir: () => temp }
        : original.call(this, name, ...rest);
  };
  const savedState = new Map();
  const context = {
    extensionUri: uri(path.resolve(__dirname, "..")),
    subscriptions: [],
    globalState: {
      get: (key, fallback) => savedState.get(key) ?? fallback,
      update: async (key, value) => {
        savedState.set(key, value);
      },
    },
    globalStorageUri: uri(temp),
  };
  try {
    const { activate } = require("../dist/extension");
    const extensionApi = await activate(context);
    assert.equal(typeof extensionApi.extendMarkdownIt, 'function');
    const markdown = extensionApi.extendMarkdownIt(new (require('markdown-it'))());
    assert.match(markdown.render('@TODO'), /class="fnote-tag" style="color:#00BFFF"/);
    for (const key of ['fnote.tagStyles', 'fnote.tagColor', 'fnote.tagBackgroundColor']) {
      const before = previewRefreshes;
      configurationChanged({ affectsConfiguration: section => section === key });
      assert.equal(previewRefreshes, before + 1, `${key}の変更でMarkdownプレビューを更新する`);
    }
    const before = previewRefreshes;
    configurationChanged({ affectsConfiguration: section => section === 'fnote.archiveColor' });
    assert.equal(previewRefreshes, before, 'タグ色以外の変更ではMarkdownプレビューを更新しない');
    assert.equal(contexts.get('fnote.showArchived'), true, '既定ではアーカイブ済みノートを表示する');
    assert.equal(displayView.description, undefined, '全表示ではDisplayの丸印を付けない');
    assert.match(displayHtml, /id="show-archived" type="checkbox" checked/);
    assert.match(displayHtml, /id="show-headings" type="checkbox" checked/);
    await displayMessage({ type: 'ready' });
    assert.deepEqual(displayMessages.filter(message => message.type !== 'displayTags').slice(-2), [{ type: 'showArchived', value: true }, { type: 'showHeadings', value: true }]);
    const noteTabPattern = `${temp}/.fnote/**/index.md`;
    assert.deepEqual(labelSettings.get('patterns'), { '**/page.tsx': '${dirname}/page', [noteTabPattern]: '${dirname}' }, '保存先に限定したタブ名ルールを追加し、既存のルールを保持する');
    assert.equal(labelSettings.get('enabled'), true);
    const linkText = "[[../旅行/]]\n[](../旅行/)\n[旅行](../%E6%97%85%E8%A1%8C/)";
    const linkDocument = {
      uri: uri(path.join(temp, ".fnote/日記/index.md")),
      getText: () => linkText,
      positionAt: offset => ({ offset }),
    };
    const links = await linkProvider.provideDocumentLinks(linkDocument);
    assert.equal(links.length, 3);
    assert.deepEqual(links.map(link => linkText.slice(link.range.start.offset, link.range.end.offset)), ["../旅行/", "../旅行/", "旅行"]);
    for (const link of links) {
      assert.equal(link.target.fsPath, path.join(temp, ".fnote/旅行/index.md"));

    }
    assert.deepEqual(await linkProvider.provideDocumentLinks({ ...linkDocument, uri: uri(path.join(temp, "other/index.md")) }), []);
    await fs.mkdir(path.join(temp, ".fnote/旅行"), { recursive: true });
    await fs.writeFile(path.join(temp, ".fnote/旅行/index.md"), "# 旅行");
    await fs.writeFile(path.join(temp, ".fnote/plain"), "ordinary file");
    await fs.writeFile(path.join(temp, ".fnote/旅行/a(new).png"), "image");
    const noteLinkFixtures = [
      {
        name: 'ディレクトリ（末尾スラッシュあり）',
        text: '[](../旅行/)\n[旅行予定](../旅行/)\n[[../旅行/]]',
        ranges: ['../旅行/', '旅行予定', '../旅行/'],
      },
      {
        name: 'ディレクトリ（末尾スラッシュなし）',
        text: '[](../旅行)\n[旅行予定](../旅行)\n[[../旅行]]',
        ranges: ['../旅行', '旅行予定', '../旅行'],
      },
      {
        name: 'ディレクトリとファイル名',
        text: '[](../旅行/index.md)\n[旅行予定](../旅行/index.md)\n[[../旅行/index.md]]',
        ranges: ['../旅行/index.md', '旅行予定', '../旅行/index.md'],
      },
    ];
    for (const fixture of noteLinkFixtures) {
      const links = await linkProvider.provideDocumentLinks({ ...linkDocument, getText: () => fixture.text });
      assert.equal(links.length, 3, fixture.name);
      assert.deepEqual(links.map(link => fixture.text.slice(link.range.start.offset, link.range.end.offset)), fixture.ranges, fixture.name);
      for (const link of links) assert.equal(link.target.fsPath, path.join(temp, '.fnote/旅行/index.md'), fixture.name);
    }
    const parenthesized = "[graph](a(new).png)";
    const parenthesizedLinks = await linkProvider.provideDocumentLinks({
      ...linkDocument,
      uri: uri(path.join(temp, ".fnote/旅行/index.md")),
      getText: () => parenthesized,
    });
    assert.equal(parenthesizedLinks.length, 1);
    assert.equal(parenthesized.slice(parenthesizedLinks[0].range.start.offset, parenthesizedLinks[0].range.end.offset), "graph");
    assert.equal(parenthesizedLinks[0].target.fsPath, path.join(temp, ".fnote/旅行/a(new).png"));
    const slashless = await linkProvider.provideDocumentLinks({
      ...linkDocument,
      getText: () => "[[../旅行]]\n[](../旅行)\n[](../%E6%97%85%E8%A1%8C)\n[](../旅行/index.md)\n[[../plain]]\n[](../missing)\n[](../%invalid)",
    });
    assert.equal(slashless.length, 5);
    for (const link of slashless.slice(0, 4)) {
      assert.equal(link.target.fsPath, path.join(temp, ".fnote/旅行/index.md"));
    }
    assert.equal(slashless[4].target.fsPath, path.join(temp, '.fnote/plain'));
    const namedFileText = '[旅行予定](../旅行/index.md)\n[旅行予定](../%E6%97%85%E8%A1%8C/index.md)\n[[../旅行/index.md]]\n[不存在](../旅行/missing.md)';
    const namedFiles = await linkProvider.provideDocumentLinks({ ...linkDocument, getText: () => namedFileText });
    assert.equal(namedFiles.length, 3);
    for (const link of namedFiles) assert.equal(link.target.fsPath, path.join(temp, '.fnote/旅行/index.md'));
    assert.deepEqual(namedFiles.map(link => namedFileText.slice(link.range.start.offset, link.range.end.offset)), ['旅行予定', '旅行予定', '../旅行/index.md']);
    const externalText = '[mybest](https://my-best.com/3185?utm_source=google&utm_medium=cpc&gclid=example)\n[](https://example.com/)';
    const externalLinks = await linkProvider.provideDocumentLinks({ ...linkDocument, getText: () => externalText });
    assert.equal(externalLinks.length, 2);
    assert.deepEqual(externalLinks.map(link => externalText.slice(link.range.start.offset, link.range.end.offset)), ['mybest', 'https://example.com/']);
    assert.equal(externalLinks[0].target.toString(), 'https://my-best.com/3185?utm_source=google&utm_medium=cpc&gclid=example');
    assert.equal(externalLinks[1].target.toString(), 'https://example.com/');
    const fragmentText = '[](#title)\n# Title';
    const fragmentLinks = await linkProvider.provideDocumentLinks({ ...linkDocument, getText: () => fragmentText });
    assert.equal(fragmentLinks.length, 1);
    assert.equal(fragmentLinks[0].target.fsPath, linkDocument.uri.fsPath);
    assert.equal(fragmentLinks[0].target.fragment, 'L2');
    await fs.rm(path.join(temp, ".fnote/旅行"), { recursive: true });
    await fs.unlink(path.join(temp, ".fnote/plain"));
    const run = (name, ...args) => commands.get(`fnote.${name}`)(...args);
    const provider = views.get("fnote.notes").treeDataProvider;
    inputs.push("音楽");
    await run("add");
    const parent = provider.getChildren()[0];
    const labelUpdatesBeforeOpen = labelUpdates.length;
    await run('open', parent.id);
    assert.equal(shown.doc.uri.toString(), uri(path.join(temp, '.fnote/音楽/index.md')).toString(), '通常のファイルURIを維持する');
    assert.equal(labelUpdates.length, labelUpdatesBeforeOpen, '設定済みなら設定を書き直さない');
    workspaceLabelSettings.set('patterns', { '**/route.ts': 'Route', [noteTabPattern]: '${filename}' });
    workspaceLabelSettings.set('enabled', false);
    await run('open', parent.id);
    assert.deepEqual(workspaceLabelSettings.get('patterns'), { '**/route.ts': 'Route', [noteTabPattern]: '${dirname}' }, 'ワークスペースで上書きされている場合も、他のルールを保ってノート名を適用する');
    assert.equal(workspaceLabelSettings.get('enabled'), true);
    assert.equal(labelUpdates.at(-1).target, api.ConfigurationTarget.Workspace);
    workspaceLabelSettings.clear();
    assert.equal(provider.getTreeItem(parent).label, "$(note) 音楽");
    settings.set("untaggedNoteMark", "📝");
    assert.equal(provider.getTreeItem(parent).label, "📝 音楽");
    settings.set("untaggedNoteMark", "");
    assert.equal(provider.getTreeItem(parent).label, "音楽");
    settings.delete("untaggedNoteMark");

    inputs.push("曲");
    await run("addChild", parent);
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "@TODO @2026/09/01",
    );
    await run("refresh");
    let child = provider.getChildren(parent)[0];
    assert.equal(provider.getTreeItem(child).label, "🏷️ 曲");
    const noteTab = {
      input: new api.TabInputText(uri(path.join(temp, ".fnote/音楽/index.md"))),
    };
    const childTab = {
      input: new api.TabInputText(
        uri(path.join(temp, ".fnote/音楽/曲/index.md")),
      ),
      isDirty: true,
    };
    const duplicateTab = { input: new api.TabInputText(noteTab.input.uri) };
    const unrelatedTab = {
      input: new api.TabInputText(uri(path.join(temp, "index.md"))),
    };
    const resultTab = { input: new api.TabInputWebview("fnote.results") };
    const unrelatedWebviewTab = {
      input: new api.TabInputWebview("other.results"),
    };
    api.window.tabGroups.all = [
      { tabs: [noteTab, unrelatedTab, unrelatedWebviewTab] },
      { tabs: [childTab, duplicateTab, resultTab] },
    ];
    await run("closeAllNotes");
    assert.deepEqual(closeCalls[0], {
      tabs: [noteTab, childTab, duplicateTab],
      preserveFocus: true,
    });
    closeResult = false;
    await run("closeAllNotes");
    assert.equal(
      closeCalls.length,
      2,
      "キャンセル時に強制終了や再試行をしない",
    );
    closeResult = true;
    api.window.tabGroups.all = [{ tabs: [unrelatedTab, resultTab] }];
    await run("closeAllNotes");
    assert.equal(closeCalls.length, 2);
    api.window.tabGroups.all = [{ tabs: [unrelatedTab, unrelatedWebviewTab] }];
    await run("closeAllNotes");
    assert.equal(closeCalls.length, 2, "対象がなければ何もしない");
    api.window.tabGroups.all = [];
    settings.set("tagStyles", { TODO: { mark: "🔴" } });
    assert.equal(provider.getTreeItem(child).label, "🔴 曲");
    settings.set("tagStyles", {
      "2026/09": { mark: "$(calendar)" },
      TODO: { mark: "🔴" },
    });
    assert.equal(provider.getTreeItem(child).label, "🔴 曲");
    settings.set("tagStyles", {
      TODO: { mark: "🔴" },
      "2026/09": { mark: "$(calendar)" },
    });
    assert.equal(provider.getTreeItem(child).label, "🔴 曲");
    settings.delete("tagStyles");
    const tagSidebar = views.get("fnote.tags").webviewProvider;
    let tagMessage,
      tagRows = [],
      tagHtml;
    tagSidebar.resolveWebviewView({
      webview: {
        asWebviewUri: (value) => value,
        set html(value) {
          tagHtml = value;
        },
        postMessage: async (message) => {
          if (message.type === "notes") tagRows = message.rows;
        },
        onDidReceiveMessage: (handler) => {
          tagMessage = handler;
          return disposable();
        },
      },
    });
    await tagMessage({ type: "ready" });
    await tagMessage({
      type: "expansionState",
      allCollapsed: true,
      hasBranches: true,
    });
    assert.equal(contexts.get("fnote.tagsAllCollapsed"), true);
    assert.match(tagHtml, /data-tags="true"/);
    assert.doesNotMatch(tagHtml, /id="attachment-hint"/);
    settings.set("tagStyles", [
      { tag: "date", mark: "$(calendar)", markColor: "#ABCDEF" },
    ]);
    await run("refresh");
    for (const id of ["2026", "2026/09", "2026/09/01"]) {
      const row = tagRows.find((row) => row.id === id);
      assert.ok(row.label.startsWith("$(calendar) "));
      assert.deepEqual(row.appearance, {
        mark: "$(calendar)",
        color: "#ABCDEF",
      });
    }
    settings.delete("tagStyles");
    await run("refresh");
    assert.equal(tagRows.find((row) => row.id === "TODO").label, "🏷️ TODO");
    for (const mark of [undefined, "", "   "]) {
      settings.set("tagStyles", [{ tag: "TODO", mark }]);
      await run("refresh");
      assert.equal(tagRows.find((row) => row.id === "TODO").label, "🏷️ TODO");
      assert.equal(provider.getTreeItem(child).label, "🏷️ 曲");
      await run("filter", "TODO");
      assert.match(html, /🏷️ 曲<\/button>/);
    }
    settings.delete("tagStyles");
    await tagMessage({
      type: "drop",
      id: "TODO",
      target: "2026",
      position: "before",
    });
    assert.deepEqual(
      tagRows.filter((row) => !row.parent).map((row) => row.id),
      ["TODO", "2026"],
    );
    assert.deepEqual(
      savedState.get(`tagOrder:file://${path.join(temp, ".fnote")}`),
      ["TODO", "2026"],
    );
    await tagMessage({
      type: "drop",
      id: "TODO",
      target: "2026",
      position: "after",
    });
    assert.deepEqual(
      tagRows.filter((row) => !row.parent).map((row) => row.id),
      ["2026", "TODO"],
    );
    await tagMessage({
      type: "drop",
      id: "TODO",
      target: "2026/09",
      position: "before",
    });
    assert.deepEqual(
      tagRows.filter((row) => !row.parent).map((row) => row.id),
      ["2026", "TODO"],
    );
    await tagMessage({ type: "drop", id: "2026", position: "inside" });
    await run("refresh");
    assert.deepEqual(
      tagRows.filter((row) => !row.parent).map((row) => row.id),
      ["TODO", "2026"],
    );

    assert.equal(
      await fs.readFile(path.join(temp, ".fnote/音楽/index.md"), "utf8"),
      "# 音楽\n\n",
    );
    await run("filter", "2026");
    assert.equal(panelCount, 1);
    assert.match(html, /id="results-find-input"/);
    assert.match(html, /media\/results\.js/);
    assert.match(html, /media\/results\.css/);
    await run("findInResults");
    assert.deepEqual(resultMessages.at(-1), { type: "showFind" });
    assert.match(html, /音楽/);
    assert.match(html, /曲/);
    assert.match(html, /<p>1 note<\/p>/);
    await tagMessage({ type: "open", id: "TODO" });
    assert.deepEqual(panelReveals.at(-1), [undefined, true], "タグ選択後もタグ一覧にフォーカスを残す");
    const tagResultWrites = resultHtmlWrites;
    for (let i = 0; i < 3; i++) await run("refresh");
    await run("filter", "TODO");
    assert.equal(resultHtmlWrites, tagResultWrites, "同じタグ結果の再スキャンや再選択で画面内検索をリセットしない");
    const resultNoteFile = path.join(temp, ".fnote/音楽/曲/index.md");
    const resultNoteText = await fs.readFile(resultNoteFile, "utf8");
    await fs.writeFile(resultNoteFile, `${resultNoteText}\n@TODO 検索結果の更新確認\n`);
    await run("refresh");
    assert.equal(resultHtmlWrites, tagResultWrites + 1, "表示内容の変更は結果画面に反映する");
    assert.match(html, /検索結果の更新確認/);
    await fs.writeFile(resultNoteFile, resultNoteText);
    await run("refresh");
    assert.doesNotMatch(html, /検索結果の更新確認/);
    settings.set("tagHierarchy", { 状態: ["TODO", "WAIT"] });
    await run("refresh");
    assert.equal(tagRows.find((row) => row.id === "TODO").parent, "状態");
    assert.equal(tagRows.find((row) => row.id === "状態").description, "1");
    const todoDisplayTag = displayMessages.findLast(message => message.type === 'displayTags').tags.find(item => item.tag === 'TODO');
    assert.equal(todoDisplayTag.depth, 1, 'Displayのインデントに設定したタグ階層を反映する');
    assert.equal(todoDisplayTag.color, tagRows.find(row => row.id === 'TODO').appearance.color, 'Displayのタグ色をTagsと共通にする');
    assert.equal(todoDisplayTag.mark, tagRows.find(row => row.id === 'TODO').appearance.mark, 'DisplayのタグアイコンをTagsと共通にする');
    await run("filter", "状態");
    assert.match(html, /<p>1 note<\/p>/);
    assert.match(html, /@TODO/);
    settings.delete("tagHierarchy");
    await run("refresh");
    assert.equal(tagRows.find((row) => row.id === "TODO").parent, "");
    // Exercise actual sidebar messages, including file moves and insertion order.
    let sidebarMessage,
      sidebarHtml,
      noteRows = [];
    const sidebar = views.get("fnote.notes").webviewProvider;
    sidebar.resolveWebviewView({
      webview: {
        asWebviewUri: (value) => value,
        set html(value) { sidebarHtml = value; },
        postMessage: async (message) => {
          if (message.type === "notes") noteRows = message.rows;
          if (message.type === "edit") {
            const name = inputs.shift();
            if (name !== undefined) await sidebarMessage({ ...message, name });
          }
        },
        onDidReceiveMessage: (handler) => {
          sidebarMessage = handler;
          return disposable();
        },
      },
    });
    assert.doesNotMatch(sidebarHtml, /attachment-hint|Attach files: hold Shift and drop onto a note\./);
    await sidebarMessage({ type: "ready" });
    const { setup } = require('../test-support/notesWebview');
    const favoriteKey = (root, id = root) => JSON.stringify([root, id]);
    const favoriteRows = () => favoriteSnapshot.filter(row => row.shortcut).map(row => ({ id: row.sourceId, label: row.label }));
    const favoriteReorder = (id, target) => favoriteMessage({ type: 'drop', id: favoriteKey(id), target: target === undefined ? undefined : favoriteKey(target), position: 'before' });
    assert.deepEqual(favoriteRows(), []);
    const notesAllCollapsed = contexts.get('fnote.notesAllCollapsed');
    const tagsAllCollapsed = contexts.get('fnote.tagsAllCollapsed');
    await favoriteMessage({ type: 'expansionState', allCollapsed: false, hasBranches: true });
    assert.equal(contexts.get('fnote.favoriteAllCollapsed'), false);
    assert.equal(contexts.get('fnote.favoriteHasBranches'), true);
    await run('collapseFavorite');
    assert.equal(favoritePostedMessages.at(-1).type, 'collapseAll');
    await favoriteMessage({ type: 'expansionState', allCollapsed: true, hasBranches: true });
    assert.equal(contexts.get('fnote.favoriteAllCollapsed'), true);
    await run('expandFavorite');
    assert.equal(favoritePostedMessages.at(-1).type, 'expandAll');
    await favoriteMessage({ type: 'expansionState', allCollapsed: true, hasBranches: false });
    assert.equal(contexts.get('fnote.favoriteHasBranches'), false);
    assert.equal(contexts.get('fnote.notesAllCollapsed'), notesAllCollapsed);
    assert.equal(contexts.get('fnote.tagsAllCollapsed'), tagsAllCollapsed);
    await sidebarMessage({ type: 'command', command: 'addFavorite', id: child.id });
    await run('addFavorite', parent);
    await run('addFavorite', child);
    assert.deepEqual(favoriteRows().map(row => row.id), [child.id, parent.id], '登録順で表示し、重複を防ぐ');
    const rootStatusPath = path.join(temp, '.fnote/.status');
    const favoriteStateKey = `favorite:file://${path.join(temp, '.fnote')}`;
    const readRootStatus = async () => JSON.parse(await fs.readFile(rootStatusPath, 'utf8'));
    const headingFavoritesPath = path.join(temp, '.fnote/.favorite-headings');
    const readFavoriteIds = async () => {
      const headingEntries = JSON.parse(await fs.readFile(headingFavoritesPath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '[]';
        throw error;
      }));
      const ids = [...(await readRootStatus()).favorite ?? []];
      for (const entry of headingEntries) ids.splice(Math.min(entry.index, ids.length), 0, entry.id);
      return ids;
    };
    const initialRootStatus = await readRootStatus();
    assert.deepEqual(initialRootStatus.favorite, [child.id, parent.id]);
    assert.equal(savedState.get(favoriteStateKey), undefined);
    const noteExpansion = { type: 'expansionState', allCollapsed: true, hasBranches: true, collapsed: [parent.id] };
    const favoriteExpansion = { type: 'expansionState', allCollapsed: false, hasBranches: true,
      collapsed: [favoriteKey(parent.id, child.id)] };
    await Promise.all([sidebarMessage(noteExpansion), favoriteMessage(favoriteExpansion), run('favoriteDown', child)]);
    assert.deepEqual(await readRootStatus(), { ...initialRootStatus, favorite: [parent.id, child.id],
      collapsedNotes: noteExpansion.collapsed, collapsedFavorite: favoriteExpansion.collapsed }, '両ビューの状態とお気に入りの並べ替えを同時に保存する');
    const writesAfterExpansion = rootStatusWrites;
    await Promise.all([sidebarMessage(noteExpansion), favoriteMessage(favoriteExpansion)]);
    assert.equal(rootStatusWrites, writesAfterExpansion, '展開状態が同じ再描画では.statusを再書き込みしない');
    await sidebarMessage({ ...noteExpansion, collapsed: [123] });
    assert.equal(rootStatusWrites, writesAfterExpansion, '不正な展開状態では保存内容を変更しない');
    await sidebarMessage({ ...noteExpansion, collapsed: [] });
    assert.deepEqual((await readRootStatus()).collapsedNotes, [], '全展開も空配列として保存する');
    assert.deepEqual((await readRootStatus()).collapsedFavorite, favoriteExpansion.collapsed, 'ビューごとに独立して保存する');
    await run('favoriteUp', child);
    const notesBeforeFavoriteReorder = noteRows.map(row => ({ id: row.id, parent: row.parent }));
    const childShortcut = favoriteSnapshot.find(row => row.id === favoriteKey(child.id));
    const childInParent = favoriteSnapshot.find(row => row.id === favoriteKey(parent.id, child.id));
    assert.ok(childInParent, '親ノート配下の子ノートも表示する');
    assert.equal(childInParent.parent, favoriteKey(parent.id));
    assert.notEqual(childInParent.id, childShortcut.id, '同じノートを別のツリー内でも独立表示する');
    assert.equal(childInParent.shortcut, false);
    assert.deepEqual(childInParent.appearance, childShortcut.appearance);
    await favoriteMessage({ type: 'open', id: childInParent.id });
    assert.ok(shown.doc.uri.fsPath.endsWith(path.join(child.id, 'index.md')));
    for (const command of ['removeFavorite', 'favoriteUp', 'favoriteDown', 'delete', 'rename', 'addChild']) {
      await favoriteMessage({ type: 'command', command, id: childInParent.id });
    }
    await favoriteMessage({ type: 'drop', id: childInParent.id, target: childShortcut.id, position: 'before' });
    await favoriteMessage({ type: 'drop', id: childShortcut.id, target: childInParent.id, position: 'before' });
    assert.deepEqual((await readRootStatus()).favorite, [child.id, parent.id], '展開された子はお気に入りの操作対象にしない');
    await favoriteReorder(parent.id, child.id);
    assert.deepEqual(favoriteRows().map(row => row.id), [parent.id, child.id]);
    const beforeRefresh = favoriteSnapshot;
    await run('refresh');
    assert.deepEqual(favoriteSnapshot, beforeRefresh);
    await run('favoriteDown', parent);
    assert.deepEqual(favoriteRows().map(row => row.id), [child.id, parent.id]);
    await favoriteReorder(child.id);
    assert.deepEqual(favoriteRows().map(row => row.id), [parent.id, child.id], '空白へのドロップで末尾へ移動する');
    for (const [id, target] of [[child.id, child.id], ['missing', child.id], [parent.id, 'missing']]) await favoriteReorder(id, target);
    await favoriteMessage({ type: 'drop', id: favoriteKey(parent.id), target: 123, position: 'before' });
    assert.deepEqual((await readRootStatus()).favorite, [parent.id, child.id]);
    await favoriteMessage({ type: 'select', id: favoriteKey(child.id) });
    await run('favoriteUp', { webviewId: 'fnote.favorite', webviewSection: 'favorite' });
    assert.deepEqual((await readRootStatus()).favorite, [child.id, parent.id]);
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...initialRootStatus, favorite: [parent.id, child.id] }));
    await run('refresh');
    const previousTagStyles = settings.get('tagStyles');
    settings.set('tagStyles', [{ tag: 'TODO', mark: '$(book)', markColor: '#123456' }]);
    await run('refresh');
    assert.deepEqual(favoriteSnapshot.find(row => row.id === favoriteKey(child.id)).appearance, { mark: '$(book)', color: '#123456' });
    if (previousTagStyles === undefined) settings.delete('tagStyles'); else settings.set('tagStyles', previousTagStyles);
    await favoriteMessage({ type: 'command', command: 'removeFavorite', id: favoriteKey(child.id) });
    assert.deepEqual(favoriteRows().map(row => row.id), [parent.id]);
    await run('removeFavorite', parent);
    assert.deepEqual(favoriteRows(), []);
    assert.deepEqual(noteRows.map(row => ({ id: row.id, parent: row.parent })), notesBeforeFavoriteReorder);
    assert.ok(await fs.stat(path.join(temp, '.fnote', child.id, 'index.md')));
    assert.deepEqual((await readRootStatus()).favorite, []);
    assert.deepEqual((await readRootStatus()).order, initialRootStatus.order);

    await sidebarMessage({
      type: "expansionState",
      allCollapsed: false,
      hasBranches: true,
    });
    assert.equal(contexts.get("fnote.notesAllCollapsed"), false);
    assert.equal(contexts.get("fnote.tagsAllCollapsed"), true);
    await fs.mkdir(path.join(temp, ".fnote/別作業"), { recursive: true });
    await fs.writeFile(path.join(temp, ".fnote/別作業/index.md"), "# 別作業\n\n@TODO\n");
    await run("refresh");
    assert.equal(tagRows.find((row) => row.id === "TODO").description, "2");
    await run("archive", child);
    assert.equal(tagRows.find((row) => row.id === "TODO").description, "2", 'タグ件数にはアーカイブ済みノートも含める');
    await run("archive", child);
    assert.equal(tagRows.find((row) => row.id === "TODO").description, "2");
    await fs.rm(path.join(temp, ".fnote/別作業"), { recursive: true });
    await run("refresh");
    await run("archive", parent);
    assert.equal(contexts.get("fnote.noteArchived"), true);
    assert.equal(noteRows.find((row) => row.id === "音楽").archived, true);
    assert.deepEqual(noteRows.find((row) => row.id === "音楽").appearance, { mark: "$(archive)", color: "#808080" });
    assert.deepEqual(noteRows.find((row) => row.id === "音楽/曲").appearance, { mark: "$(archive)", color: "#808080" });
    const archiveTestFile = path.join(temp, '.fnote/音楽/曲/index.md');
    const archiveTestText = await fs.readFile(archiveTestFile, 'utf8');
    await fs.appendFile(archiveTestFile, '\n## Archive visibility\n');
    await run('refresh');
    await run('addFavorite', parent);
    assert.deepEqual(favoriteSnapshot.find(row => row.sourceId === parent.id).appearance, { mark: '$(archive)', color: '#808080' });
    assert.deepEqual(favoriteSnapshot.find(row => row.sourceId === child.id).appearance, { mark: '$(archive)', color: '#808080' });
    const archivedHeading = noteRows.find(row => row.noteId === child.id);
    assert.ok(archivedHeading);
    await sidebarMessage({ type: 'command', command: 'addFavorite', id: archivedHeading.id });
    const archivedFavoriteRows = favoriteSnapshot;
    const archivedFavoriteIds = (await readRootStatus()).favorite;
    await favoriteMessage({ type: 'select', id: favoriteKey(parent.id) });
    await displayMessage({ type: 'showArchived', value: false });
    assert.equal(contexts.get('fnote.showArchived'), false);
    assert.deepEqual(favoriteSnapshot, [], '共通チェックボックスでアーカイブ済みノートと登録済み見出しを非表示にする');
    assert.ok(!noteRows.some(row => row.id === parent.id), 'Listにも同時に反映する');
    assert.equal(views.get('fnote.favorite').webviewProvider.selectedFavoriteId, undefined, '非表示のお気に入りの選択を解除する');
    assert.deepEqual((await readRootStatus()).favorite, archivedFavoriteIds, '非表示でもお気に入り登録を保持する');
    await run('refresh');
    assert.deepEqual(favoriteSnapshot, [], '再スキャンしても非表示を維持する');
    await displayMessage({ type: 'showArchived', value: true });
    assert.deepEqual(favoriteSnapshot, archivedFavoriteRows, 'チェックを戻すとノート・見出し・並び順を復元する');
    await run('removeFavorite', { id: archivedHeading.favoriteId });
    await run('removeFavorite', parent);
    await fs.writeFile(archiveTestFile, archiveTestText);
    await run('refresh');
    assert.equal(JSON.parse(await fs.readFile(path.join(temp, ".fnote/音楽/.status"), "utf8")).archived, true);
    assert.equal(JSON.parse(await fs.readFile(path.join(temp, ".fnote/音楽/曲/.status"), "utf8")).archived, true);
    assert.equal(tagRows.find(row => row.id === 'TODO').description, '1', 'アーカイブ済みノートだけのタグも一覧に残す');
    const archivedRows = noteRows;
    const archiveStatus = await fs.readFile(path.join(temp, '.fnote/音楽/.status'), 'utf8');
    await sidebarMessage({ type: 'select', id: parent.id });
    await run('toggleShowArchivedChecked');
    assert.equal(contexts.get('fnote.showArchived'), false);
    assert.deepEqual(displayMessages.at(-1), { type: 'showArchived', value: false }, 'コマンド操作も共通チェックボックスに反映する');
    assert.equal((await readRootStatus()).showArchived, false);
    assert.ok(noteRows.every(row => row.id !== parent.id && !row.id.startsWith(`${parent.id}/`) && row.noteId !== parent.id));
    assert.deepEqual(sidebar.selection, [], '非表示のノートを操作対象に残さない');
    const archivedTags = tagRows;
    await tagMessage({ type: 'open', id: 'TODO' });
    assert.match(html, /<p>1 note<\/p>/);
    assert.match(html, /data-id="音楽" class="ancestor"/);
    assert.match(html, /data-id="音楽\/曲" class="match"/);
    assert.match(html, /codicon-archive/, 'タグ結果にもアーカイブアイコンを表示する');
    await receiveMessage({ id: child.id });
    assert.equal(shown.doc.uri.fsPath, path.join(temp, '.fnote/音楽/曲/index.md'), 'タグ結果からアーカイブ済みノートを開ける');
    assert.deepEqual(sidebar.selection, [], 'タグ結果から開いてもListの非表示設定を維持する');
    await tagMessage({ type: 'open', id: '2026/09/01' });
    assert.match(html, /data-id="音楽\/曲" class="match"/);
    await receiveMessage({ type: 'toggleDateTagSort' });
    assert.match(html, /class="timeline-row"/);
    assert.match(html, /data-id="音楽\/曲" class="match"/, '時間順の結果にもアーカイブ済みノートを表示する');
    await receiveMessage({ type: 'toggleDateTagSort' });
    configurationChanged({ affectsConfiguration: key => key === 'fnote.dateTagSort' });
    await tagMessage({ type: 'open', id: 'TODO' });
    const archivedResults = html;
    assert.equal(await fs.readFile(path.join(temp, '.fnote/音楽/.status'), 'utf8'), archiveStatus, '表示切替でアーカイブ状態を変更しない');
    await run('open', parent.id);
    assert.deepEqual(sidebar.selection, [], 'キーワード検索などから非表示ノートを開いても一覧では選択しない');
    await run('refresh');
    assert.ok(!noteRows.some(row => row.id === parent.id), '再スキャン後も非表示を維持する');
    assert.deepEqual(tagRows, archivedTags);
    assert.equal(html, archivedResults, '再スキャン後もアーカイブ済みノートのタグ結果を維持する');
    await run('toggleShowArchived');
    assert.equal(contexts.get('fnote.showArchived'), true);
    assert.equal((await readRootStatus()).showArchived, true);
    assert.deepEqual(noteRows, archivedRows, '表示に戻すとノート・見出し・添付と元の階層を復元する');
    assert.deepEqual(tagRows, archivedTags, 'Listの表示切替でタグ一覧や件数を変更しない');
    assert.equal(html, archivedResults, 'Listの表示切替でタグ結果を変更しない');
    await Promise.all([run('toggleShowArchived'), run('toggleShowArchivedChecked')]);
    assert.equal(contexts.get('fnote.showArchived'), true, '連続クリックを順に適用する');
    assert.equal((await readRootStatus()).showArchived, true);
    settings.set("archiveMark", "$(box)");
    settings.set("archiveColor", "#123456");
    await run("refresh");
    assert.deepEqual(noteRows.find((row) => row.id === "音楽").appearance, { mark: "$(box)", color: "#123456" });
    await run("archive", child);
    assert.equal(noteRows.find((row) => row.id === "音楽/曲").archived, false);
    assert.deepEqual(noteRows.find((row) => row.id === "音楽").appearance, { mark: "$(box)", color: "#123456" });
    assert.notDeepEqual(noteRows.find((row) => row.id === "音楽/曲").appearance, { mark: "$(box)", color: "#123456" });
    assert.equal(JSON.parse(await fs.readFile(path.join(temp, ".fnote/音楽/.status"), "utf8")).archived, true);
    assert.equal(JSON.parse(await fs.readFile(path.join(temp, ".fnote/音楽/曲/.status"), "utf8")).archived, false);
    assert.ok(tagRows.some((row) => row.id === "TODO"));
    assert.equal(tagRows.find((row) => row.id === "TODO").description, "1");
    await run('addFavorite', parent);
    const favoriteBeforeHiding = favoriteSnapshot;
    await run('addFavorite', child);
    await run('toggleShowArchived');
    assert.ok(!noteRows.some(row => row.id === parent.id));
    assert.equal(noteRows.find(row => row.id === child.id).parent, '', '非表示の親の下にある未アーカイブの子も表示する');
    assert.deepEqual(favoriteRows().map(row => row.id), [child.id], 'Favoriteもアーカイブ済みの親を非表示にし、未アーカイブの登録は残す');
    assert.ok(favoriteSnapshot.every(row => !row.archived));
    assert.equal(tagRows.find(row => row.id === 'TODO').description, '1');
    await run('toggleShowArchivedChecked');
    assert.equal(noteRows.find(row => row.id === child.id).parent, parent.id);
    await run('removeFavorite', child);
    assert.deepEqual(favoriteSnapshot, favoriteBeforeHiding, '再表示後もお気に入りの内容を維持する');
    await run('removeFavorite', parent);
    await run("archive", child);
    assert.deepEqual(noteRows.find((row) => row.id === "音楽/曲").appearance, { mark: "$(box)", color: "#123456" });
    assert.equal(tagRows.some((row) => row.id === "TODO"), true);
    settings.delete("archiveMark");
    settings.delete("archiveColor");
    settings.set("tagStyles", [
      { tag: "HIGH", mark: "$(flag)", markColor: "#123456" },
      { tag: "LOW", mark: "$(check)", markColor: "#654321" },
    ]);
    await sidebarMessage({ type: "select", id: "音楽" });
    await run("archive", parent);
    assert.equal(contexts.get("fnote.noteArchived"), false);
    assert.ok(tagRows.some((row) => row.id === "TODO"));
    await run("archive", child);
    assert.equal(contexts.get("fnote.noteArchived"), false);
    assert.equal(tagRows.some((row) => row.id === "TODO"), true);
    await run("archive", child);
    assert.equal(tagRows.some((row) => row.id === "TODO"), true);
    const outlineText =
      "# 音楽\r\n## 節 🎵 @HIGH\r\n#### 小節 `code` ### @LOW\r\n```md\r\n## 非表示\r\n```\r\n## 節 🎵\r\n# 別タイトル\r\n###### 末尾 @LOW";
    await fs.writeFile(path.join(temp, ".fnote/音楽/資料.txt"), "attachment");
    await fs.mkdir(path.join(temp, ".fnote/音楽/assets"), { recursive: true });
    await fs.writeFile(path.join(temp, ".fnote/音楽/assets/preview.png"), "image");
    await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"), outlineText);
    await run("refresh");
    const attachmentRows = noteRows.filter((row) => row.attachment);
    assert.deepEqual(attachmentRows.map((row) => row.id).sort(), ["音楽/assets", "音楽/assets/preview.png", "音楽/資料.txt"]);
    assert.deepEqual(attachmentRows.find((row) => row.id === "音楽/資料.txt").appearance, { mark: "$(attach)", color: undefined });
    await fs.writeFile(path.join(temp, ".fnote/音楽/move-test.txt"), "move me");
    await run("refresh");
    await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"), `${outlineText}\n[](move-test.txt)`);
    await sidebarMessage({ type: "drop", id: "音楽/move-test.txt", target: "音楽/assets", position: "inside" });
    assert.equal(await fs.readFile(path.join(temp, ".fnote/音楽/assets/move-test.txt"), "utf8"), "move me");
    assert.equal(await fs.stat(path.join(temp, ".fnote/音楽/move-test.txt")).catch(() => undefined), undefined);
    assert.match(await fs.readFile(path.join(temp, ".fnote/音楽/index.md"), "utf8"), /\[\]\(assets\/move-test\.txt\)/);
    await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"), outlineText);
    await sidebarMessage({ type: "openAttachment", id: "音楽/move-test.txt" });
    assert.equal(openedAttachments.at(-1), undefined);
    await sidebarMessage({ type: "openAttachment", id: "音楽/assets/move-test.txt" });
    assert.equal(openedAttachments.at(-1).name, "vscode.open");
    assert.equal(openedAttachments.at(-1).uri.fsPath, path.join(temp, ".fnote/音楽/assets/move-test.txt"));
    await sidebarMessage({ type: "command", id: "音楽/assets/preview.png", command: "deleteAttachment" });
    assert.equal(await fs.stat(path.join(temp, ".fnote/音楽/assets/preview.png")).catch(() => undefined), undefined);
    await fs.writeFile(path.join(temp, "external.txt"), "external");
    attachmentSources.push([uri(path.join(temp, "external.txt"))]);
    await run("addAttachment", parent);
    assert.equal(await fs.readFile(path.join(temp, ".fnote/音楽/external.txt"), "utf8"), "external");
    const dropEdit = await dropProvider.provideDocumentDropEdits(
      { uri: uri(path.join(temp, ".fnote/音楽/index.md")) },
      {},
      new Map([[
        "files",
        { asFile: () => ({ name: "dropped.txt", data: async () => Buffer.from("dropped") }) },
      ]]),
      {},
    );
    assert.equal(dropEdit.insertText, "[](dropped.txt)");
    await api.workspace.applyEdit(dropEdit.additionalEdit);
    assert.equal(await fs.readFile(path.join(temp, ".fnote/音楽/dropped.txt"), "utf8"), "dropped");
    // The browser sends bytes, not File.path, for OS drops into a webview.
    await sidebarMessage({ type: 'attachmentDrop', id: '音楽', files: [
      { name: 'browser/data.bin', data: [0, 255, 128, 1] },
      { name: 'browser', directory: true },
      { name: 'browser/empty', directory: true },
    ] });
    assert.deepEqual(await fs.readFile(path.join(temp, '.fnote/音楽/browser/data.bin')), Buffer.from([0, 255, 128, 1]));
    assert.ok((await fs.stat(path.join(temp, '.fnote/音楽/browser/empty'))).isDirectory());
    assert.ok(noteRows.some(row => row.id === '音楽/browser/data.bin' && row.attachment));
    await sidebarMessage({ type: 'attachmentDrop', id: '音楽', files: [{ name: '../escape.txt', data: [1] }] });
    assert.match(errors.pop(), /Invalid dropped attachment/);
    await sidebarMessage({ type: 'attachmentDrop', id: '音楽', files: [{ name: 'index.md', data: [1] }] });
    assert.match(errors.pop(), /Invalid dropped attachment/);
    await sidebarMessage({ type: 'attachmentDrop', id: '音楽', files: [{ name: 'browser/data.bin', data: [1] }] });
    assert.match(errors.pop(), /already exists/);
    assert.deepEqual(await fs.readFile(path.join(temp, '.fnote/音楽/browser/data.bin')), Buffer.from([0, 255, 128, 1]));
    // A file URI must not cause a copy while VS Code is still gathering drop choices.
    const deferred = await dropProvider.provideDocumentDropEdits(
      { uri: uri(path.join(temp, '.fnote/音楽/index.md')) }, {}, new Map([['image/png', {
        asFile: () => ({ name: '旅行(3.png', uri: uri(path.join(temp, 'external.txt')), data: async () => Buffer.from([0, 255, 42]) }),
      }]]), { isCancellationRequested: false });
    assert.equal(await fs.stat(path.join(temp, '.fnote/音楽/旅行(3.png')).catch(() => undefined), undefined);
    assert.equal(deferred.insertText, '[](%E6%97%85%E8%A1%8C%283.png)');
    await api.workspace.applyEdit(deferred.additionalEdit);
    assert.deepEqual(await fs.readFile(path.join(temp, '.fnote/音楽/旅行(3.png')), Buffer.from([0, 255, 42]));
    const cancelled = await dropProvider.provideDocumentDropEdits(
      { uri: uri(path.join(temp, '.fnote/音楽/index.md')) }, {}, new Map([['files', {
        asFile: () => ({ name: 'cancelled.txt', data: async () => { throw new Error('must not read'); } }),
      }]]), { isCancellationRequested: true });
    assert.equal(cancelled, undefined);
    const outline = noteRows.filter((row) => row.noteId === "音楽");
    assert.deepEqual(outline[0].appearance, { mark: "$(flag)", color: "#123456" });
    assert.deepEqual(outline[0].collapsedAppearance, { mark: "$(flag)", color: "#123456" });
    assert.deepEqual(outline[1].appearance, { mark: "$(check)", color: "#654321" });
    assert.equal(outline[2].appearance, undefined);
    assert.equal(outline[3].appearance, undefined);
    assert.deepEqual(outline[4].appearance, { mark: "$(check)", color: "#654321" });
    assert.deepEqual(outline[0].outlineMark, { mark: "#", color: "#808080" });
    assert.deepEqual(
      outline.map((row) => row.label),
      ["節 🎵 @HIGH", "小節 `code` ### @LOW", "節 🎵", "別タイトル", "末尾 @LOW"],
    );
    assert.deepEqual(
      outline.map((row) => row.parent),
      ["音楽", outline[0].id, "音楽", "音楽", outline[3].id],
    );
    assert.notEqual(outline[0].id, outline[2].id);
    await run('addFavorite', parent);
    await run('addFavorite', child);
    assert.equal(favoriteSnapshot.some(row => row.attachment), false, 'お気に入りには添付ファイルを表示しない');
    for (const source of noteRows.filter(row => !row.attachment && (row.id === parent.id || row.parent === parent.id || row.noteId === parent.id))) {
      const row = favoriteSnapshot.find(row => row.id === favoriteKey(parent.id, source.id));
      assert.ok(row);
      assert.equal(row.label, source.label);
      assert.deepEqual(row.appearance, source.appearance);
      assert.deepEqual(row.collapsedAppearance, source.collapsedAppearance);
      assert.deepEqual(row.outlineMark, source.outlineMark);
    }
    assert.equal(favoriteSnapshot.find(row => row.id === favoriteKey(parent.id, outline[1].id)).parent, favoriteKey(parent.id, outline[0].id));
    await favoriteMessage({ type: 'open', id: favoriteKey(parent.id, outline[1].id) });
    assert.equal(shown.options.selection.start.offset, outlineText.indexOf('#### 小節'));
    await sidebarMessage({ type: "open", id: outline[1].id });
    assert.equal(
      shown.options.selection.start.offset,
      outlineText.indexOf("#### 小節"),
    );
    settings.set("headingMark", "$(symbol-number)");
    settings.set("headingMarkColor", "#123456");
    await run("refresh");
    assert.deepEqual(noteRows.find((row) => row.noteId === "音楽").outlineMark, { mark: "$(symbol-number)", color: "#123456" });
    assert.deepEqual(favoriteSnapshot.find(row => row.sourceId === outline[0].id).outlineMark, { mark: '$(symbol-number)', color: '#123456' });
    await run('removeFavorite', parent);
    await run('removeFavorite', child);
    // Register headings of every Markdown level independently of their note.
    const headingNoteId = '見出しのお気に入り';
    const headingFile = path.join(temp, '.fnote', headingNoteId, 'index.md');
    const headingText = '# 見出しのお気に入り\r\n# 大見出し\r\n## 二\r\n### 三\r\n#### 四\r\n##### 五\r\n###### 六\r\n## 同名\r\n## 同名\r\n```md\r\n## コード内\r\n```\r\n';
    await fs.mkdir(path.dirname(headingFile));
    await fs.writeFile(headingFile, headingText);
    await run('refresh');
    const headingRows = noteRows.filter(row => row.noteId === headingNoteId);
    assert.deepEqual(headingRows.map(row => row.label), ['大見出し', '二', '三', '四', '五', '六', '同名', '同名']);
    const headingIds = headingRows.map(row => row.favoriteId);
    // Migrate heading references written by the first v0.1.13 implementation.
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...await readRootStatus(), favorite: [headingIds[0]] }));
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), [headingIds[0]]);
    assert.deepEqual((await readRootStatus()).favorite, []);
    assert.deepEqual(JSON.parse(await fs.readFile(headingFavoritesPath, 'utf8')), [{ id: headingIds[0], index: 0 }]);
    for (const row of headingRows) await sidebarMessage({ type: 'command', command: 'addFavorite', id: row.id });
    await sidebarMessage({ type: 'select', id: headingRows[0].id });
    await run('addFavorite', { webviewId: 'fnote.notes', webviewSection: 'outline' });
    assert.deepEqual(await readFavoriteIds(), headingIds, '全レベルを登録し、同名見出しを区別して重複を防ぐ');
    assert.deepEqual((await readRootStatus()).favorite, [], '旧版が読み書きする.statusには見出しIDを保存しない');
    assert.deepEqual(favoriteSnapshot.filter(row => row.shortcut).map(row => row.label), headingRows.map(row => row.label));
    await run('addFavorite', parent);
    const notesWithHeadings = noteRows;
    const favoritesWithHeadings = favoriteSnapshot;
    const savedHeadingFavoriteIds = await readFavoriteIds();
    const tagsWithHeadings = tagRows;
    await favoriteMessage({ type: 'select', id: favoriteSnapshot.find(row => row.favoriteId === headingIds[0]).id });
    await displayMessage({ type: 'showHeadings', value: false });
    assert.equal((await readRootStatus()).showHeadings, false);
    assert.deepEqual(noteRows, notesWithHeadings.filter(row => !row.noteId), '見出しだけを非表示にし、ノートと添付ファイルを維持する');
    assert.deepEqual(favoriteSnapshot, favoritesWithHeadings.filter(row => !row.noteId), 'Favoriteでも展開内の見出しと直接登録した見出しを非表示にする');
    assert.equal(views.get('fnote.favorite').webviewProvider.selectedFavoriteId, undefined, '非表示の見出しのお気に入りを選択に残さない');
    assert.deepEqual(sidebar.selection, [], '非表示の見出しをListの操作対象に残さない');
    assert.deepEqual(await readFavoriteIds(), savedHeadingFavoriteIds, '非表示でも見出しのお気に入り登録と順序を保持する');
    assert.deepEqual(tagRows, tagsWithHeadings, '見出し表示はタグ一覧や件数に影響しない');
    await run('refresh');
    assert.ok(noteRows.every(row => !row.noteId));
    assert.ok(favoriteSnapshot.every(row => !row.noteId));
    await displayMessage({ type: 'showArchived', value: false });
    await displayMessage({ type: 'showArchived', value: true });
    assert.equal((await readRootStatus()).showHeadings, false, 'アーカイブ表示とは独立して設定を保存する');
    assert.ok(noteRows.every(row => !row.noteId));
    await displayMessage({ type: 'showHeadings', value: true });
    assert.deepEqual(noteRows, notesWithHeadings, '再表示すると元の見出し階層を復元する');
    assert.deepEqual(favoriteSnapshot, favoritesWithHeadings, '再表示すると見出しのお気に入りと順序を復元する');
    await run('removeFavorite', parent);
    // Display tag filtering changes only the two note views and preserves registrations.
    const displayStylesBefore = settings.get('tagStyles');
    const displayStyles = Array.isArray(displayStylesBefore) ? displayStylesBefore
      : Object.entries(displayStylesBefore ?? {}).map(([tag, style]) => ({ tag, ...style }));
    settings.set('tagStyles', [...displayStyles, { tag: 'DISPLAY_HIDDEN', excludeFromNoteMark: true }]);
    const displayRoot = '表示フィルター';
    const displaySelected = `${displayRoot}/選択`;
    const displayOther = `${displayRoot}/非選択`;
    const displayExcluded = '表示対象外';
    const displayUntagged = '表示タグなし';
    const displayNew = `${displayRoot}/新規`;
    const displayFixtures = [
      [displayRoot, '# 表示フィルター\n'],
      [displaySelected, '# 選択\n@DISPLAY_A @DISPLAY_B\n## 見出し\n本文\n'],
      [displayOther, '# 非選択\n@DISPLAY_B\n'],
      [displayExcluded, '# 表示対象外\n@DISPLAY_HIDDEN/子\n'],
      [displayUntagged, '# 表示タグなし\n'],
    ];
    for (const [id, text] of displayFixtures) {
      await fs.mkdir(path.join(temp, '.fnote', id), { recursive: true });
      await fs.writeFile(path.join(temp, '.fnote', id, 'index.md'), text);
    }
    await fs.writeFile(path.join(temp, '.fnote', displaySelected, 'attachment.txt'), '添付');
    await run('refresh');
    await run('addFavorite', { id: displayRoot });
    await run('addFavorite', { id: displayExcluded });
    const displayOriginalNotes = noteRows;
    const displayOriginalFavorites = favoriteSnapshot;
    const displayOriginalIds = await readFavoriteIds();
    const displayOriginalTags = tagRows;
    const displayState = () => displayMessages.findLast(message => message.type === 'displayTags');
    assert.ok(displayState().tags.some(item => item.tag === 'DISPLAY_A' && item.checked));
    assert.ok(!displayState().tags.some(item => item.tag === 'DISPLAY_HIDDEN/子'));
    await sidebarMessage({ type: 'select', id: displaySelected });
    await favoriteMessage({ type: 'select', id: favoriteKey(displayRoot) });
    await displayMessage({ type: 'displayAllTags', value: false });
    assert.equal(displayView.description, '●', 'タグを非表示にするとDisplayタイトル横に丸印を付ける');
    assert.deepEqual(noteRows, [], 'すべて解除するとListを空にする');
    assert.deepEqual(favoriteSnapshot, [], 'すべて解除するとFavoriteも空にする');
    assert.deepEqual(sidebar.selection, []);
    assert.equal(views.get('fnote.favorite').webviewProvider.selectedFavoriteId, undefined);
    assert.deepEqual(await readFavoriteIds(), displayOriginalIds, 'フィルターでお気に入り登録を削除しない');
    assert.ok(displayState().tags.every(item => !item.checked));
    assert.equal(displayState().showUntagged, false);
    const beforeInvalidFilter = rootStatusWrites;
    await displayMessage({ type: 'displayTag', tag: 'DISPLAY_HIDDEN/子', value: true });
    await displayMessage({ type: 'displayTag', tag: 'DISPLAY_A', value: 'true' });
    assert.equal(rootStatusWrites, beforeInvalidFilter, '対象外タグと不正なメッセージを保存しない');
    await displayMessage({ type: 'displayTag', tag: 'DISPLAY_A', value: true });
    assert.deepEqual(noteRows.filter(row => !row.noteId && !row.attachment).map(row => row.id), [displayRoot, displaySelected]);
    assert.deepEqual(favoriteSnapshot.filter(row => !row.noteId).map(row => row.sourceId), [displayRoot, displaySelected]);
    assert.ok(noteRows.some(row => row.noteId === displaySelected), '一致するノートの見出しを残す');
    assert.ok(noteRows.some(row => row.id === `${displaySelected}/attachment.txt`), '一致するノートの添付を残す');
    assert.deepEqual(tagRows, displayOriginalTags, 'Tagsの一覧と件数に影響しない');
    await run('refresh');
    assert.ok(!noteRows.some(row => row.id === displayOther), '再スキャン後も絞り込みを維持する');
    await run('open', displayOther);
    assert.deepEqual(sidebar.selection, [], '非表示ノートを開いてもListでは選択しない');
    await displayMessage({ type: 'displayTag', tag: 'DISPLAY_B', value: true });
    assert.ok(noteRows.some(row => row.id === displayOther), '選択タグのORで表示する');
    await displayMessage({ type: 'displayTag', tag: 'DISPLAY_B', value: false });
    await displayMessage({ type: 'displayUntagged', value: true });
    assert.ok(noteRows.some(row => row.id === displayUntagged));
    assert.ok(noteRows.some(row => row.id === displayExcluded), '対象外のタグだけを持つノートもタグなしで切り替える');
    await displayMessage({ type: 'displayUntagged', value: false });
    await fs.mkdir(path.join(temp, '.fnote', displayNew));
    await fs.writeFile(path.join(temp, '.fnote', displayNew, 'index.md'), '# 新規\n@DISPLAY_NEW\n');
    await run('refresh');
    assert.ok(displayState().tags.some(item => item.tag === 'DISPLAY_NEW' && !item.checked), '絞り込み中に追加されたタグは未選択にする');
    assert.ok(!noteRows.some(row => row.id === displayNew));
    await fs.writeFile(path.join(temp, '.fnote', displaySelected, 'index.md'), '# 選択\n@DISPLAY_NEW\n');
    await run('refresh');
    assert.ok(!displayState().tags.some(item => item.tag === 'DISPLAY_A'));
    await fs.writeFile(path.join(temp, '.fnote', displaySelected, 'index.md'), displayFixtures[1][1]);
    await run('refresh');
    assert.ok(displayState().tags.some(item => item.tag === 'DISPLAY_A' && item.checked), '一時的に消えたタグが戻ると保存した選択を復元する');
    failDisplayWrite = true;
    await displayMessage({ type: 'displayTag', tag: 'DISPLAY_A', value: false });
    assert.match(errors.pop(), /Display settings write failed/);
    assert.ok(displayState().tags.some(item => item.tag === 'DISPLAY_A' && item.checked), '保存失敗時はチェックを復元する');
    assert.ok(noteRows.some(row => row.id === displaySelected));
    await Promise.all([
      displayMessage({ type: 'displayTag', tag: 'DISPLAY_A', value: false }),
      displayMessage({ type: 'displayTag', tag: 'DISPLAY_B', value: true }),
    ]);
    assert.deepEqual((await readRootStatus()).displayTags, ['DISPLAY_B'], '連続操作でも選択を失わない');
    await displayMessage({ type: 'displayAllTags', value: true });
    assert.equal(displayView.description, undefined, '全表示に戻すと丸印を消す');
    assert.ok(displayState().tags.every(item => item.checked));
    assert.equal(displayState().showUntagged, true);
    assert.equal((await readRootStatus()).displayTags, undefined, '全選択では将来の新規タグも表示する');
    settings.set('tagStyles', [...displayStyles, { tag: 'DISPLAY_HIDDEN', excludeFromNoteMark: false }]);
    await run('refresh');
    assert.ok(displayState().tags.some(item => item.tag === 'DISPLAY_HIDDEN/子' && item.checked), '除外設定の変更で候補を更新する');
    settings.set('tagStyles', [...displayStyles, { tag: 'DISPLAY_HIDDEN', excludeFromNoteMark: true }]);
    await run('refresh');
    assert.ok(!displayState().tags.some(item => item.tag === 'DISPLAY_HIDDEN/子'));
    await fs.rm(path.join(temp, '.fnote', displayNew), { recursive: true });
    await run('refresh');
    assert.deepEqual(noteRows, displayOriginalNotes, '全選択でノートと階層を復元する');
    assert.deepEqual(favoriteSnapshot, displayOriginalFavorites, '全選択でお気に入りと順序を復元する');
    await run('removeFavorite', { id: displayRoot });
    await run('removeFavorite', { id: displayExcluded });
    for (const id of [displayRoot, displayExcluded, displayUntagged]) await fs.rm(path.join(temp, '.fnote', id), { recursive: true });
    if (displayStylesBefore === undefined) settings.delete('tagStyles'); else settings.set('tagStyles', displayStylesBefore);
    await run('refresh');
    // v0.1.12 in another window keeps only note IDs in the shared .status.
    // Its watcher runs immediately after a favorite is added in the new host.
    const legacyStatus = await readRootStatus();
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...legacyStatus,
      favorite: legacyStatus.favorite.filter(id => provider.getChildren().some(note => note.id === id)) }));
    await run('refresh');
    assert.deepEqual(favoriteSnapshot.filter(row => row.shortcut).map(row => row.label), headingRows.map(row => row.label),
      '旧版が同じ保存先を再スキャンしても見出しのお気に入りは消えない');
    await run('addFavorite', parent);
    const parentFavorite = favoriteSnapshot.find(row => row.shortcut && row.sourceId === parent.id);
    const headingFavorite = favoriteSnapshot.find(row => row.shortcut && row.favoriteId === headingIds[0]);
    await favoriteMessage({ type: 'drop', id: parentFavorite.id, target: headingFavorite.id, position: 'before' });
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), [parent.id, ...headingIds], 'ノートと見出しを混ぜた表示順を保存する');
    assert.deepEqual((await readRootStatus()).favorite, [parent.id]);
    // A legacy host can still add and remove note favorites without losing headings.
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...await readRootStatus(), favorite: [] }));
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), headingIds);
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...await readRootStatus(), favorite: [child.id] }));
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), [...headingIds, child.id]);
    await run('removeFavorite', child);
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), headingIds);
    const secondSection = favoriteSnapshot.find(row => row.shortcut && row.favoriteId === headingIds[1]);
    const sectionRows = favoriteSnapshot.filter(row => JSON.parse(row.id)[0] === headingIds[1]);
    assert.deepEqual(sectionRows.map(row => row.label), ['二', '三', '四', '五', '六']);
    assert.equal(sectionRows[1].parent, secondSection.id);
    for (const row of favoriteSnapshot.filter(row => row.shortcut)) {
      await favoriteMessage({ type: 'open', id: row.id });
      assert.equal(shown.options.selection.start.offset, row.offset);
      assert.ok(shown.doc.uri.fsPath.endsWith(path.join(headingNoteId, 'index.md')));
    }
    await favoriteMessage({ type: 'select', id: secondSection.id });
    await run('favoriteUp', { webviewId: 'fnote.favorite', webviewSection: 'favorite' });
    assert.deepEqual((await readFavoriteIds()).slice(0, 2), [headingIds[1], headingIds[0]]);
    const firstSection = favoriteSnapshot.find(row => row.shortcut && row.favoriteId === headingIds[0]);
    await favoriteMessage({ type: 'drop', id: secondSection.id, target: firstSection.id, position: 'before' });
    await favoriteMessage({ type: 'drop', id: secondSection.id, position: 'before' });
    assert.equal((await readFavoriteIds()).at(-1), headingIds[1]);
    // Body edits move offsets without changing the saved heading references.
    const shiftedText = headingText.replace('# 大見出し', '追記した本文\r\n# 大見出し');
    await fs.writeFile(headingFile, shiftedText);
    await run('refresh');
    assert.equal((await readFavoriteIds()).length, headingIds.length);
    const shiftedSection = favoriteSnapshot.find(row => row.shortcut && row.favoriteId === headingIds[1]);
    await favoriteMessage({ type: 'open', id: shiftedSection.id });
    assert.equal(shown.options.selection.start.offset, shiftedText.indexOf('## 二'));
    // Renaming Markdown headings updates the saved shortcuts in place.
    const renamedHeadingText = shiftedText.replace('# 大見出し', '# 大見出しの変更後')
      .replace('## 二', '## 二の変更後').replace('### 三', '### 三の変更後')
      .replace('#### 四', '#### 四の変更後').replace('##### 五', '##### 五の変更後')
      .replace('###### 六', '###### 六の変更後').replace('## 同名', '## 同名の変更後');
    const headingDocument = { uri: uri(headingFile), getText: () => renamedHeadingText };
    documents.push(headingDocument);
    const beforeHeadingRename = await readFavoriteIds();
    failHeadingWrite = true;
    await run('refresh');
    assert.match(errors.pop(), /Heading favorites write failed/);
    assert.deepEqual(await readFavoriteIds(), beforeHeadingRename, '保存失敗時に登録を失わない');
    await run('refresh');
    assert.deepEqual(favoriteSnapshot.filter(row => row.shortcut).map(row => row.label),
      ['大見出しの変更後', '三の変更後', '四の変更後', '五の変更後', '六の変更後', '同名の変更後', '同名', '二の変更後'],
      '全レベルの改名後も登録と並べ替え順を維持し、同名見出しを区別する');
    for (const row of favoriteSnapshot.filter(row => row.shortcut)) {
      await favoriteMessage({ type: 'open', id: row.id });
      const targetLine = [...renamedHeadingText.matchAll(/^#{1,6} (.*)$/gm)].find(match => match[1].trim() === row.label);
      assert.equal(shown.options.selection.start.offset, targetLine.index);
    }
    await fs.writeFile(headingFile, renamedHeadingText);
    documents.splice(documents.indexOf(headingDocument), 1);
    const savedHeadingIds = await readFavoriteIds();
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), savedHeadingIds, '編集中の改名を保存しても登録が変わらない');
    await fs.writeFile(headingFile, shiftedText);
    await run('refresh');
    assert.equal((await readFavoriteIds()).length, headingIds.length, '改名を戻しても登録を維持する');
    // Renaming and moving the containing note also relocates heading shortcuts.
    inputs.push('見出しの改名後');
    await run('rename', provider.getChildren().find(note => note.id === headingNoteId));
    picks.push({ id: parent.id });
    await run('move', provider.getChildren().find(note => note.id === '見出しの改名後'));
    assert.ok(favoriteSnapshot.filter(row => row.shortcut).every(row => row.noteId === '音楽/見出しの改名後'));
    assert.equal((await readFavoriteIds()).length, headingIds.length);
    for (const row of favoriteSnapshot.filter(row => row.shortcut)) {
      await favoriteMessage({ type: 'command', command: 'removeFavorite', id: row.id });
    }
    assert.deepEqual(await readFavoriteIds(), []);
    assert.equal(await fs.readFile(path.join(temp, '.fnote/音楽/見出しの改名後/index.md'), 'utf8'), shiftedText.replace('# 見出しのお気に入り', '# 見出しの改名後'));
    const removableHeading = noteRows.find(row => row.noteId === '音楽/見出しの改名後' && row.label === '六');
    await sidebarMessage({ type: 'command', command: 'addFavorite', id: removableHeading.id });
    await fs.writeFile(path.join(temp, '.fnote/音楽/見出しの改名後/index.md'), '# 見出しの改名後\n');
    await run('refresh');
    assert.deepEqual(await readFavoriteIds(), [], '削除された見出しの登録を除去する');
    await fs.rm(path.join(temp, '.fnote/音楽/見出しの改名後'), { recursive: true });
    await run('refresh');
    await sidebarMessage({
      type: "command",
      id: outline[0].id,
      command: "delete",
    });
    assert.ok(provider.getChildren().some((note) => note.id === "音楽"));
    // Updating the document removes stale outline rows; tags have no outline.
    assert.ok(tagRows.every((row) => row.noteId === undefined));
    await sidebarMessage({ type: "open", id: "音楽" });
    assert.equal(shown.options.preserveFocus, true);
    inputs.push("音楽");
    await sidebarMessage({ type: "command", id: "音楽", command: "rename" });
    assert.equal(
      await fs.readFile(path.join(temp, ".fnote/音楽/index.md"), "utf8"),
      outlineText,
    );
    const dirty = {
      uri: uri(path.join(temp, ".fnote/音楽/index.md")),
      getText: () => "# 編集中のタイトル\n## 子の見出し",
    };
    documents.push(dirty);
    await run("refresh");
    assert.match(
      noteRows.find((row) => row.id === "音楽").label,
      /編集中のタイトル$/,
    );
    assert.equal(
      noteRows.find((row) => row.noteId === "音楽").label,
      "子の見出し",
    );
    documents.pop();
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/index.md"),
      "# 変更後\r\n## 子はそのまま\r\n本文",
    );
    await run("refresh");
    assert.match(noteRows.find((row) => row.id === "音楽").label, /変更後$/);
    inputs.push("音楽");
    await sidebarMessage({ type: "command", id: "音楽", command: "rename" });
    assert.equal(
      await fs.readFile(path.join(temp, ".fnote/音楽/index.md"), "utf8"),
      "# 音楽\r\n## 子はそのまま\r\n本文",
    );
    // Color-only tags must retain priority in notes, child notes and headings.
    settings.set("tagStyles", [
      { tag: "HIGH", color: "#F33" },
      { tag: "TODO", color: "#f87171" },
      { tag: "WAIT", mark: "$(clockface)", color: "#fbbf24" },
    ]);
    settings.set("defaultTagMark", "$(circle-filled-compact)");
    for (const text of [
      "# 音楽\n@WAIT @TODO",
      "# 音楽\n## 親 @TODO\n### 子 @WAIT",
      "# 音楽\n## 親 @WAIT\n### 子 @TODO",
      "# 音楽\n@WAIT",
    ]) {
      await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"), text);
      await run("refresh");
      const expected = { mark: "$(circle-filled-compact)", color: "#f87171" };
      const row = noteRows.find(row => row.id === "音楽");
      assert.deepEqual(row.appearance, expected);
      assert.deepEqual(row.collapsedAppearance, expected);
      assert.equal(row.label, "$(circle-filled-compact) 音楽");
      assert.equal(row.collapsedLabel, row.label);
      const heading = noteRows.find(row => row.noteId === "音楽");
      if (heading) assert.deepEqual(heading.collapsedAppearance, expected);
    }
    settings.set("defaultTagMark", "🏷️");
    settings.set("tagStyles", [
      { tag: "TODO", mark: "🔴" },
      { tag: "DONE", mark: "🟢" },
    ]);
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/index.md"),
      "# 音楽\n@DONE",
    );
    await run("refresh");
    assert.ok(noteRows.every((row) => !row.noteId));
    assert.equal(noteRows.find((row) => row.id === "音楽").label, "🔴 音楽");
    assert.equal(
      noteRows.find((row) => row.id === "音楽").collapsedLabel,
      "🔴 音楽",
    );
    settings.set("tagStyles", [
      { tag: "DONE", mark: "🟢" },
      { tag: "TODO", mark: "🔴" },
    ]);
    await run("refresh");
    assert.equal(
      noteRows.find((row) => row.id === "音楽").collapsedLabel,
      "🟢 音楽",
    );
    settings.set("tagStyles", [
      { tag: "TODO", mark: "$(check)", markColor: "#12AB34" },
    ]);
    settings.delete("defaultTagMark");
    await run("refresh");
    assert.equal(
      tagRows.find((row) => row.id === "TODO").appearance.mark,
      "$(check)",
    );
    assert.equal(
      tagRows.find((row) => row.id === "TODO").appearance.color,
      "#12AB34",
    );
    assert.equal(
      noteRows.find((row) => row.id === "音楽").collapsedAppearance.mark,
      "$(check)",
    );
    assert.equal(
      noteRows.find((row) => row.id === "音楽").collapsedAppearance.color,
      "#12AB34",
    );
    assert.equal(
      noteRows.find((row) => row.id === "音楽").appearance.mark,
      "$(check)",
    );
    assert.match(
      noteRows.find((row) => row.id === "音楽").appearance.color,
      /^#12AB34$/,
    );
    await run("filter", "TODO");
    assert.match(html, /class="codicon codicon-check note-icon-\d+"/);
    assert.match(html, /\.note-icon-\d+\{color:#12AB34\}/);
    assert.match(html, /font-src https:\/\/webview.test/);
    assert.match(html, /media\/codicons\/codicon.css/);
    settings.set("tagHierarchy", { 状態: ["TODO"] });
    settings.set("tagStyles", [
      { tag: "状態", mark: "$(flag)", markColor: "#AB1234" },
      { tag: "TODO", color: "#FFFFFF" },
    ]);
    await run("refresh");
    assert.equal(
      tagRows.find((row) => row.id === "TODO").label,
      "$(flag) TODO",
    );
    assert.equal(
      tagRows.find((row) => row.id === "TODO").appearance.color,
      "#FFFFFF",
    );
    assert.equal(
      noteRows.find((row) => row.id === "音楽").collapsedAppearance.mark,
      "$(flag)",
    );
    assert.match(html, /class="codicon codicon-flag note-icon-\d+"/);
    assert.deepEqual(noteRows.find(row => row.id === "音楽").appearance,
      { mark: "$(flag)", color: "#FFFFFF" });
    assert.match(html, /\.note-icon-\d+\{color:#FFFFFF\}/);
    settings.delete("tagHierarchy");

    for (const style of [{ color: "#F33" }, { markColor: "#123456" }]) {
      settings.set("tagStyles", [
        { tag: "Group/Child", ...style },
        { tag: "WAIT", mark: "$(clockface)", color: "#fbbf24" },
      ]);
      await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"),
        "# 音楽\n## 親 @WAIT\n### 子 @Group/Child");
      await run("refresh");
      const expected = { mark: "$(circle-filled-compact)", color: style.markColor ?? style.color };
      const note = noteRows.find(row => row.id === "音楽");
      assert.deepEqual(note.appearance, expected);
      assert.deepEqual(note.collapsedAppearance, expected);
      const headings = noteRows.filter(row => row.noteId === "音楽");
      assert.deepEqual(headings[0].collapsedAppearance, expected);
      assert.deepEqual(headings[1].appearance, expected);
      assert.deepEqual(tagRows.find(row => row.id === "Group/Child").appearance, expected);
      await run("filter", "Group/Child");
      assert.ok(html.includes(`{color:${expected.color}}`));
    }
    settings.set("defaultTagMark", "🏷️");

    settings.delete("tagStyles");
    await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"), "# 音楽\n\n");
    inputs.push("A");
    await run("add");
    inputs.push("B");
    await run("add");
    await sidebarMessage({
      type: "drop",
      id: "B",
      target: "A",
      position: "before",
    });
    const rootIds = provider.getChildren().map((n) => n.id);
    assert.ok(rootIds.indexOf("B") < rootIds.indexOf("A"));
    await sidebarMessage({
      type: "drop",
      id: "A",
      target: "音楽",
      position: "inside",
    });
    await sidebarMessage({
      type: "drop",
      id: "B",
      target: "音楽/A",
      position: "before",
    });
    const childIds = provider.getChildren(parent).map((n) => n.id);
    assert.ok(childIds.indexOf("音楽/B") < childIds.indexOf("音楽/A"));
    assert.equal(
      await fs.readFile(path.join(temp, ".fnote/音楽/B/index.md"), "utf8"),
      "# B\n\n",
    );
    await sidebarMessage({
      type: "drop",
      id: "音楽",
      target: "音楽/B",
      position: "before",
    });
    assert.match(errors.pop(), /descendants/);
    await sidebarMessage({ type: "drop", id: "音楽/B", position: "inside" });
    assert.equal(provider.getChildren().at(-1).id, "B");
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(temp, ".fnote/.status"), "utf8")).order,
      ["音楽", "B"],
    );
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(temp, ".fnote/音楽/.status"), "utf8")).order,
      ["曲", "A"],
    );
    await run(
      "delete",
      provider.getChildren().find((n) => n.id === "B"),
    );
    await run(
      "delete",
      provider.getChildren(parent).find((n) => n.id === "音楽/A"),
    );
    // The note name and its initial H1 share one title row (reported WAIT case).
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "# 曲\n@WAIT 待つ\n## 内訳\n@WAIT 続き @2026/09/13 @10m",
    );
    await run("refresh");
    await run("filter", "WAIT");
    assert.equal((html.match(/曲<\/button>/g) || []).length, 1);
    assert.match(
      html,
      /class="content"><span class="tag-color-\d+">@WAIT<\/span> 待つ/,
    );
    assert.match(html, /内訳<\/button>/);
    await run("filter", "2026/09/13");
    assert.equal((html.match(/曲<\/button>/g) || []).length, 1);
    assert.match(html, /曲<\/button><span class="work-time">\(10m\)<\/span>/);
    assert.match(html, /内訳<\/button><span class="work-time">\(10m\)<\/span>/);

    // Reproduce headings within one Markdown file, not separate note folders.
    const body =
      "# タイトル1\n## タイトル1-1\n### タイトル1-1-1\n@TODO あれ\n## 対象外\n本文";
    await fs.writeFile(path.join(temp, ".fnote/音楽/曲/index.md"), body);
    await run("refresh");
    await run("filter", "TODO");
    assert.match(
      html,
      /タイトル1<\/button><ul><li><button[^>]*>タイトル1-1<\/button><ul><li><button[^>]*class="match">タイトル1-1-1<\/button>/,
    );
    assert.doesNotMatch(html, /対象外/);
    assert.match(
      html,
      /class="content"><span class="tag-color-\d+">@TODO<\/span> あれ<\/button>/,
    );
    await receiveMessage({ id: child.id, offset: body.indexOf("@TODO") });
    assert.equal(shown.options.selection.start.offset, body.indexOf("@TODO"));

    const offset = body.indexOf("###");
    await receiveMessage({ id: child.id, offset });
    assert.equal(
      shown.doc.uri.fsPath,
      path.join(temp, ".fnote/音楽/曲/index.md"),
    );
    assert.equal(shown.options.selection.start.offset, offset);
    const lastShown = shown;
    await receiveMessage({ id: child.id, offset: -1 });
    assert.equal(shown, lastShown);
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      '@TODO <script>alert("x")</script>',
    );
    await run("refresh");
    assert.match(
      html,
      /class="content"><span class="tag-color-\d+">@TODO<\/span> &lt;script&gt;alert/,
    );
    assert.doesNotMatch(html, /<script>alert/);
    inputs.push("ALERT");
    await run("search");
    assert.match(html, /Search: ALERT/);
    const keywordResultWrites = resultHtmlWrites;
    await run("refresh");
    inputs.push("ALERT");
    await run("search");
    assert.equal(resultHtmlWrites, keywordResultWrites, "同じキーワード結果を再表示しても画面内検索をリセットしない");
    assert.match(html, /data-id="音楽" class="ancestor"/);
    assert.match(
      html,
      /class="content"><span class="tag-color-\d+">@TODO<\/span> &lt;script&gt;alert/,
    );
    await receiveMessage({ id: child.id, offset: 0 });
    assert.equal(shown.options.selection.start.offset, 0);
    settings.set("tokenColorCustomizations", {
      textMateRules: [{
        scope: "markup.underline.link.markdown, punctuation.definition.metadata.markdown",
        settings: { foreground: "#85C1E9" },
      }],
    });
    await fs.writeFile(path.join(temp, ".fnote/音楽/曲/index.md"), "@TODO a:b key:value https://example.com/@user");
    await run("refresh");
    await run("filter", "TODO");
    assert.match(html, /\.url\{color:#85C1E9\}/);
    assert.match(html, /<span class="url"><i class="codicon codicon-link-external" aria-hidden="true"><\/i> https:\/\/example.com\/@user<\/span>/);
    assert.match(html, /a:b key:value <span class="url">/);
    assert.equal((html.match(/class="codicon codicon-link-external"/g) ?? []).length, 1);
    settings.delete("tokenColorCustomizations");
    configurationChanged({ affectsConfiguration: (key) => key === "editor.tokenColorCustomizations" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.match(html, /\.url\{color:var\(--vscode-textLink-foreground\)\}/);
    await fs.writeFile(path.join(temp, ".fnote/音楽/曲/index.md"), '@TODO [](http://www.yahoo.co.jp) <http://www.yahoo.co.jp> [[TRIP]] [名前](https://example.com)');
    await run("refresh");
    assert.equal((html.match(/class="codicon codicon-link-external"/g) ?? []).length, 4);
    assert.match(html, /<\/i> TRIP<\/span>/);
    assert.doesNotMatch(html, /\[\[TRIP\]\]|\[名前\]/);
    assert.match(html, /<\/i> 名前<\/span>/);
    const beforeCancel = html;
    await run("search");
    assert.equal(html, beforeCancel);
    inputs.push("   ");
    await run("search");
    assert.equal(html, beforeCancel);
    inputs.push("一致しない単語");
    await run("search");
    assert.match(html, /<p>0 notes<\/p>/);
    assert.match(html, /No matching notes/);
    inputs.push("曲");
    await run("search");
    assert.match(html, /<p>1 note<\/p>/);
    await run("filter", "TODO");
    assert.match(html, /<h1><span class="tag-color-\d+">@TODO<\/span><\/h1>/);

    // A tagged heading is shown once, while its time still contributes to ancestors.
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "# 作業\n## 詳細 @2026/09/13 @10m\n本文 @2026/09/13 @20m",
    );
    await run("refresh");
    await run("filter", "2026/09/13");
    assert.equal((html.replace(/<[^>]*>/g, '').match(/詳細/g) || []).length, 1);
    assert.doesNotMatch(html, /class="content">##/);
    assert.match(html, /class="content">本文/);
    assert.match(html, /作業<\/button><span class="work-time">\(30m\)<\/span>/);
    assert.match(
      html,
      /@10m<\/span><\/button><span class="work-time">\(30m\)<\/span>/,
    );
    await run("filter", "TODO");

    settings.set("tagStyles", [
      { tag: "TODO", color: "#FF4444" },
      { tag: "2026", color: "#80CBC4" },
    ]);
    settings.set("tagColor", "#00BFFF");
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "# @TODO 見出し\n- @TODO 本文 @2026/09/12 @OTHER\n```\n@TODO コード\n```",
    );
    await run("refresh");
    assert.match(html, /\.tag-color-\d+\{color:#FF4444\}/);
    assert.match(html, /\.tag-color-\d+\{color:#80CBC4\}/);
    assert.match(html, /\.tag-color-\d+\{color:#00BFFF\}/);
    assert.match(html, /<span class="tag-color-\d+">@TODO<\/span> 見出し/);
    inputs.push("@TODO");
    await run("search");
    assert.match(html, /class="content">@TODO コード<\/button>/);
    assert.match(
      html,
      /class="content">- <span class="tag-color-\d+">@TODO<\/span> 本文/,
    );

    settings.set("tagStyles", [
      { tag: "TODO", color: "#FFFFFF", backgroundColor: "#402020" },
      { tag: "2026", color: "#FFFFFF", backgroundColor: "" },
    ]);
    settings.set("tagBackgroundColor", "#123456");
    const editorText = "@TODO @2026/09/12 @OTHER a:b key:value [](https://example.com) <https://example.org> [[TRIP]] [旅行予定](旅行)";
    api.window.visibleTextEditors = [
      {
        document: {
          uri: uri(path.join(temp, ".fnote/音楽/曲/index.md")),
          getText: () => editorText,
          positionAt: (offset) => ({ offset }),
        },
        selections: [],
        setDecorations: (decoration, ranges) =>
          editorStyles.push({ ...decoration.options, ranges }),
      },
    ];
    await run("refresh");
    assert.match(html, /color:#FFFFFF;background-color:#402020/);
    assert.match(html, /color:#FFFFFF\}/);
    assert.match(html, /background-color:#123456/);
    assert.ok(
      editorStyles.some(
        (style) =>
          style.color === "#FFFFFF" && style.backgroundColor === "#402020",
      ),
    );
    assert.ok(
      editorStyles.some(
        (style) =>
          style.color === "#FFFFFF" && style.backgroundColor === undefined,
      ),
    );
    assert.ok(
      editorStyles.some((style) => style.backgroundColor === "#123456"),
    );
    const iconStyle = editorStyles.find(style => style.before?.textDecoration?.includes("mask:"));
    assert.equal(iconStyle.ranges.length, 4);
    assert.deepEqual(iconStyle.ranges.map(range => editorText.slice(range.start.offset, range.end.offset)), ["https://example.com", "https://example.org", "TRIP", "旅行予定"]);
    editorStyles.length = 0;
    api.window.visibleTextEditors[0].selections = [{ start: { offset: editorText.indexOf("TRIP") }, end: { offset: editorText.indexOf("TRIP") } }];
    selectionChanged();
    assert.equal(editorStyles.find(style => style.before?.textDecoration?.includes("mask:")).ranges.length, 3);
    await fs.writeFile(path.join(temp, '.fnote/音楽/曲/index.md'), '@TODO [](https://example.com)');
    for (const mark of ['$(globe)', '🔗', '', '$(unknown-fnote-icon)', '<b>']) {
      settings.set('linkMark', mark);
      editorStyles.length = 0;
      configurationChanged({ affectsConfiguration: key => key === 'fnote' });
      await new Promise(resolve => setTimeout(resolve, 250));
      await run('refresh'); // Wait for any queued scan before inspecting decorations.
      const attachment = editorStyles.find(style => style.before)?.before;
      if (mark === '') {
        assert.equal(attachment, undefined);
        assert.doesNotMatch(html, /codicon-link-external/);
      } else if (mark.startsWith('$(')) {
        assert.match(attachment.textDecoration, /mask:url\("data:image\/svg\+xml;base64,/);
        assert.match(attachment.textDecoration, /vertical-align:-0.35em/);
        assert.equal(attachment.color.id, 'textLink.foreground');
        assert.match(html, new RegExp(`codicon-${mark === '$(globe)' ? 'globe' : 'link-external'}`));
      } else {
        assert.equal(attachment.contentText, mark);
        assert.ok(html.includes(mark === '<b>' ? '&lt;b&gt;' : mark));
      }
    }
    settings.set('linkMark', '$(link-external)');
    settings.set('tokenColorCustomizations', { textMateRules: [{ scope: 'markup.underline.link.markdown', settings: { foreground: '#dc9977' } }] });
    editorStyles.length = 0;
    await run('refresh');
    const coloredLink = editorStyles.find(style => style.before?.textDecoration?.includes('mask:'));
    assert.equal(coloredLink.color, '#dc9977');
    assert.equal(coloredLink.before.color, coloredLink.color);
    assert.match(coloredLink.before.textDecoration, /background-color:currentColor/);
    assert.match(html, /\.url\{color:#dc9977\}/);
    settings.delete('tokenColorCustomizations');
    settings.delete('linkMark');
    api.window.visibleTextEditors = [];
    settings.delete("tagBackgroundColor");
    settings.delete("tagStyles");
    settings.delete("tagColor");
    const incompleteTag = 'Incomplete time tags';
    const logPath = path.join(temp, '.fnote/音楽/曲/index.md');
    await fs.writeFile(logPath, '# Work\n## Active\n@2026/09/26 @10:00- Editing\n@10:00 Another task\n## Finished\n@10:00-11:00 Done');
    for (const mark of ['$(clock)', '⏳']) {
      settings.set('tagStyles', [{ tag: incompleteTag, mark, color: '#FFAA00', markColor: '#ABCDEF' }]);
      await run('refresh');
      const row = tagRows.find(row => row.id === incompleteTag);
      assert.ok(row.label.includes(incompleteTag));
      assert.equal(row.description, '1');
      assert.deepEqual(row.appearance, { mark, color: '#ABCDEF' });
      assert.ok(!tagRows.some(row => row.id === '10'));
      await tagMessage({ type: 'open', id: incompleteTag });
      assert.match(html, /<h1><span class="tag-color-\d+">Incomplete time tags<\/span><\/h1>/);
      assert.match(html, /1 note/);
      assert.match(html, /@10:00-<\/span> Editing/);
      assert.match(html, /@10:00<\/span> Another task/);
      assert.match(html, /color:#FFAA00/);
      assert.doesNotMatch(html, /Finished<\/button>/);
      await receiveMessage({ id: '音楽/曲', offset: '# Work\n## Active\n'.length });
      assert.equal(shown.doc.uri.fsPath, logPath);
      assert.equal(shown.options.selection.start.offset, '# Work\n## Active\n'.length);
    }
    // Unsaved editor contents take priority over the unfinished log on disk.
    const completedDocument = { uri: uri(logPath), getText: () => '@2026/09/26 @10:00-11:00' };
    documents.push(completedDocument);
    await run('refresh');
    assert.ok(!tagRows.some(row => row.id === incompleteTag));
    assert.match(html, /No matching notes/);
    documents.splice(documents.indexOf(completedDocument), 1);
    settings.delete('tagStyles');
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "# 作業\n## 詳細\n@2026/09/13 @10:30-12:00 @10m\n@2026/09/13 @1h @TODO\n@2026/09/14 @8h",
    );
    await run("refresh");
    await run("filter", "2026/09/13");
    assert.match(
      html,
      /詳細<\/button><span class="work-time">\(2h40m\)<\/span>/,
    );
    for (const title of ["作業", "音楽"]) {
      assert.ok(
        html.includes(
          `${title}</button><span class="work-time">(2h40m)</span>`,
        ),
      );
    }
    assert.equal((html.match(/class="work-time"/g) || []).length, 4);
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/index.md"),
      "@2026/09/13 @20m",
    );
    await fs.appendFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "\n## 別作業\n@2026/09/13 @20m",
    );
    await run("refresh");
    assert.match(html, /作業<\/button><span class="work-time">\(3h\)<\/span>/);
    assert.match(html, /data-id="音楽\/曲" class="match">[^<]*作業<\/button>/);
    assert.match(
      html,
      /音楽<\/button><span class="work-time">\(3h20m\)<\/span>/,
    );
    assert.match(
      html,
      /<h1>.*@2026\/09\/13<\/span><span class="work-time">\(3h20m\)<\/span><\/h1>/,
    );
    inputs.push("別ノート");
    await run("add");
    await fs.writeFile(
      path.join(temp, ".fnote/別ノート/index.md"),
      "@2026/09/13 @40m",
    );
    await run("refresh");
    assert.match(html, /<h1>.*<span class="work-time">\(4h\)<\/span><\/h1>/);
    await fs.mkdir(path.join(temp, ".fnote/早い"), { recursive: true });
    await fs.mkdir(path.join(temp, ".fnote/遅い"), { recursive: true });
    await fs.writeFile(path.join(temp, ".fnote/早い/index.md"), "# 早い\n@2026/02/13 @08:30-09:00 @TODO\n@2026/09/02 @08:30-09:00\n@2026/09/13 @08:30-09:00");
    await fs.writeFile(path.join(temp, ".fnote/遅い/index.md"), "# 遅い\n@2026/11/13 @18:00-19:00 @TODO\n@2026/09/25 @18:00-19:00\n@2026/09/13 @18:00-19:00");
    await run("refresh");
    settings.set("dateTagSort", "time");
    await fs.appendFile(path.join(temp, ".fnote/遅い/index.md"), "\n@TODO no date");
    await run("refresh");
    await run("filter", "TODO");
    assert.match(html, /data-sort-mode="time">Sort: Time<\/button>/);
    assert.deepEqual([...html.matchAll(/<h2>(2026\/\d{2}\/\d{2}|No date)<\/h2>/g)].map(match => match[1]), ["2026/02/13", "2026/09/13", "2026/11/13", "No date"]);
    const todoTimelineRows = [...html.matchAll(/<li class="timeline-row">(.*?)<\/li>/g)].map(match => match[1]);
    assert.match(todoTimelineRows.at(-1), /@TODO.*no date/);
    await run("filter", "2026/09/13");
    assert.ok(html.indexOf('data-id="早い"') < html.indexOf('data-id="遅い"'));
    assert.ok(html.indexOf('data-id="音楽"') < html.indexOf('data-id="遅い"'));
    settings.set("dateTagSort", "date");
    await run("filter", "2026");
    assert.ok(html.indexOf('data-id="早い"') < html.indexOf('data-id="遅い"'));
    assert.deepEqual([...html.matchAll(/<h2>(2026\/\d{2}\/\d{2})<\/h2>/g)].map(match => match[1]), ["2026/02/13", "2026/09/02", "2026/09/13", "2026/09/14", "2026/09/25", "2026/11/13"]);
    assert.equal((html.match(/data-id="早い" class="match"/g) || []).length, 3);
    assert.equal((html.match(/data-id="遅い" class="match"/g) || []).length, 3);
    await fs.writeFile(path.join(temp, ".fnote/早い/index.md"), "# 早い\n## 子見出し\n### 詳細\n@2030/10/08 @13:00-14:00\n@2030/10/08 @11:00-12:00");
    await fs.writeFile(path.join(temp, ".fnote/遅い/index.md"), "# 遅い\n- @TODO @2030/10/08 @12:00-13:00");
    await run("refresh");
    await run("filter", "2030/10/08");
    const timelineRows = [...html.matchAll(/<li class="timeline-row">(.*?)<\/li>/g)].map(match => match[1]);
    assert.equal(timelineRows.length, 3);
    const entryText = /class="content">(.*?)<\/button>/.exec(timelineRows[1])[1].replace(/<[^>]*>/g, '');
    assert.equal(entryText, '@2030/10/08 @12:00-13:00 @TODO');
    for (const [index, time] of ["11:00-12:00", "12:00-13:00", "13:00-14:00"].entries()) {
      assert.ok(timelineRows[index].includes(time));
    }
    assert.match(timelineRows[0], /早い<\/button><span class="work-time">\(2h\)<\/span> \/ .*子見出し<\/button><span class="work-time">\(2h\)<\/span> \/ .*詳細<\/button><span class="work-time">\(2h\)<\/span>/);
    assert.ok(timelineRows[0].includes(`data-offset="${"# 早い\n## 子見出し\n### 詳細\n@2030/10/08 @13:00-14:00\n".length}" class="content"`));
    await run('archive', provider.getChildren().find(note => note.id === '早い'));
    await run('toggleShowArchived');
    assert.ok(!noteRows.some(row => row.id === '早い'));
    await tagMessage({ type: 'open', id: '2030/10/08' });
    assert.equal((html.match(/class="timeline-row"/g) || []).length, 3, '時間順ではアーカイブ済みの2行も表示する');
    assert.match(html, /<p>2 notes<\/p>/);
    assert.match(html, /早い<\/button><span class="work-time">\(2h\)<\/span>/, 'アーカイブ済みの作業時間も集計する');
    await run('toggleShowArchived');
    await run('archive', provider.getChildren().find(note => note.id === '早い'));
    await fs.writeFile(path.join(temp, ".fnote/早い/index.md"), "# 早い\n@2026/09/02 @08:30-09:00");
    await fs.writeFile(path.join(temp, ".fnote/遅い/index.md"), "# 遅い\n@2026/09/25 @18:00-19:00");
    await run("refresh");
    await run("filter", "2026/09");
    assert.ok(html.indexOf('data-id="早い"') < html.indexOf('data-id="遅い"'));
    assert.match(html, /data-sort-mode="time">Sort: Time<\/button>/);
    await receiveMessage({ type: "toggleDateTagSort" });
    assert.match(html, /data-sort-mode="note">Sort: Notes<\/button>/);
    await receiveMessage({ type: "toggleDateTagSort" });
    assert.match(html, /data-sort-mode="time">Sort: Time<\/button>/);
    settings.delete("dateTagSort");
    configurationChanged({ affectsConfiguration: key => key === "fnote.dateTagSort" });
    await fs.rm(path.join(temp, ".fnote/早い"), { recursive: true });
    await fs.rm(path.join(temp, ".fnote/遅い"), { recursive: true });
    await run("refresh");
    await run("filter", "2026/09/14");
    assert.match(html, /<h1>.*<span class="work-time">\(8h\)<\/span><\/h1>/);
    await run("filter", "2026/09/15");
    assert.doesNotMatch(html, /class="work-time"/);
    await run(
      "delete",
      provider.getChildren().find((note) => note.id === "別ノート"),
    );

    await fs.writeFile(path.join(temp, ".fnote/音楽/index.md"), "");
    await run("filter", "TODO");
    assert.doesNotMatch(html, /class="work-time"/);
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/index.md"),
      "@2026/09/13 @10m @TODO\n[音楽](../)\n[資料](../資料.txt)",
    );
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/index.md"),
      "# 音楽\n[曲](曲/)\n",
    );
    await run("refresh");
    await run("filter", "2026/09/13");
    assert.match(html, /曲<\/button><span class="work-time">\(10m\)<\/span>/);
    // A tag on a grandchild must keep every ancestor and the matching leaf.
    inputs.push("詳細");
    await run("addChild", child);
    await fs.writeFile(
      path.join(temp, ".fnote/音楽/曲/詳細/index.md"),
      "@深いタグ",
    );
    await run("refresh");
    await run("filter", "深いタグ");
    assert.match(html, /data-id="音楽" class="ancestor"/);
    assert.match(html, /data-id="音楽\/曲" class="ancestor"/);
    assert.match(html, /data-id="音楽\/曲\/詳細" class="match"/);
    assert.match(html, /<p>1 note<\/p>/);
    const grandchild = provider.getChildren(child)[0];
    await run("delete", grandchild);
    picks.push({ id: child.id });
    await run("move", parent);
    assert.match(errors.pop(), /descendants/);
    await run('addFavorite', child);
    await run('addFavorite', parent);
    picks.push({ id: "" });
    await run("move", child);
    assert.deepEqual(favoriteRows().map(row => row.id), ['曲', '音楽']);
    assert.deepEqual((await readRootStatus()).favorite, ['曲', '音楽'], 'ノート移動と順序の保存後もお気に入りを保持する');
    assert.equal(provider.getChildren().length, 2);
    assert.match(
      await fs.readFile(path.join(temp, ".fnote/音楽/index.md"), "utf8"),
      /\[曲\]\(\.\.\/曲\/\)/,
    );
    assert.match(
      await fs.readFile(path.join(temp, ".fnote/曲/index.md"), "utf8"),
      /\[音楽\]\(\.\.\/音楽\/\)/,
    );
    assert.match(
      await fs.readFile(path.join(temp, ".fnote/曲/index.md"), "utf8"),
      /\[資料\]\(\.\.\/音楽\/資料\.txt\)/,
    );
    child = provider.getChildren().find((n) => n.id === "曲");
    inputs.push("音楽");
    await run("rename", child);
    assert.match(errors.pop(), /same name/);
    inputs.push("新しい曲");
    await run("rename", child);
    const renamed = provider.getChildren().find((n) => n.name === "新しい曲");
    assert.deepEqual(favoriteRows().map(row => row.id), ['新しい曲', '音楽']);
    assert.deepEqual((await readRootStatus()).favorite, ['新しい曲', '音楽']);
    assert.match(favoriteRows()[0].label, /新しい曲/);
    assert.match(
      await fs.readFile(path.join(temp, ".fnote/新しい曲/index.md"), "utf8"),
      /@TODO/,
    );
    assert.match(
      await fs.readFile(path.join(temp, ".fnote/新しい曲/index.md"), "utf8"),
      /\[音楽\]\(\.\.\/音楽\/\)/,
    );
    await run("delete", renamed);
    assert.deepEqual(favoriteRows().map(row => row.id), ['音楽']);
    assert.deepEqual((await readRootStatus()).favorite, ['音楽']);
    assert.equal(provider.getChildren().length, 1);
    assert.equal(errors.length, 0);
    // Saving a changed first-line H1 renames the folder using the same relocation path.
    const storage = path.join(temp, '.fnote');
    const originalStatus = await fs.readFile(path.join(storage, '.status'), 'utf8');
    const writeFixture = async (id, text) => {
      await fs.mkdir(path.join(storage, id), { recursive: true });
      await fs.writeFile(path.join(storage, id, 'index.md'), text);
    };
    await writeFixture('自動改名', '# 自動改名\r\n\r\n[資料](資料.txt)\r\n');
    await writeFixture('自動改名/子', '# 子\n本文\n');
    await fs.writeFile(path.join(storage, '自動改名/資料.txt'), 'attachment');
    await writeFixture('参照', '# 表示名\n[親](../自動改名/)\n[[../自動改名/子/]]\n');
    await run('refresh');
    const source = provider.getChildren().find(note => note.id === '自動改名');
    await run('addFavorite', source);
    await run('addFavorite', provider.getChildren(source).find(note => note.id === '自動改名/子'));
    const beforeRenameOrder = provider.getChildren().map(note => note.id);
    const openModel = async id => {
      const document = {
        uri: uri(path.join(storage, id, 'index.md')),
        text: await fs.readFile(path.join(storage, id, 'index.md'), 'utf8'),
        getText() { return this.text; },
        setText(text) { this.text = text; },
        positionAt: offset => ({ offset }),
      };
      documents.push(document);
      return document;
    };
    const saveModel = async document => {
      await fs.writeFile(document.uri.fsPath, document.text);
      await documentSaved(document);
    };
    const sourceDocument = await openModel('自動改名');
    const childDocument = await openModel('自動改名/子');
    const referenceDocument = await openModel('参照');
    sourceDocument.text = sourceDocument.text.replace('# 自動改名', '# 改名後');
    await run('refresh');
    assert.ok(provider.getChildren().some(note => note.id === '自動改名'), '編集中はフォルダーを移動しない');
    await assert.rejects(fs.stat(path.join(storage, '改名後')), { code: 'ENOENT' });
    childDocument.text = '# 子の改名\n本文\n';
    await fs.writeFile(sourceDocument.uri.fsPath, sourceDocument.text);
    await fs.writeFile(childDocument.uri.fsPath, childDocument.text);
    const parentSave = documentSaved(sourceDocument);
    const childSave = documentSaved(childDocument);
    // The child buffer may close or be replaced while VS Code moves its parent.
    documents.splice(documents.indexOf(childDocument), 1);
    await Promise.all([parentSave, childSave]);
    childDocument.uri = uri(path.join(storage, '改名後/子の改名/index.md'));
    documents.push(childDocument);
    assert.equal(await fs.readFile(path.join(storage, '改名後/index.md'), 'utf8'), '# 改名後\r\n\r\n[資料](資料.txt)\r\n');
    assert.equal(await fs.readFile(path.join(storage, '改名後/子の改名/index.md'), 'utf8'), '# 子の改名\n本文\n');
    assert.equal(await fs.readFile(path.join(storage, '改名後/資料.txt'), 'utf8'), 'attachment');
    assert.match(referenceDocument.text, /\[親\]\(\.\.\/改名後\/\)/);
    assert.match(referenceDocument.text, /\[\[\.\.\/改名後\/子の改名\/\]\]/);
    assert.deepEqual((await readRootStatus()).favorite, ['音楽', '改名後', '改名後/子の改名']);
    assert.deepEqual((await readRootStatus()).order, beforeRenameOrder.map(name => name === '自動改名' ? '改名後' : name));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(storage, '改名後/.status'), 'utf8')).order, ['子の改名']);
    // Body-only saves do not rename pre-existing folders whose heading differs.
    referenceDocument.text += '本文の変更\n';
    await saveModel(referenceDocument);
    assert.ok(provider.getChildren().some(note => note.id === '参照'));
    await assert.rejects(fs.stat(path.join(storage, '表示名')), { code: 'ENOENT' });
    // Multiple saves queued together must use the latest saved title.
    sourceDocument.text = '# 中間名\n本文\n';
    await fs.writeFile(sourceDocument.uri.fsPath, sourceDocument.text);
    const earlierSave = documentSaved(sourceDocument);
    sourceDocument.text = '# 最終名\n本文\n';
    const latestSave = saveModel(sourceDocument);
    await Promise.all([earlierSave, latestSave]);
    await assert.rejects(fs.stat(path.join(storage, '中間名')), { code: 'ENOENT' });
    assert.ok(provider.getChildren().some(note => note.id === '最終名'));
    assert.deepEqual((await readRootStatus()).favorite, ['音楽', '最終名', '最終名/子の改名']);
    for (const [title, error] of [['# 無効/名前', /Invalid|invalid|cannot|must|not contain/], ['# 音楽', /same name/]]) {
      sourceDocument.text = title + '\n本文\n';
      await saveModel(sourceDocument);
      assert.match(errors.pop(), error);
      assert.ok(provider.getChildren().some(note => note.id === '最終名'));
      assert.match(await fs.readFile(path.join(storage, '音楽/index.md'), 'utf8'), /^# 音楽\n/);
    }
    for (const text of ['\n# 後の見出し\n', '#   \n本文\n', '通常の本文\n', '## 小見出し\n']) {
      sourceDocument.text = text;
      await saveModel(sourceDocument);
      assert.ok(provider.getChildren().some(note => note.id === '最終名'));
    }
    // After rejected names the queue remains usable, including CRLF and closing hashes.
    sourceDocument.text = '# 再改名 ###\r\n本文\r\n';
    await saveModel(sourceDocument);
    assert.equal(await fs.readFile(path.join(storage, '再改名/index.md'), 'utf8'), sourceDocument.text);
    assert.ok(provider.getChildren().some(note => note.id === '再改名'));
    assert.deepEqual((await readRootStatus()).favorite, ['音楽', '再改名', '再改名/子の改名']);
    await documentSaved({ uri: uri(path.join(storage, '再改名/資料.txt')), getText: () => '# 添付' });
    assert.equal(errors.length, 0);
    for (const document of [sourceDocument, childDocument, referenceDocument]) documents.splice(documents.indexOf(document), 1);
    await fs.rm(path.join(storage, '再改名'), { recursive: true });
    await fs.rm(path.join(storage, '参照'), { recursive: true });
    await fs.writeFile(path.join(storage, '.status'), originalStatus);
    await run('refresh');
    assert.deepEqual(provider.getChildren().map(note => note.id), ['音楽']);
    assert.deepEqual(favoriteRows().map(row => row.id), ['音楽']);
    // Closing all notes also disposes tag/search results and allows reopening them.
    await run("filter", "TODO");
    const panelsBeforeClose = panelCount;
    api.window.tabGroups.all = [
      { tabs: [noteTab, unrelatedTab, unrelatedWebviewTab] },
    ];
    closeResult = false;
    await run("closeAllNotes");
    assert.equal(
      panelDisposeCount,
      0,
      "本文を閉じる操作のキャンセル時は結果画面も維持する",
    );
    closeResult = true;
    await run("closeAllNotes");
    assert.equal(panelDisposeCount, 1, "タグ一覧から開いた画面も閉じる");
    const writesBeforeReopen = resultHtmlWrites;
    await run("filter", "TODO");
    assert.equal(resultHtmlWrites, writesBeforeReopen + 1, "結果画面を作り直す際は同じ内容でもHTMLを設定する");
    assert.equal(
      panelCount,
      panelsBeforeClose + 1,
      "閉じた後は結果画面を作り直す",
    );
    inputs.push("音楽");
    await run("search");
    assert.match(html, /Search: 音楽/);
    api.window.tabGroups.all = [{ tabs: [unrelatedTab, unrelatedWebviewTab] }];
    const closesBeforeResultsOnly = closeCalls.length;
    await run("closeAllNotes");
    assert.equal(
      panelDisposeCount,
      2,
      "本文タブがなくても検索結果画面を閉じる",
    );
    assert.equal(
      closeCalls.length,
      closesBeforeResultsOnly,
      "無関係なタブは閉じない",
    );
    await run("closeAllNotes");
    assert.equal(
      panelDisposeCount,
      2,
      "繰り返しても破棄済みの画面には触れない",
    );
    const savedNoteExpansion = ['音楽', '\0heading:音楽:7'];
    const savedFavoriteExpansion = [favoriteKey('音楽')];
    const archivedRestartId = '音楽/再起動アーカイブ';
    const archivedRestartFolder = path.join(storage, archivedRestartId);
    await fs.mkdir(archivedRestartFolder, { recursive: true });
    await fs.writeFile(path.join(archivedRestartFolder, 'index.md'), '# 再起動アーカイブ\n## 非表示見出し\n本文\n');
    await fs.writeFile(path.join(archivedRestartFolder, '.status'), JSON.stringify({ archived: true }));
    await fs.writeFile(path.join(archivedRestartFolder, 'attachment.txt'), '添付');
    await fs.appendFile(path.join(storage, '音楽/index.md'), '\n## 再起動の見出し\n本文\n');
    await run('refresh');
    await run('addFavorite', { id: archivedRestartId });
    let persistedHeading = noteRows.find(row => row.noteId === '音楽' && row.label === '再起動の見出し');
    await sidebarMessage({ type: 'command', command: 'addFavorite', id: persistedHeading.id });
    const persistedFile = path.join(storage, '音楽/index.md');
    await fs.writeFile(persistedFile, (await fs.readFile(persistedFile, 'utf8')).replace('## 再起動の見出し', '## 改名を保存した見出し'));
    await run('refresh');
    persistedHeading = noteRows.find(row => row.noteId === '音楽' && row.label === '改名を保存した見出し');
    await Promise.all([
      sidebarMessage({ type: 'expansionState', allCollapsed: true, hasBranches: true, collapsed: savedNoteExpansion }),
      favoriteMessage({ type: 'expansionState', allCollapsed: true, hasBranches: true, collapsed: savedFavoriteExpansion }),
      run('toggleShowArchived'),
      displayMessage({ type: 'showHeadings', value: false }),
      displayMessage({ type: 'displayAllTags', value: false }),
    ]);
    const statusBeforeRestart = await readRootStatus();
    assert.deepEqual(statusBeforeRestart.collapsedNotes, savedNoteExpansion.slice().sort());
    assert.deepEqual(statusBeforeRestart.collapsedFavorite, savedFavoriteExpansion);
    assert.equal(statusBeforeRestart.showArchived, false);
    assert.equal(statusBeforeRestart.showHeadings, false);
    assert.deepEqual(statusBeforeRestart.displayTags, []);
    assert.equal(statusBeforeRestart.showUntagged, false);
    // Ignore malformed entries when reading disk state on the next launch.
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...statusBeforeRestart,
      collapsedNotes: [...savedNoteExpansion, 123], collapsedFavorite: [...savedFavoriteExpansion, false] }));
    // Opening another workspace still reads the same global notes.
    for (const subscription of context.subscriptions) subscription.dispose();
    context.subscriptions.length = 0;
    api.workspace.workspaceFolders = [
      { uri: uri(path.join(temp, "another-workspace")) },
    ];
    await activate(context);
    assert.equal(contexts.get('fnote.showArchived'), false, '保存したアーカイブ表示設定を再起動後も復元する');
    assert.equal(displayView.description, '●', '再起動後も保存したフィルター状態から丸印を復元する');
    assert.match(displayHtml, /id="show-archived" type="checkbox">/);
    assert.match(displayHtml, /id="show-headings" type="checkbox">/);
    await displayMessage({ type: 'ready' });
    assert.deepEqual(displayMessages.filter(message => message.type !== 'displayTags').slice(-2), [{ type: 'showArchived', value: false }, { type: 'showHeadings', value: false }]);
    const restoredDisplayTags = displayMessages.at(-1);
    assert.equal(restoredDisplayTags.type, 'displayTags');
    assert.ok(restoredDisplayTags.tags.every(item => !item.checked));
    assert.equal(restoredDisplayTags.showUntagged, false);
    assert.deepEqual(favoriteSnapshot, [], '再起動後もタグ選択を復元する');
    await displayMessage({ type: 'displayAllTags', value: true });
    assert.equal(displayView.description, undefined, 'アーカイブと見出しが非表示でもタグが全選択なら丸印を消す');
    assert.equal(favoriteRows().length, 1, '再起動後も見出しのお気に入りを非表示にする');
    let hiddenRestartPayload, hiddenRestartMessage;
    views.get('fnote.notes').webviewProvider.resolveWebviewView({ webview: {
      asWebviewUri: value => value,
      postMessage: async message => { if (message.type === 'notes') hiddenRestartPayload = message; },
      onDidReceiveMessage: handler => { hiddenRestartMessage = handler; return disposable(); },
    } });
    await hiddenRestartMessage({ type: 'ready' });
    assert.ok(hiddenRestartPayload.rows.every(row => !row.noteId), '再起動後もListの見出しを非表示にする');
    await displayMessage({ type: 'showHeadings', value: true });
    assert.ok(hiddenRestartPayload.rows.some(row => row.noteId === '音楽'), '再起動後も見出しの表示に戻せる');
    assert.ok(!favoriteSnapshot.some(row => row.sourceId === archivedRestartId || row.noteId === archivedRestartId), '再起動後もFavoriteのアーカイブ済み登録を非表示にする');
    assert.equal(favoriteRows().length, 2, 'ノートと見出しのお気に入りを再起動後も復元する');
    const restoredHeading = favoriteSnapshot.find(row => row.shortcut && row.favoriteId === persistedHeading.favoriteId);
    assert.ok(restoredHeading);
    await favoriteMessage({ type: 'open', id: restoredHeading.id });
    assert.equal(shown.options.selection.start.offset, persistedHeading.offset);
    await favoriteMessage({ type: 'command', command: 'removeFavorite', id: restoredHeading.id });
    assert.deepEqual(favoriteRows().map(row => row.id), ['音楽'], '同じ保存先のお気に入りは再起動後も保持');
    assert.deepEqual(favoritePostedMessages.at(-1).collapsed, savedFavoriteExpansion, 'お気に入りの展開状態を.statusから復元する');
    let restartedNotePayload, restartedNoteMessage;
    views.get('fnote.notes').webviewProvider.resolveWebviewView({ webview: {
      asWebviewUri: value => value,
      postMessage: async message => { if (message.type === 'notes') restartedNotePayload = message; },
      onDidReceiveMessage: handler => { restartedNoteMessage = handler; return disposable(); },
    } });
    await restartedNoteMessage({ type: 'ready' });
    assert.deepEqual(restartedNotePayload.collapsed, savedNoteExpansion, 'ノート一覧の展開状態を.statusから復元する');
    assert.ok(!restartedNotePayload.rows.some(row => row.id === archivedRestartId || row.id.startsWith(`${archivedRestartId}/`) || row.noteId === archivedRestartId),
      '再起動後もアーカイブ済みノート・見出し・添付を非表示にする');
    await run('toggleShowArchived');
    assert.equal(contexts.get('fnote.showArchived'), true);
    assert.ok(favoriteSnapshot.some(row => row.sourceId === archivedRestartId && row.shortcut), '再起動後も非表示だったお気に入り登録を復元する');
    await run('removeFavorite', { id: archivedRestartId });
    assert.equal(restartedNotePayload.rows.find(row => row.id === archivedRestartId).parent, '音楽');
    assert.ok(restartedNotePayload.rows.some(row => row.noteId === archivedRestartId && row.label === '非表示見出し'));
    assert.ok(restartedNotePayload.rows.some(row => row.id === `${archivedRestartId}/attachment.txt` && row.attachment));
    // Migrate the former globalState list only when .status has no favorite field.
    for (const subscription of context.subscriptions) subscription.dispose();
    context.subscriptions.length = 0;
    const beforeFavoriteMigration = await readRootStatus();
    const { favorite: previousFavorite, ...statusWithoutFavorite } = beforeFavoriteMigration;
    await fs.writeFile(rootStatusPath, JSON.stringify(statusWithoutFavorite));
    savedState.set(favoriteStateKey, ['音楽', '音楽', 123]);
    await activate(context);
    assert.deepEqual((await readRootStatus()).favorite, ['音楽']);
    assert.deepEqual((await readRootStatus()).order, beforeFavoriteMigration.order);
    assert.equal(savedState.get(favoriteStateKey), undefined, '移行成功後に古いglobalStateを削除する');
    assert.deepEqual(favoriteRows().map(row => row.id), ['音楽']);
    // An explicitly empty disk list wins over stale globalState data.
    for (const subscription of context.subscriptions) subscription.dispose();
    context.subscriptions.length = 0;
    await fs.writeFile(rootStatusPath, JSON.stringify({ ...await readRootStatus(), favorite: [] }));
    savedState.set(favoriteStateKey, ['音楽']);
    await activate(context);
    assert.deepEqual(favoriteRows(), []);
    assert.deepEqual((await readRootStatus()).favorite, []);
    assert.equal(savedState.get(favoriteStateKey), undefined);

    assert.deepEqual(
      views
        .get("fnote.notes")
        .treeDataProvider.getChildren()
        .map((n) => n.name),
      ["音楽"],
    );
    for (const subscription of context.subscriptions) subscription.dispose();
    context.subscriptions.length = 0;
    const workspaceRoot = path.join(temp, "workspace-root");
    api.workspace.workspaceFolders = [{ uri: uri(workspaceRoot) }];
    settings.set("storagePath", "${workspace}/.fnote");
    await activate(context);
    assert.deepEqual(favoriteRows(), [], '別の保存先にお気に入りを混在させない');
    assert.deepEqual(favoritePostedMessages.at(-1).collapsed, [], '別の保存先へ展開状態を持ち越さない');
    assert.equal(
      views.get("fnote.notes").treeDataProvider.getChildren().length,
      0,
      "workspace storage starts empty",
    );
    inputs.push("ワークスペースノート");
    await run("add");
    assert.equal(
      await fs.readFile(path.join(workspaceRoot, ".fnote/ワークスペースノート/index.md"), "utf8"),
      "# ワークスペースノート\n\n",
    );
    for (const subscription of context.subscriptions) subscription.dispose();
    context.subscriptions.length = 0;
    // A user-specified absolute directory is independent of the workspace, too.
    const custom = path.join(temp, "custom-notes");
    settings.set("storagePath", custom);
    await activate(context);
    assert.equal(labelSettings.get('patterns')[`${custom}/**/index.md`], '${dirname}', '保存先の変更に対応する');
    assert.equal(labelSettings.get('patterns')['**/page.tsx'], '${dirname}/page');
    assert.equal(
      views.get("fnote.notes").treeDataProvider.getChildren().length,
      0,
    );
    inputs.push("共通ノート");
    await run("add");
    assert.equal(
      await fs.readFile(path.join(custom, "共通ノート/index.md"), "utf8"),
      "# 共通ノート\n\n",
    );
    for (const subscription of context.subscriptions) subscription.dispose();
    context.subscriptions.length = 0;
    api.workspace.workspaceFolders = undefined;
    await activate(context);
    assert.deepEqual(
      views
        .get("fnote.notes")
        .treeDataProvider.getChildren()
        .map((n) => n.name),
      ["共通ノート"],
    );
    assert.equal(errors.length, 0);
  } finally {
    Module._load = original;
    for (const subscription of context.subscriptions) subscription.dispose();
    await fs.rm(temp, { recursive: true, force: true });
  }
});
