import * as vscode from 'vscode';
import { NotesView } from './notesView';
import type { DropPosition, NoteEdit } from './notesView';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { displayTagChoices, filterNotesByDisplayTags, markdownLinkColor, noteAppearance, tagAppearance, parseHeadings, parseTags, formatWorkMinutes, minutesForDate, timeTagStartMinutes, planNoteDrop, renderTagText, searchNotes, styleFor, tagTree, matchesTag, within, filterTree, matchingHeadings, matchingLines, validateName, escapeHtml as h } from './core';
import type { Attachment, Note, TagNode, TagHierarchy, TagStyles, HeadingMatch, ContentMatch, TagMatch } from './core';
import { headingFavoriteUpdates, isHeadingFavorite, mergeFavoriteIds, relocateFavorite, resolveFavoriteHeading, type HeadingFavorite } from './favorites';
import { parseNoteLinks, parseDisplayLinks, INCOMPLETE_TIME_TAG } from './core';
import { linkMark, linkIconUri } from './linkMark';
import { DisplayView, type DisplayTagChange, type DisplayTagAppearance } from './displayView';
import { extendMarkdownPreview, type MarkdownPreviewExtension } from './markdownPreview';

interface NoteStatus {
  archived?: boolean;
  order?: string[];
  favorite?: string[];
  collapsedNotes?: string[];
  collapsedFavorite?: string[];
  showArchived?: boolean;
  showHeadings?: boolean;
  displayTags?: string[];
  showUntagged?: boolean;
}

type DateTagSortMode = 'note' | 'time';
const dateTagSortModes: readonly DateTagSortMode[] = ['note', 'time'];

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'FileNotFound';
}

function markdownAttachmentLink(name: string): string {
  const target = name.split('/').map(part => encodeURIComponent(part).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())).join('/');
  return `[](${target})`;
}

function droppedUri(value: string): vscode.Uri {
  return /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(value) ? vscode.Uri.file(value) : vscode.Uri.parse(value);
}

function validAttachmentPath(name: string): boolean {
  return !!name && !/[\\\x00-\x1f:]/.test(name)
    && name.split('/').every(part => !!part && part !== '.' && part !== '..')
    && name.toLowerCase() !== 'index.md';
}

function headingLine(text: string, fragment: string): number | undefined {
  if (/^L?\d+(?:,\d+)?(?:-L?\d+(?:,\d+)?)?$/i.test(fragment)) return undefined;
  const wanted = fragment.replace(/^_/, '').normalize('NFKC').toLocaleLowerCase();
  const used = new Map<string, number>();
  for (const heading of parseHeadings(text)) {
    const base = heading.title.normalize('NFKC').toLocaleLowerCase()
      .replace(/[\`*_~]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    if (!base) continue;
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const slug = count ? `${base}-${count}` : base;
    if (slug === wanted) return text.slice(0, heading.start).split(/\r?\n/).length;
  }
  return undefined;
}

function isAttachmentLink(note: Note, target: string): boolean {
  if (!target || target.startsWith('/') || /[?#]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target)) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(target); } catch { return false; }
  const relative = path.posix.normalize(decoded);
  if (relative === '.' || relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) return false;
  return (note.attachments ?? []).some(item => item.id === `${note.id}/${relative}`);
}

function resolveStoragePath(setting: string, workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined): string | undefined {
  const workspacePath = workspaceFolders?.[0]?.uri.fsPath;
  if (/\$\{workspace(?:Folder)?\}/.test(setting) && !workspacePath) return undefined;
  const expanded = setting.replace(/\$\{workspace(?:Folder)?\}/g, workspacePath ?? '');
  if (expanded === '~') return os.homedir();
  if (expanded.startsWith('~/')) return path.join(os.homedir(), expanded.slice(2));
  return expanded;
}

export async function activate(context: vscode.ExtensionContext): Promise<MarkdownPreviewExtension> {
  const config = () => vscode.workspace.getConfiguration('fnote');
  const preview: MarkdownPreviewExtension = {
    extendMarkdownIt: md => extendMarkdownPreview(md, () => ({
      tagStyles: config().get<TagStyles>('tagStyles', {}),
      tagColor: config().get<string>('tagColor', '#00BFFF'),
      tagBackgroundColor: config().get<string>('tagBackgroundColor', '')
    }))
  };
  const configuredDateTagSort = (): DateTagSortMode => {
    const value = config().get<string>('dateTagSort', 'note');
    if (value === 'date') return 'time'; // Compatibility with the former Calendar mode.
    return dateTagSortModes.includes(value as DateTagSortMode) ? value as DateTagSortMode : 'note';
  };
  const setting = config().get<string>('storagePath', '~/.fnote');
  const storagePath = resolveStoragePath(setting, vscode.workspace.workspaceFolders);
  if (storagePath === undefined) {
    void vscode.window.showErrorMessage('fnote.storagePath uses ${workspace}, but no workspace folder is open.');
    return preview;
  }
  if (storagePath && !path.isAbsolute(storagePath)) {
    void vscode.window.showErrorMessage('Set fnote.storagePath to an absolute path, a path starting with ~/, or ${workspace}/... . Leave it empty to use the extension storage location.');
    return preview;
  }
  const root = storagePath ? vscode.Uri.file(storagePath) : vscode.Uri.joinPath(context.globalStorageUri, 'notes');
  const uri = (id: string) => vscode.Uri.joinPath(root, ...id.split('/').filter(Boolean));
  const file = (id: string) => vscode.Uri.joinPath(uri(id), 'index.md');
  context.subscriptions.push(vscode.languages.registerDocumentLinkProvider({ language: 'markdown', scheme: 'file' }, {
    async provideDocumentLinks(document) {
      const relative = path.relative(root.fsPath, document.uri.fsPath);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return [];
      const links = await Promise.all(parseNoteLinks(document.getText(), true).map(async link => {
        const external = /^[a-z][a-z\d+.-]*:/i.test(link.target);
        let target = link.target;
        let targetPath = link.target;
        let fragment: string | undefined;
        if (!external) {
          const hash = link.target.indexOf('#');
          const rawPath = hash < 0 ? link.target : link.target.slice(0, hash);
          const rawFragment = hash < 0 ? undefined : link.target.slice(hash + 1);
          if (rawFragment === '') return [];
          try {
            targetPath = decodeURIComponent(rawPath);
            fragment = rawFragment === undefined ? undefined : decodeURIComponent(rawFragment);
          } catch { return []; }
        }
        const range = new vscode.Range(document.positionAt(link.start), document.positionAt(link.end));
        if (external) {
          return [new vscode.DocumentLink(range, vscode.Uri.parse(target))];
        }
        const resolved = targetPath ? vscode.Uri.joinPath(document.uri, '..', targetPath) : document.uri;
        let destination = vscode.Uri.joinPath(resolved, 'index.md');
        if (!targetPath) destination = document.uri;
        else if (!targetPath.endsWith('/')) {
          try {
            const stat = await vscode.workspace.fs.stat(resolved);
            if (stat.type & vscode.FileType.File) destination = resolved;
            else if (!(stat.type & vscode.FileType.Directory)) return [];
          } catch { return []; }
        }
        if (fragment !== undefined) {
          const text = destination.toString() === document.uri.toString()
            ? document.getText()
            : notes.find(note => file(note.id).toString() === destination.toString())?.text;
          const line = text === undefined ? undefined : headingLine(text, fragment);
          destination = destination.with({ fragment: line === undefined ? fragment : `L${line}` });
        }
        return [new vscode.DocumentLink(range, destination)];
      }));
      return links.flat();
    }
  }));
  context.subscriptions.push(vscode.languages.registerDocumentDropEditProvider({ language: 'markdown', scheme: 'file', pattern: new vscode.RelativePattern(root, '**/index.md') }, {
    async provideDocumentDropEdits(document, position, dataTransfer, token) {
      const relative = path.relative(root.fsPath, document.uri.fsPath);
      if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || path.basename(relative) !== 'index.md' || path.dirname(relative) === '.') return;
      const noteId = path.dirname(relative).split(path.sep).join('/');
      const files: { name: string; contents: Uint8Array | vscode.DataTransferFile }[] = [];
      for (const [, item] of dataTransfer) {
        const dropped = item.asFile();
        if (dropped && !files.some(file => file.name === dropped.name)) files.push({ name: dropped.name, contents: dropped });
      }
      const uriList = dataTransfer.get('text/uri-list') ?? dataTransfer.get('text/plain');
      if (uriList) {
        for (const value of (await uriList.asString()).split(/\r?\n/).map(value => value.trim()).filter(value => value && !value.startsWith('#'))) {
          if (!/^(?:file:\/\/|[a-zA-Z]:[\\/]|\/)/.test(value)) continue;
          const source = droppedUri(value);
          let stat;
          try { stat = await vscode.workspace.fs.stat(source); } catch { continue; }
          if (!(stat.type & vscode.FileType.File)) continue;
          const name = path.basename(source.fsPath || source.path);
          if (name && !files.some(file => file.name === name)) files.push({ name, contents: await vscode.workspace.fs.readFile(source) });
        }
      }
      if (!files.length) return;
      const edit = new vscode.WorkspaceEdit();
      const links: string[] = [];
      for (const dropped of files) {
        if (token?.isCancellationRequested) return;
        if (!validAttachmentPath(dropped.name) || dropped.name.includes('/')) throw new Error('Invalid attachment name: ' + dropped.name);
        const destination = vscode.Uri.joinPath(uri(noteId), dropped.name);
        // Resolve bytes while the drag data is valid, and create only if this edit is applied.
        const contents = 'data' in dropped.contents ? await dropped.contents.data() : dropped.contents;
        edit.createFile(destination, { contents, overwrite: false });
        links.push(markdownAttachmentLink(dropped.name));
      }
      if (token?.isCancellationRequested) return;
      const result = new vscode.DocumentDropEdit(links.join('\n'));
      // New VS Code versions expose these fields; older versions ignore them.
      Object.assign(result, { title: 'Copy attachments into fnote', kind: { value: 'fnote.attachment' } });
      result.additionalEdit = edit;
      return result;
    }
  }));
  let notes: Note[] = [];
  const savedFirstLines = new Map<string, string>();
  const pendingTitleRenames = new Set<{ id: string }>();
  const firstLine = (text: string): string => text.split('\n', 1)[0].replace(/\r$/, '').replace(/^\uFEFF/, '');
  let panel: vscode.WebviewPanel | undefined;
  let lastResultsContent: string | undefined;
  let activeTag: string | undefined;
  let activeQuery: string | undefined;
  let dateTagSortOverride: DateTagSortMode | undefined;
  const currentDateTagSort = (): DateTagSortMode => dateTagSortOverride ?? configuredDateTagSort();
  const decorationTypes = new Map<string, vscode.TextEditorDecorationType>();
  let decoratedEditors = new Set<vscode.TextEditor>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const legacyOrderKey = `order:${root.toString()}`;
  let legacyOrder = context.globalState.get<string[]>(legacyOrderKey, []).filter(id => typeof id === 'string');
  let order: string[] = [];
  const legacyFavoriteKey = `favorite:${root.toString()}`;
  const legacyFavoriteIds = context.globalState.get<unknown>(legacyFavoriteKey);
  let favoriteIds: string[] = [];
  let favoriteQueue = Promise.resolve();
  let tagOrder = context.globalState.get<string[]>(`tagOrder:${root.toString()}`, []);
  const events = new vscode.EventEmitter<void>();
  const tagEvents = new vscode.EventEmitter<void>();
  const guard = <Args extends unknown[], Result>(fn: (...args: Args) => Result) => async (...args: Args): Promise<Awaited<Result> | undefined> => {
    try { return await fn(...args); }
    catch (error) { void vscode.window.showErrorMessage(`fnote: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const configureNoteTabLabels = async (): Promise<void> => {
    const labels = vscode.workspace.getConfiguration('workbench.editor.customLabels');
    // Match only this note storage. Escape glob operators in folder names.
    const base = root.path.replace(/\/$/, '').replace(/[\[\]{}*?]/g, character => `[${character}]`);
    const pattern = `${base}/**/index.md`;
    const inspected = labels.inspect<Record<string, string>>('patterns');
    const hasWorkspaceRule = inspected?.workspaceValue?.[pattern] !== undefined;
    const target = hasWorkspaceRule ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    const patterns = (hasWorkspaceRule ? inspected?.workspaceValue : inspected?.globalValue) ?? {};
    if (patterns[pattern] !== '${dirname}') {
      await labels.update('patterns', { ...patterns, [pattern]: '${dirname}' }, target);
    }
    if (!labels.get<boolean>('enabled', true)) {
      const enabled = labels.inspect<boolean>('enabled');
      await labels.update('enabled', true, enabled?.workspaceValue !== undefined
        ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
    }
  };
  const statusFile = (id: string) => vscode.Uri.joinPath(uri(id), '.status');
  // Older hosts prune unknown IDs from .status.favorite, and discard unknown
  // fields when rewriting .status. Keep heading references in a separate file.
  const headingFavoritesFile = vscode.Uri.joinPath(root, '.favorite-headings');
  const readHeadingFavorites = async (): Promise<HeadingFavorite[]> => {
    try {
      const value: unknown = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(headingFavoritesFile)).toString('utf8'));
      if (!Array.isArray(value)) throw new Error('Invalid heading favorites file.');
      return value.filter((entry): entry is HeadingFavorite => entry && typeof entry.id === 'string'
        && isHeadingFavorite(entry.id) && Number.isSafeInteger(entry.index) && entry.index >= 0);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  };
  const readStatus = async (id: string): Promise<NoteStatus> => {
    try {
      const value = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(statusFile(id))).toString('utf8')) as Record<string, unknown>;
      return {
        ...(typeof value.archived === 'boolean' ? { archived: value.archived } : {}),
        ...(typeof value.showArchived === 'boolean' ? { showArchived: value.showArchived } : {}),
        ...(typeof value.showHeadings === 'boolean' ? { showHeadings: value.showHeadings } : {}),
        ...(Array.isArray(value.displayTags) ? { displayTags: value.displayTags.filter((item): item is string => typeof item === 'string') } : {}),
        ...(typeof value.showUntagged === 'boolean' ? { showUntagged: value.showUntagged } : {}),
        ...(Array.isArray(value.order) ? { order: value.order.filter((item): item is string => typeof item === 'string') } : {}),
        ...(Array.isArray(value.favorite) ? { favorite: value.favorite.filter((item): item is string => typeof item === 'string') } : {}),
        ...(Array.isArray(value.collapsedNotes) ? { collapsedNotes: value.collapsedNotes.filter((item): item is string => typeof item === 'string') } : {}),
        ...(Array.isArray(value.collapsedFavorite) ? { collapsedFavorite: value.collapsedFavorite.filter((item): item is string => typeof item === 'string') } : {}),
      };
    } catch {
      return {};
    }
  };
  const statusWrites = new Map<string, Promise<void>>();
  const writeStatus = async (id: string, patch: NoteStatus | ((current: NoteStatus) => NoteStatus | undefined | Promise<NoteStatus | undefined>)): Promise<void> => {
    // Root order, favorites, and expansion state share a file; merge patches in write order.
    const operation = (statusWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const current = await readStatus(id);
      const update = typeof patch === 'function' ? await patch(current) : patch;
      if (update) await vscode.workspace.fs.writeFile(statusFile(id), Buffer.from(`${JSON.stringify({ ...current, ...update })}\n`));
    });
    statusWrites.set(id, operation);
    try { await operation; }
    finally { if (statusWrites.get(id) === operation) statusWrites.delete(id); }
  };
  const rootStatus = await readStatus('');
  let showArchived = rootStatus.showArchived ?? true;
  let showHeadings = rootStatus.showHeadings ?? true;
  let selectedDisplayTags = rootStatus.displayTags === undefined ? undefined : [...new Set(rootStatus.displayTags)];
  let showUntagged = rootStatus.showUntagged ?? true;
  const savedFavorites = rootStatus.favorite;
  if (savedFavorites !== undefined) favoriteIds = [...new Set(savedFavorites)];
  else if (Array.isArray(legacyFavoriteIds)) {
    favoriteIds = [...new Set(legacyFavoriteIds.filter((id): id is string => typeof id === 'string'))];
    await vscode.workspace.fs.createDirectory(root);
    await writeStatus('', { favorite: favoriteIds });
  }
  if (legacyFavoriteIds !== undefined) await context.globalState.update(legacyFavoriteKey, undefined);
  const writeArchiveStatus = async (id: string, archived: boolean): Promise<void> => {
    await writeStatus(id, { archived });
  };
  const readArchiveStatus = async (id: string): Promise<boolean | undefined> => {
    return (await readStatus(id)).archived;
  };
  const writeNoteOrder = async (ids: readonly string[]): Promise<void> => {
    const grouped = new Map<string, string[]>();
    for (const id of ids) {
      const parent = path.posix.dirname(id) === '.' ? '' : path.posix.dirname(id);
      const names = grouped.get(parent) ?? [];
      names.push(path.posix.basename(id));
      grouped.set(parent, names);
    }
    await Promise.all([...grouped].map(([parent, names]) => writeStatus(parent, { order: names })));
  };
  const appearance = (n: Note) => n.archived
    ? { mark: config().get<string>('archiveMark', '$(archive)'), color: config().get<string>('archiveColor', '#808080') || undefined }
    : noteAppearance(n.tags, config().get<TagStyles>('tagStyles', {}), config().get<string>('untaggedNoteMark', '$(note)'), config().get<string>('defaultTagMark', '$(circle-filled-compact)'), config().get<TagHierarchy>('tagHierarchy', {}));
  const headingAppearance = (tags: readonly TagMatch[]) => {
    const result = noteAppearance(tags, config().get<TagStyles>('tagStyles', {}), '', config().get<string>('defaultTagMark', '$(circle-filled-compact)'), config().get<TagHierarchy>('tagHierarchy', {}));
    return result.mark ? result : undefined;
  };
  const tagsInSubtree = (note: Note) => notes.filter(child => within(child.id, note.id)).flatMap(child => child.tags);
  const noteAppearanceInSubtree = (note: Note) => appearance({ ...note, tags: tagsInSubtree(note) });
  const outlineMark = () => {
    const mark = linkMark(config().get<string>('headingMark', '#'));
    return { mark: mark.icon ? `$(${mark.icon})` : mark.text, color: config().get<string>('headingMarkColor', '#808080') || undefined };
  };
  const marks = (n: Note) => noteAppearanceInSubtree(n).mark;
  const children = (parent?: Note) => notes.filter(n => n.parent === (parent?.id || ''));
  const provider: vscode.TreeDataProvider<Note> = {
    onDidChangeTreeData: events.event,
    getChildren: children,
    getParent: n => notes.find(p => p.id === n.parent),
    getTreeItem: n => {
      const item = new vscode.TreeItem(`${marks(n)}${marks(n) ? ' ' : ''}${n.name}`, children(n).length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
      item.id = n.id; item.contextValue = n.archived ? 'archivedNote' : 'note'; item.tooltip = n.id;
      item.command = { command: 'fnote.open', title: 'Open', arguments: [n.id] };
      return item;
    }
  };
  let dropQueue = Promise.resolve();
  const tree = new NotesView(provider, context.extensionUri, (id, target, position) => {
    const operation = dropQueue.catch(() => {}).then(() => dropItem(id, target, position));
    dropQueue = operation;
    return operation;
  }, false, note => {
    const mark = marks(note);
    return `${mark ? `${mark} ` : ''}${note.name}`;
  }, note => noteAppearanceInSubtree(note), headingAppearance, outlineMark, () => {
    const mark = linkMark(config().get<string>('attachmentMark', '$(attach)'));
    return { mark: mark.icon ? `$(${mark.icon})` : mark.text, color: config().get<string>('attachmentColor', '') || undefined };
  }, applyNoteEdit, undefined, {
    collapsed: rootStatus.collapsedNotes ?? [],
    save: collapsedNotes => writeStatus('', { collapsedNotes }),
  });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('fnote.notes', tree));
  await tree.setShowArchived(showArchived);
  await tree.setShowHeadings(showHeadings);
  await vscode.commands.executeCommand('setContext', 'fnote.showArchived', showArchived);
  const favorite = new NotesView(provider, context.extensionUri,
    (id, target) => reorderFavorite(id, target, 'before'), false, undefined,
    note => noteAppearanceInSubtree(note), headingAppearance, outlineMark, undefined, undefined, () => favoriteIds, {
      collapsed: rootStatus.collapsedFavorite ?? [],
      save: collapsedFavorite => writeStatus('', { collapsedFavorite }),
    });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('fnote.favorite', favorite));
  await favorite.setShowArchived(showArchived);
  await favorite.setShowHeadings(showHeadings);
  const display = new DisplayView({ showArchived, showHeadings }, (setting, value) =>
    queueNoteOperation(() => setting === 'showArchived' ? setShowArchived(value) : setShowHeadings(value)),
    change => queueNoteOperation(() => changeDisplayTags(change)));
  context.subscriptions.push(display, vscode.window.registerWebviewViewProvider('fnote.display', display));
  const availableDisplayTags = () => displayTagChoices(notes, config().get<TagStyles>('tagStyles', {}), config().get<TagHierarchy>('tagHierarchy', {}));
  const displayFilter = (items: Note[]) => filterNotesByDisplayTags(items, selectedDisplayTags, showUntagged,
    config().get<TagStyles>('tagStyles', {}), config().get<TagHierarchy>('tagHierarchy', {}));
  await tree.setTagFilter(displayFilter);
  await favorite.setTagFilter(displayFilter);
  async function updateDisplayTags(): Promise<void> {
    const eligible = new Set(availableDisplayTags());
    const ordered: string[] = [];
    const appearances = new Map<string, DisplayTagAppearance>();
    const styles = config().get<TagStyles>('tagStyles', {});
    const tagHierarchy = config().get<TagHierarchy>('tagHierarchy', {});
    const visit = (nodes: Iterable<TagNode>, depth: number): void => {
      for (const node of sortedTags(nodes)) {
        if (eligible.has(node.tag)) {
          ordered.push(node.tag);
          appearances.set(node.tag, { depth, ...tagAppearance(node.tag, styles,
            config().get<string>('defaultTagMark', '$(circle-filled-compact)'), tagHierarchy) });
        }
        visit(node.children.values(), depth + 1);
      }
    };
    visit(tagTree(notes, tagHierarchy).values(), 0);
    await display.setTags(ordered, selectedDisplayTags, showUntagged, appearances);
  }
  async function changeDisplayTags(change: DisplayTagChange): Promise<void> {
    const available = availableDisplayTags();
    let selected = selectedDisplayTags;
    let untagged = showUntagged;
    if (change.type === 'displayAllTags') {
      selected = change.value ? undefined : [];
      untagged = change.value;
    } else if (change.type === 'displayUntagged') untagged = change.value;
    else {
      if (!available.includes(change.tag)) return;
      const next = new Set(selected ?? available);
      if (change.value) next.add(change.tag);
      else next.delete(change.tag);
      selected = [...next];
    }
    await writeStatus('', { displayTags: selected, showUntagged: untagged });
    selectedDisplayTags = selected;
    showUntagged = untagged;
    await Promise.all([tree.update(notes), favorite.update(notes), updateDisplayTags()]);
  }
  function changeFavorites(change: (ids: string[]) => string[]): Promise<void> {
    const operation = favoriteQueue.catch(() => {}).then(async () => {
      const headings = await readHeadingFavorites();
      let next: string[] = [];
      await writeStatus('', async status => {
        const stored = status.favorite ?? [];
        next = [...new Set(change(mergeFavoriteIds(stored, headings)))];
        const nextHeadings = next.flatMap((id, index) => isHeadingFavorite(id) ? [{ id, index }] : []);
        if (JSON.stringify(nextHeadings) !== JSON.stringify(headings)) {
          // Persist migrated headings before removing their old .status entries.
          await vscode.workspace.fs.writeFile(headingFavoritesFile, Buffer.from(`${JSON.stringify(nextHeadings)}\n`));
        }
        const noteIds = next.filter(id => !isHeadingFavorite(id));
        return noteIds.length !== stored.length || noteIds.some((id, index) => id !== stored[index])
          ? { favorite: noteIds } : undefined;
      });
      favoriteIds = next;
      await favorite.update(notes);
    });
    favoriteQueue = operation;
    return operation;
  }
  async function addFavorite(id: string): Promise<void> {
    if (notes.some(note => note.id === id) || resolveFavoriteHeading(id, notes)) await changeFavorites(ids => [...ids, id]);
  }
  async function reorderFavorite(id: string, target: string | undefined, position: DropPosition): Promise<void> {
    if (position !== 'before' && position !== 'after') return;
    await changeFavorites(ids => {
      if (!ids.includes(id) || target === id || (target !== undefined && !ids.includes(target))) return ids;
      const next = ids.filter(entry => entry !== id);
      const index = target === undefined ? next.length : next.indexOf(target) + (position === 'after' ? 1 : 0);
      next.splice(index, 0, id);
      return next;
    });
  }
  const hierarchy = () => config().get<TagHierarchy>('tagHierarchy', {});
  const sortedTags = (nodes: Iterable<TagNode>) => [...nodes].sort((a, b) => {
    const ai = tagOrder.indexOf(a.tag), bi = tagOrder.indexOf(b.tag);
    return (ai < 0 ? Infinity : ai) - (bi < 0 ? Infinity : bi)
      || a.label.localeCompare(b.label, 'ja', { numeric: true });
  });
  let tagDropQueue = Promise.resolve();
  const tagProvider: vscode.TreeDataProvider<TagNode> = {
    onDidChangeTreeData: tagEvents.event,
    getChildren: n => sortedTags((n?.children || tagTree(notes, hierarchy())).values()),
    getTreeItem: n => {
      const mark = tagAppearance(n.tag, config().get<TagStyles>('tagStyles', {}), config().get<string>('defaultTagMark', '$(circle-filled-compact)'), hierarchy()).mark;
      const item = new vscode.TreeItem(`${mark ? `${mark} ` : ''}${n.label}`, n.children.size ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.id = n.tag; item.tooltip = n.tag === INCOMPLETE_TIME_TAG ? n.tag : `@${n.tag}`;
      item.description = String(notes.filter(note => matchesTag(note, n.tag, hierarchy())).length);
      item.command = { command: 'fnote.filter', title: 'Find by Tag', arguments: [n.tag] };
      return item;
    }
  };
  const tags = new NotesView({
    getChildren: () => [],
    getTreeItem: note => {
      const item = new vscode.TreeItem(note.name);
      item.description = String(notes.filter(n => matchesTag(n, note.id, hierarchy())).length);
      return item;
    }
  }, context.extensionUri, async (id, target, position) => {
    const operation = tagDropQueue.catch(() => {}).then(async () => {
      const rows = await tagRows();
      const tagParent = (key: string) => rows.find(row => row.id === key)?.parent;
      const parent = tagParent(id);
      if (target === id || (target !== undefined && tagParent(target) !== parent)) return;
      if (target !== undefined && position === 'inside') return;
      const siblings = rows.filter(row => row.parent === parent).map(row => row.id);
      if (!siblings.includes(id) || (target !== undefined && !siblings.includes(target))) return;
      const remaining = siblings.filter(key => key !== id);
      remaining.splice(target === undefined ? remaining.length : remaining.indexOf(target) + (position === 'after' ? 1 : 0), 0, id);
      const next = [...tagOrder.filter(key => tagParent(key) !== parent), ...remaining];
      await context.globalState.update(`tagOrder:${root.toString()}`, next);
      tagOrder = next;
      await tags.update(await tagRows());
      await updateDisplayTags();
    });
    tagDropQueue = operation;
    await operation;
  }, true, undefined, note => tagAppearance(note.id, config().get<TagStyles>('tagStyles', {}), config().get<string>('defaultTagMark', '$(circle-filled-compact)'), hierarchy()), undefined);
  async function tagRows(): Promise<Note[]> {
    const rows: Note[] = [];
    async function visit(nodes: Iterable<TagNode>, parent: string): Promise<void> {
      for (const node of sortedTags(nodes)) {
        const item = await tagProvider.getTreeItem(node);
        rows.push({ id: node.tag, parent, name: String(item.label), text: '', tags: [] });
        await visit(node.children.values(), node.tag);
      }
    }
    await visit(tagTree(notes, hierarchy()).values(), '');
    return rows;
  }
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('fnote.tags', tags));
  async function scan() {
    const found: Note[] = [];
    const readEntries = async (id: string): Promise<[string, vscode.FileType][]> => {
      try { return await vscode.workspace.fs.readDirectory(uri(id)); }
      catch (error) { if (isMissing(error)) return []; throw error; }
    };
    const hasIndex = (entries: readonly [string, vscode.FileType][]) => entries.some(([name, type]) => name === 'index.md' && type === vscode.FileType.File);
    async function collectAttachments(id: string, parent: string, entries: readonly [string, vscode.FileType][], output: Attachment[]): Promise<void> {
      output.push({ id, parent, name: path.posix.basename(id), directory: true });
      for (const [name, type] of entries) {
        const child = `${id}/${name}`;
        if (type === vscode.FileType.Directory) await collectAttachments(child, id, await readEntries(child), output);
        else output.push({ id: child, parent: id, name, directory: false });
      }
    }
    async function walkNote(id: string, parent: string, entries: readonly [string, vscode.FileType][], ancestorArchived = false): Promise<void> {
      const explicitArchive = await readArchiveStatus(id);
      const inheritedArchive = ancestorArchived || explicitArchive === true;
      const archived = inheritedArchive && explicitArchive !== false;
      const attachments: Attachment[] = [];
      const childNotes: { id: string; entries: readonly [string, vscode.FileType][] }[] = [];
      for (const [name, type] of entries) {
        if (name === '.status' || (name === 'index.md' && type === vscode.FileType.File)) continue;
        const child = `${id}/${name}`;
        if (type === vscode.FileType.Directory) {
          const childEntries = await readEntries(child);
          if (hasIndex(childEntries)) childNotes.push({ id: child, entries: childEntries });
          else await collectAttachments(child, id, childEntries, attachments);
        } else attachments.push({ id: child, parent: id, name, directory: false });
      }
      const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === file(id).toString());
      const savedText = !open || !savedFirstLines.has(id)
        ? Buffer.from(await vscode.workspace.fs.readFile(file(id))).toString('utf8') : undefined;
      if (!savedFirstLines.has(id)) savedFirstLines.set(id, firstLine(savedText!));
      const text = open ? open.getText() : savedText!;
      found.push({ id, parent, name: parseHeadings(text).find(heading => heading.level === 1)?.title ?? path.posix.basename(id), text, tags: parseTags(text), archived, attachments });
      for (const child of childNotes) await walkNote(child.id, id, child.entries, inheritedArchive);
    }
    const rootEntries = await readEntries('');
    for (const [name, type] of rootEntries) if (type === vscode.FileType.Directory && !name.startsWith('.')) {
      const id = name;
      const entries = await readEntries(id);
      if (hasIndex(entries)) await walkNote(id, '', entries);
    }
    if (disposed) return;
    const statuses = new Map<string, NoteStatus>();
    await Promise.all(['', ...found.map(note => note.id)].map(async id => statuses.set(id, await readStatus(id))));
    const legacyByParent = new Map<string, string[]>();
    for (const id of legacyOrder) {
      const parent = path.posix.dirname(id) === '.' ? '' : path.posix.dirname(id);
      const names = legacyByParent.get(parent) ?? [];
      names.push(path.posix.basename(id));
      legacyByParent.set(parent, names);
    }
    const byParent = new Map<string, Note[]>();
    for (const note of found) {
      const siblings = byParent.get(note.parent) ?? [];
      siblings.push(note);
      byParent.set(note.parent, siblings);
    }
    const ordered: Note[] = [];
    const visit = (parent: string): void => {
      const preferred = statuses.get(parent)?.order ?? legacyByParent.get(parent) ?? [];
      const rank = new Map(preferred.map((name, index) => [name, index]));
      const siblings = [...(byParent.get(parent) ?? [])].sort((a, b) => {
        const ai = rank.get(path.posix.basename(a.id)), bi = rank.get(path.posix.basename(b.id));
        return (ai === undefined ? Infinity : ai) - (bi === undefined ? Infinity : bi)
          || a.id.localeCompare(b.id, 'ja', { numeric: true });
      });
      for (const note of siblings) { ordered.push(note); visit(note.id); }
    };
    visit('');
    const previousNotes = notes;
    const previousById = new Map(previousNotes.map(note => [note.id, note]));
    const headingUpdates = new Map<string, string | undefined>();
    for (const note of ordered) {
      const previous = previousById.get(note.id);
      if (previous) for (const [id, target] of headingFavoriteUpdates(previous, note)) headingUpdates.set(id, target);
    }
    notes = ordered;
    const existingIds = new Set(notes.map(note => note.id));
    for (const id of savedFirstLines.keys()) if (!existingIds.has(id)) savedFirstLines.delete(id);
    order = ordered.map(note => note.id);
    if (legacyOrder.length) {
      await writeNoteOrder(order);
      legacyOrder = [];
      await context.globalState.update(legacyOrderKey, undefined);
    }
    try {
      await changeFavorites(ids => ids.flatMap(id => {
        const target = headingUpdates.has(id) ? headingUpdates.get(id) : id;
        return target && (notes.some(note => note.id === target) || resolveFavoriteHeading(target, notes)) ? [target] : [];
      }));
    } catch (error) {
      // Keep the old text available to retry a rename if persistence fails.
      notes = previousNotes;
      throw error;
    }
    await updateDisplayTags();
    events.fire(); tagEvents.fire(); await tree.update(notes); await tags.update(await tagRows()); decorate(); renderResults();
  }
  let refreshQueue = Promise.resolve();
  function queueNoteOperation(operation: () => Promise<void>): Promise<void> {
    const pending = refreshQueue.catch(() => {}).then(operation);
    refreshQueue = pending;
    return pending;
  }
  function refresh() { return queueNoteOperation(scan); }
  function schedule() { clearTimeout(timer); timer = setTimeout(guard(refresh), 180); }
  function decorate() {
    const styles = config().get<TagStyles>('tagStyles', {});
    const linkColor = markdownLinkColor(
      vscode.workspace.getConfiguration('editor').get('tokenColorCustomizations'),
      vscode.workspace.getConfiguration('workbench').get<string>('colorTheme', '')
    ) ?? new vscode.ThemeColor('textLink.foreground');
    const visibleEditors = vscode.window.visibleTextEditors.filter(editor => notes.some(n => file(n.id).toString() === editor.document.uri.toString()));
    const rangesByEditor = new Map<vscode.TextEditor, Map<vscode.TextEditorDecorationType, vscode.Range[]>>();
    const getDecoration = (key: string, options: vscode.DecorationRenderOptions): vscode.TextEditorDecorationType => {
      let decoration = decorationTypes.get(key);
      if (!decoration) {
        decoration = vscode.window.createTextEditorDecorationType(options);
        decorationTypes.set(key, decoration);
      }
      return decoration;
    };
    const addRanges = (editor: vscode.TextEditor, decoration: vscode.TextEditorDecorationType, ranges: vscode.Range[]): void => {
      const byDecoration = rangesByEditor.get(editor) ?? new Map<vscode.TextEditorDecorationType, vscode.Range[]>();
      byDecoration.set(decoration, [...(byDecoration.get(decoration) ?? []), ...ranges]);
      rangesByEditor.set(editor, byDecoration);
    };
    const colorKey = (color: string | vscode.ThemeColor): string => typeof color === 'string' ? color : `theme:${color.toString()}`;
    for (const editor of visibleEditors) {
      const groups = new Map<string, { color: string; backgroundColor: string; ranges: vscode.Range[] }>();
      for (const tag of parseTags(editor.document.getText())) {
        const style = styleFor(tag.tag, styles);
        const color = style.color || config().get<string>('tagColor', '#00BFFF');
        const backgroundColor = style.backgroundColor ?? config().get<string>('tagBackgroundColor', '');
        const key = JSON.stringify([color, backgroundColor]);
        if (!groups.has(key)) groups.set(key, { color, backgroundColor, ranges: [] });
        groups.get(key)!.ranges.push(new vscode.Range(editor.document.positionAt(tag.start), editor.document.positionAt(tag.end)));
      }
      for (const { color, backgroundColor, ranges } of groups.values()) {
        const decoration = getDecoration(`tag:${JSON.stringify([color, backgroundColor])}`, { color, backgroundColor: backgroundColor || undefined });
        addRanges(editor, decoration, ranges);
      }
      const hidden: vscode.Range[] = [];
      const note = notes.find(item => file(item.id).toString() === editor.document.uri.toString());
      const linkGroups = new Map<string, { mark: ReturnType<typeof linkMark>; color: string | vscode.ThemeColor; ranges: vscode.Range[] }>();
      for (const link of parseDisplayLinks(editor.document.getText())) {
        const range = new vscode.Range(editor.document.positionAt(link.start), editor.document.positionAt(link.end));
        if (editor.selections.some(selection => range.intersection(selection))) continue;
        const attachmentLink = note ? isAttachmentLink(note, link.target) : false;
        const mark = linkMark(config().get<string>(attachmentLink ? 'attachmentMark' : 'linkMark', attachmentLink ? '$(attach)' : '$(link-external)'));
        const color = attachmentLink ? (config().get<string>('attachmentColor', '') || linkColor) : linkColor;
        const group = attachmentLink ? 'attachment' : 'link';
        if (!linkGroups.has(group)) linkGroups.set(group, { mark, color, ranges: [] });
        linkGroups.get(group)!.ranges.push(new vscode.Range(editor.document.positionAt(link.displayStart), editor.document.positionAt(link.displayEnd)));
        if (link.start < link.displayStart) hidden.push(new vscode.Range(range.start, editor.document.positionAt(link.displayStart)));
        if (link.displayEnd < link.end) hidden.push(new vscode.Range(editor.document.positionAt(link.displayEnd), range.end));
      }
      for (const [group, { mark, color, ranges }] of linkGroups) {
        const before: vscode.ThemableDecorationAttachmentRenderOptions | undefined = mark.icon
          ? {
            contentText: '\u00a0', color, width: '1em', height: '1em', margin: '0 0.25em 0 0',
            textDecoration: `none; display:inline-block; vertical-align:-0.35em; background-color:currentColor; mask:url("${linkIconUri(mark.icon)}") center / contain no-repeat`
          }
          : mark.text ? { contentText: mark.text, color, margin: '0 0.25em 0 0' } : undefined;
        const decoration = getDecoration(`link:${JSON.stringify([group, colorKey(color), mark])}`, { color, before });
        addRanges(editor, decoration, ranges);
      }
      if (hidden.length) addRanges(editor, getDecoration('hidden', { textDecoration: 'none; display: none' }), hidden);
    }
    const usedDecorations = new Set([...rangesByEditor.values()].flatMap(ranges => [...ranges.keys()]));
    for (const [key, decoration] of decorationTypes) {
      if (usedDecorations.has(decoration)) continue;
      decoration.dispose();
      decorationTypes.delete(key);
    }
    const editors = new Set([...decoratedEditors, ...visibleEditors]);
    for (const editor of editors) {
      const ranges = rangesByEditor.get(editor);
      for (const decoration of usedDecorations) editor.setDecorations(decoration, ranges?.get(decoration) ?? []);
    }
    decoratedEditors = new Set(visibleEditors);
  }
  async function open(id: string, offset?: number, preserveFocus = false) {
    if (!notes.some(n => n.id === id)) return;
    await guard(configureNoteTabLabels)();
    try { await vscode.workspace.fs.stat(file(id)); }
    catch (error) { if (!isMissing(error)) throw error; await vscode.workspace.fs.writeFile(file(id), Buffer.from('')); }
    const doc = await vscode.workspace.openTextDocument(file(id));
    const position = offset === undefined ? undefined : doc.positionAt(offset);
    await vscode.window.showTextDocument(doc, {
      preview: false, preserveFocus,
      ...(position ? { selection: new vscode.Range(position, position) } : {})
    });
    const note = notes.find(n => n.id === id);
    if (note) await tree.reveal(note);
  }
  const selected = (n?: Note) => notes.find(note => note.id === n?.id) || tree.selection[0];
  async function add(parent = '') {
    if (await tree.startCreate(parent)) return;
    const name = await vscode.window.showInputBox({ prompt: 'Note name', validateInput: validateName });
    if (name) await applyNoteEdit({ mode: 'create', parent, name });
  }
  async function createNote(parent: string, name: string): Promise<void> {
    const id = parent ? `${parent}/${name}` : name;
    await ensureAbsent(id);
    await vscode.workspace.fs.createDirectory(uri(id));
    await vscode.workspace.fs.writeFile(file(id), Buffer.from(`# ${name}\n\n`));
    await refresh(); await writeNoteOrder(order); await open(id);
  }
  async function applyNoteEdit(edit: NoteEdit): Promise<void> {
    const validation = validateName(edit.name);
    if (validation) throw new Error(validation);
    if (edit.mode === 'create') {
      const parent = edit.parent ?? '';
      if (parent && !notes.some(note => note.id === parent)) throw new Error('The parent note no longer exists.');
      await createNote(parent, edit.name);
      return;
    }
    const note = notes.find(item => item.id === edit.id);
    if (!note) {
      const item = attachment(edit.id ?? '');
      if (!item) return;
      await relocate(item.id, `${item.parent}/${edit.name}`);
      return;
    }
    const destination = note.parent ? `${note.parent}/${edit.name}` : edit.name;
    await relocate(note.id, destination, edit.name);
    const renamed = notes.find(item => item.id === destination);
    if (renamed) await tree.reveal(renamed);
  }
  async function ensureAbsent(id: string) {
    try { await vscode.workspace.fs.stat(uri(id)); } catch (error) { if (isMissing(error)) return; throw error; }
    throw new Error('A note with the same name already exists.');
  }
  const attachment = (id: string) => notes.flatMap(note => note.attachments ?? []).find(item => item.id === id);
  async function copyAttachments(noteId: string, sources: vscode.Uri[]): Promise<void> {
    if (!notes.some(note => note.id === noteId)) return;
    for (const source of sources) {
      const name = path.basename(source.fsPath || source.path);
      if (!name || name === '.' || name === path.sep) continue;
      await vscode.workspace.fs.copy(source, vscode.Uri.joinPath(uri(noteId), name), { overwrite: false });
    }
    await refresh();
  }
  async function receiveAttachmentFiles(noteId: string, value: unknown): Promise<void> {
    if (!notes.some(note => note.id === noteId)) return;
    if (!Array.isArray(value) || !value.length) throw new Error('No attachment files received.');
    const entries: { name: string; directory: boolean; data: Uint8Array }[] = [];
    const seen = new Set<string>();
    for (const entry of value) {
      if (!entry || typeof entry.name !== 'string' || !validAttachmentPath(entry.name) || seen.has(entry.name)
        || (entry.directory !== true && (!Array.isArray(entry.data) || !entry.data.every((byte: unknown) => typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 255)))) {
        throw new Error('Invalid dropped attachment.');
      }
      seen.add(entry.name);
      entries.push({ name: entry.name, directory: entry.directory === true, data: Uint8Array.from(entry.data ?? []) });
    }
    for (const name of new Set(entries.map(entry => entry.name.split('/')[0]))) {
      try { await vscode.workspace.fs.stat(vscode.Uri.joinPath(uri(noteId), name)); }
      catch (error) { if (isMissing(error)) continue; throw error; }
      throw new Error(`Attachment "${name}" already exists.`);
    }
    const edit = new vscode.WorkspaceEdit();
    for (const entry of entries) {
      if (!entry.directory) edit.createFile(vscode.Uri.joinPath(uri(noteId), entry.name), { contents: entry.data, overwrite: false });
    }
    try {
      if (entries.some(entry => !entry.directory) && !await vscode.workspace.applyEdit(edit)) throw new Error('Could not create attachments.');
      for (const entry of entries) if (entry.directory) await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri(noteId), entry.name));
    } finally { await refresh(); }
  }
  async function addAttachment(note?: Note): Promise<void> {
    if (!note) return;
    const sources = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: true, openLabel: 'Add Attachment' });
    if (sources?.length) await copyAttachments(note.id, sources);
  }
  async function openAttachment(id: string): Promise<void> {
    const item = attachment(id);
    if (!item) return;
    const target = uri(id);
    if (item.directory) await vscode.commands.executeCommand('revealFileInOS', target);
    else await vscode.commands.executeCommand('vscode.open', target);
  }
  async function deleteAttachment(id?: string): Promise<void> {
    if (!id) return;
    const item = attachment(id);
    if (!item) return;
    if (await vscode.window.showWarningMessage(`Delete attachment "${item.name}"?`, { modal: true }, 'Delete') !== 'Delete') return;
    const edit = new vscode.WorkspaceEdit(); edit.deleteFile(uri(id), { recursive: item.directory });
    if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not delete the attachment.');
    await refresh();
  }
  async function updateNoteLinks(edit: vscode.WorkspaceEdit, id: string, destination: string): Promise<void> {
    const movedPaths = [
      ...notes.filter(note => within(note.id, id)).map(note => note.id),
      ...notes.flatMap(note => note.attachments ?? []).filter(item => within(item.id, id)).map(item => item.id),
    ];
    const movedIds = new Map(movedPaths.map(source => [source, destination + source.slice(id.length)]));
    const attachmentIds = new Set(notes.flatMap(note => (note.attachments ?? []).map(attachment => attachment.id)));
    for (const source of notes) {
      const document = await vscode.workspace.openTextDocument(file(source.id));
      const text = document.getText();
      const newSource = movedIds.get(source.id) ?? source.id;
      const sourceMoved = movedIds.has(source.id);
      for (const link of parseDisplayLinks(text).reverse()) {
        const sourceText = text.slice(link.start, link.end);
        if (!sourceText.startsWith('[') || link.target.startsWith('/') || /[?#]/.test(link.target) || /^[a-z][a-z\d+.-]*:/i.test(link.target)) continue;
        let decoded: string;
        try { decoded = decodeURIComponent(link.target); } catch { continue; }
        const resolved = path.posix.normalize(path.posix.join(source.id, decoded));
        const explicitIndex = decoded === 'index.md' || decoded.endsWith('/index.md');
        const targetId = resolved.endsWith('/index.md')
          ? resolved.slice(0, -'/index.md'.length)
          : resolved.replace(/\/+$/, '');
        const oldTarget = notes.find(note => note.id === targetId);
        if (!oldTarget && !attachmentIds.has(targetId)) continue;
        const oldTargetPath = oldTarget
          ? explicitIndex ? `${oldTarget.id}/index.md` : oldTarget.id
          : targetId;
        const targetMoved = within(oldTargetPath, id);
        if (sourceMoved === targetMoved) continue;
        const newTarget = targetMoved ? destination + oldTargetPath.slice(id.length) : oldTargetPath;
        const trailingSlash = decoded.endsWith('/');
        let replacement = path.posix.relative(newSource, newTarget) || (explicitIndex ? 'index.md' : '.');
        if (trailingSlash && !replacement.endsWith('/')) replacement += '/';
        if (link.target.startsWith('./') && !replacement.startsWith('.')) replacement = `./${replacement}`;
        if (/%[\da-f]{2}/i.test(link.target)) replacement = replacement.split('/').map(part => encodeURIComponent(part)).join('/');
        if (replacement !== link.target) edit.replace(document.uri, new vscode.Range(document.positionAt(link.targetStart), document.positionAt(link.targetEnd)), replacement);
      }
    }
  }
  function relocate(id: string, destination: string, title?: string): Promise<void> {
    return queueNoteOperation(() => performRelocation(id, destination, title));
  }
  async function performRelocation(id: string, destination: string, title?: string) {
    if (id === destination && title === undefined) return;
    if (id !== destination) await ensureAbsent(destination);
    const edit = new vscode.WorkspaceEdit();
    if (id !== destination) await updateNoteLinks(edit, id, destination);
    if (title !== undefined) {
      const doc = await vscode.workspace.openTextDocument(file(id));
      const text = doc.getText();
      const heading = parseHeadings(text).find(item => item.level === 1);
      const start = heading?.start ?? 0;
      const newline = text.indexOf('\n', start);
      const end = heading ? (newline < 0 ? text.length : newline) : 0;
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(start), doc.positionAt(end)),
        heading ? `# ${title}${text[end - 1] === '\r' ? '\r' : ''}` : `# ${title}${eol}${eol}`);
    }
    if (id !== destination) edit.renameFile(uri(id), uri(destination), { overwrite: false });
    if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not move the note.');
    if (id !== destination) {
      for (const [entry, line] of [...savedFirstLines]) {
        if (!within(entry, id)) continue;
        savedFirstLines.delete(entry);
        savedFirstLines.set(destination + entry.slice(id.length), line);
      }
      for (const pending of pendingTitleRenames) {
        if (within(pending.id, id)) pending.id = destination + pending.id.slice(id.length);
      }
    }
    if (id !== destination) await changeFavorites(ids => ids.map(entry => relocateFavorite(entry, id, destination)));
    order = order.map(entry => within(entry, id) ? destination + entry.slice(id.length) : entry);
    await writeNoteOrder(order);
    await scan();
  }
  function renameFromSavedTitle(document: vscode.TextDocument): Promise<void> | undefined {
    const note = notes.find(item => file(item.id).toString() === document.uri.toString());
    if (!note) return;
    const line = firstLine(document.getText());
    const previous = savedFirstLines.get(note.id);
    savedFirstLines.set(note.id, line);
    if (previous === undefined || previous === line) return;
    const pending = { id: note.id };
    pendingTitleRenames.add(pending);
    return queueNoteOperation(async () => {
      // A parent move can replace the child's TextDocument. Track the note ID
      // through moves and prefer its current buffer when checking for stale saves.
      const current = notes.find(item => item.id === pending.id);
      if (disposed || !current || !/^ {0,3}#[\t ]+\S/.test(line)) return;
      const open = vscode.workspace.textDocuments.find(item => item.uri.toString() === file(pending.id).toString());
      const text = open?.getText() ?? Buffer.from(await vscode.workspace.fs.readFile(file(pending.id))).toString('utf8');
      if (firstLine(text) !== line) return;
      const name = parseHeadings(line)[0]?.title;
      if (!name || name === path.posix.basename(current.id)) return;
      const validation = validateName(name);
      if (validation) throw new Error(`Could not rename the note folder: ${validation}`);
      const destination = current.parent ? `${current.parent}/${name}` : name;
      // The saved heading is already correct; only move the folder and update
      // references, preserving the document's content and line endings.
      await performRelocation(current.id, destination);
      const renamed = notes.find(item => item.id === destination);
      if (renamed) await tree.reveal(renamed);
    }).finally(() => pendingTitleRenames.delete(pending));
  }
  async function move(id: string, parent: string) {
    if (!notes.some(n => n.id === id) || (parent && !notes.some(n => n.id === parent))) return;
    if (parent && within(parent, id)) throw new Error('Cannot move a note under itself or its descendants.');
    await relocate(id, parent ? `${parent}/${path.posix.basename(id)}` : path.posix.basename(id));
  }
  async function dropNote(id: string, target: string | undefined, position: DropPosition): Promise<void> {
    const plan = planNoteDrop(notes, id, target, position);
    await relocate(id, plan.destination);
    order = plan.order;
    await writeNoteOrder(order);
    await refresh();
    const moved = notes.find(note => note.id === plan.destination);
    if (moved) await tree.reveal(moved);
  }
  async function dropAttachment(id: string, target: string | undefined, position: DropPosition): Promise<void> {
    const source = attachment(id);
    if (!source) throw new Error('Source attachment not found.');
    const targetNote = target ? notes.find(note => note.id === target) : undefined;
    const targetAttachment = target ? attachment(target) : undefined;
    if (target !== undefined && !targetNote && !targetAttachment) throw new Error('Destination not found.');
    if (target && within(target, id)) throw new Error('Cannot move an attachment into itself or its descendants.');
    if (position === 'inside' && targetAttachment && !targetAttachment.directory) throw new Error('A file cannot contain an attachment.');
    const parent = target
      ? position === 'inside' ? target : targetNote?.parent ?? targetAttachment?.parent
      : undefined;
    if (!parent) throw new Error('Attachments must be moved into a note or attachment folder.');
    const destination = `${parent}/${source.name}`;
    if (destination === id) return;
    if (notes.some(note => note.id === destination) || attachment(destination)) throw new Error('An item with the same name already exists.');
    await relocate(id, destination);
    await refresh();
  }
  async function dropItem(id: string, target: string | undefined, position: DropPosition): Promise<void> {
    if (attachment(id)) await dropAttachment(id, target, position);
    else await dropNote(id, target, position);
  }
  function renderResults() {
    if (!panel || (!activeTag && !activeQuery)) return;
    const tag = activeTag ?? '';
    const hits = activeQuery ? searchNotes(notes, activeQuery) : [];
    const hitMap = new Map(hits.map(hit => [hit.note.id, hit]));
    // Archive visibility belongs to List; tag results always search all notes.
    const tagNotes = notes;
    const subset = activeQuery
      ? notes.filter(note => hits.some(hit => within(hit.note.id, note.id)))
      : filterTree(tagNotes, tag, hierarchy());
    const isDateLevel = (value: string): boolean => /^\d{4}(?:\/\d{2}){0,2}$/.test(value);
    interface DateOccurrence { date?: string; time?: number; lineStart: number }
    const dateOccurrences = (note: Note): DateOccurrence[] => {
      const occurrences: DateOccurrence[] = [];
      const seenLines = new Set<number>();
      for (const line of matchingLines(note.text, tag, note.tags, hierarchy())) {
        if (seenLines.has(line.start)) continue;
        seenLines.add(line.start);
        const newline = note.text.indexOf('\n', line.start);
        const end = newline < 0 ? note.text.length : newline;
        const lineTags = note.tags.filter(item => item.start >= line.start && item.start < end);
        const dates = lineTags.filter(item => /^\d{4}\/\d{2}\/\d{2}$/.test(item.tag));
        const date = dates.length === 1 ? dates[0].tag : undefined;
        if (isDateLevel(tag) && (!date || (date !== tag && !date.startsWith(`${tag}/`)))) continue;
        let time: number | undefined;
        for (const item of lineTags) {
          const start = timeTagStartMinutes(item.tag);
          if (start !== undefined && (time === undefined || start < time)) time = start;
        }
        occurrences.push({ date, time, lineStart: line.start });
      }
      return occurrences;
    };
    const dateSortMode = currentDateTagSort();
    const dateSort = !activeQuery && dateSortMode === 'time';
    const orderedSubset = subset;
    const isMatch = (note: Note) => activeQuery ? hitMap.has(note.id) : matchesTag(note, tag, hierarchy());
    const title = activeQuery ? `Search: ${activeQuery}` : tag === INCOMPLETE_TIME_TAG ? tag : `@${tag}`;
    const count = activeQuery ? hits.length : tagNotes.filter(isMatch).length;
    const tagClasses = new Map<string, string>();
    const styles = config().get<TagStyles>('tagStyles', {});
    // Only color-value characters are allowed inside the nonce-protected stylesheet.
    const safeColor = (value: string, fallback: string): string => /^[#a-zA-Z0-9(),.%\s+-]+$/.test(value) ? value : fallback;
    const linkColor = markdownLinkColor(
      vscode.workspace.getConfiguration('editor').get('tokenColorCustomizations'),
      vscode.workspace.getConfiguration('workbench').get<string>('colorTheme', '')
    );
    const attachmentColor = safeColor(config().get<string>('attachmentColor', ''), '');
    const linkCss = `.url{color:${linkColor ?? 'var(--vscode-textLink-foreground)'}}${attachmentColor ? `.attachment-url{color:${attachmentColor}}` : ''}button .url .codicon{color:inherit;font-size:1em;vertical-align:-0.15em;position:static}`;
    const linkMarkHtmlFor = (note: Note, link: ReturnType<typeof parseDisplayLinks>[number]): { html: string; attachment: boolean } => {
      const attachment = isAttachmentLink(note, link.target);
      const mark = linkMark(config().get<string>(attachment ? 'attachmentMark' : 'linkMark', attachment ? '$(attach)' : '$(link-external)'));
      return { attachment, html: mark.icon ? `<i class="codicon codicon-${mark.icon}" aria-hidden="true"></i> ` : mark.text ? `${h(mark.text)} ` : '' };
    };
    const classFor = (tag: string): string => {
      const style = styleFor(tag, styles);
      const color = safeColor(style.color || config().get<string>('tagColor', '#00BFFF'), '#00BFFF');
      const background = safeColor(style.backgroundColor ?? config().get<string>('tagBackgroundColor', ''), '');
      const declaration = `color:${color}${background ? `;background-color:${background}` : ''}`;
      if (!tagClasses.has(declaration)) tagClasses.set(declaration, `tag-color-${tagClasses.size}`);
      return tagClasses.get(declaration)!;
    };
    const fragment = (id: string, start: number, text: string): string => {
      const note = notes.find(note => note.id === id);
      if (!note) return h(text);
      // Use full-document tag ranges so snippets inside code remain uncolored.
      const endOfLine = note.text.indexOf('\n', start);
      const originalLine = note.text.slice(start, endOfLine < 0 ? note.text.length : endOfLine);
      const relative = originalLine.indexOf(text);
      if (relative < 0) return h(text);
      const offset = start + relative;
      const urls = parseDisplayLinks(note.text);
      const tokens = [...note.tags.filter(tag => !urls.some(url => tag.start < url.end && tag.end > url.start)),
        ...urls.map(url => ({ ...url, tag: ':url' }))].sort((a, b) => a.start - b.start);
      const ranges = tokens.filter(tag => tag.start >= offset && tag.end <= offset + text.length)
        .map(tag => ({ ...tag, start: tag.start - offset, end: tag.end - offset }));
      let html = '', cursor = 0;
      for (const token of ranges) {
        html += h(text.slice(cursor, token.start));
        if (token.tag === ':url') {
          const link = urls.find(link => link.start === token.start + offset)!;
          const mark = linkMarkHtmlFor(note, link);
          html += `<span class="url${mark.attachment ? ' attachment-url' : ''}">${mark.html}${h(link.label)}</span>`;
        } else html += `<span class="${classFor(token.tag)}">${h(text.slice(token.start, token.end))}</span>`;
        cursor = token.end;
      }
      return html + h(text.slice(cursor));
    };
    const contentBranch = (id: string, lines: ContentMatch[]): string => lines.length ? `<ul>${lines.map(line => `<li><button title="Go to source line in ${h(id)}" data-id="${h(id)}" data-offset="${line.start}" class="content">${fragment(id, line.start, line.text)}</button></li>`).join('')}</ul>` : '';
    const timeLabel = (minutes: number | undefined): string =>
      minutes === undefined ? '' : `<span class="work-time">(${formatWorkMinutes(minutes)})</span>`;
    const sumMinutes = (values: (number | undefined)[]): number | undefined =>
      values.reduce<number | undefined>((total, value) => value === undefined ? total : (total ?? 0) + value, undefined);
    const headingLines = (heading: HeadingMatch): ContentMatch[] =>
      [...heading.lines, ...heading.children.flatMap(headingLines)];
    const headingMinutes = (id: string, heading: HeadingMatch, contentTag = tag): number | undefined => {
      const note = notes.find(note => note.id === id);
      return activeQuery || !note ? undefined : minutesForDate(note.text, headingLines(heading), contentTag, note.tags);
    };
    const ownMinutes = new Map(subset.map(note => [note.id, activeQuery ? undefined
      : minutesForDate(note.text, matchingLines(note.text, tag, note.tags, hierarchy()), tag, note.tags)]));
    const noteMinutes = (id: string): number | undefined =>
      sumMinutes(subset.filter(note => within(note.id, id)).map(note => ownMinutes.get(note.id)));
    const headingBranch = (id: string, headings: HeadingMatch[], contentTag = tag): string => headings.length ? `<ul>${headings.map(heading => `<li><button title="Go to heading: ${h(heading.title)}" data-id="${h(id)}" data-offset="${heading.start}" class="${heading.matched ? 'match' : 'ancestor'}">${fragment(id, heading.start, heading.title)}</button>${timeLabel(headingMinutes(id, heading, contentTag))}${contentBranch(id, heading.lines.filter(line => line.start !== heading.start))}${headingBranch(id, heading.children, contentTag)}</li>`).join('')}</ul>` : '';
    const noteContent = (note: Note, contentTag = tag): string => {
      if (activeQuery) return contentBranch(note.id, hitMap.get(note.id)?.lines ?? []);
      const headings = matchingHeadings(note.text, contentTag, note.tags, hierarchy());
      const assigned = new Set<number>();
      const collect = (nodes: HeadingMatch[]): void => {
        for (const node of nodes) { node.lines.forEach(line => assigned.add(line.start)); collect(node.children); }
      };
      collect(headings);
      const preamble = matchingLines(note.text, contentTag, note.tags, hierarchy()).filter(line => !assigned.has(line.start));
      // The initial H1 often repeats the note name created by add(). Render its
      // contents directly under the note instead of adding another title row.
      const first = headings[0];
      const initialTitle = first && first.title === note.name
        && note.text.slice(0, first.start).trim() === ''
        && /^ {0,3}#[\t ]/.test(note.text.slice(first.start));
      if (initialTitle) {
        return contentBranch(note.id, preamble)
          + contentBranch(note.id, first.lines.filter(line => line.start !== first.start))
          + headingBranch(note.id, first.children, contentTag)
          + headingBranch(note.id, headings.slice(1), contentTag);
      }
      return contentBranch(note.id, preamble) + headingBranch(note.id, headings, contentTag);
    };
    const noteTitle = (note: Note): string => {
      const title = parseHeadings(note.text).find(heading => heading.level === 1);
      return title ? fragment(note.id, title.start, note.name) : h(note.name);
    };
    const iconColors: string[] = [];
    const markHtml = (note: Note): string => {
      const { mark, color } = appearance(note);
      const icon = /^\$\(([a-z0-9-]+)\)$/.exec(mark);
      if (!icon) return h(mark);
      const index = iconColors.push(safeColor(color || 'inherit', 'inherit')) - 1;
      return `<span aria-hidden="true" class="codicon codicon-${icon[1]} note-icon-${index}"></span>`;
    };
    const timelineMode = dateSort;
    const timelineEvents = new Map<string, { note: Note; occurrence: DateOccurrence }[]>();
    if (timelineMode) {
      for (const note of tagNotes) for (const occurrence of dateOccurrences(note)) {
        const group = timelineEvents.get(occurrence.date ?? '') ?? [];
        group.push({ note, occurrence });
        timelineEvents.set(occurrence.date ?? '', group);
      }
    }
    const timelineNoteMinutes = (note: Note, date: string): number | undefined =>
      minutesForDate(note.text, matchingLines(note.text, date, note.tags, hierarchy()), date, note.tags);
    const timelineBody = timelineMode ? [...timelineEvents.entries()].sort(([a], [b]) => {
      if (!a) return 1;
      if (!b) return -1;
      return a.localeCompare(b);
    }).map(([date, events]) => {
      const ids = new Set(events.map(event => event.note.id));
      const groupNotes = tagNotes.filter(note => ids.has(note.id) || [...ids].some(id => within(id, note.id)));
      const groupMinutes = new Map(groupNotes.map(note => [note.id, timelineNoteMinutes(note, date)]));
      const groupNoteMinutes = (id: string): number | undefined =>
        sumMinutes(groupNotes.filter(note => within(note.id, id)).map(note => groupMinutes.get(note.id)));
      const rows = events.sort((a, b) => (a.occurrence.time ?? Infinity) - (b.occurrence.time ?? Infinity)
        || notes.indexOf(a.note) - notes.indexOf(b.note) || a.occurrence.lineStart - b.occurrence.lineStart).map(({ note, occurrence }) => {
        const path = groupNotes.filter(parent => within(note.id, parent.id))
          .sort((a, b) => a.id.split('/').length - b.id.split('/').length)
          .map(parent => `<button title="Open note: ${h(parent.id)}" data-id="${h(parent.id)}" class="${parent.id === note.id ? 'match' : 'ancestor'}">${markHtml(parent)} ${noteTitle(parent)}</button>${timeLabel(groupNoteMinutes(parent.id))}`);
        const contentTag = date && isDateLevel(tag) ? date : tag;
        const headings = matchingHeadings(note.text, contentTag, note.tags, hierarchy());
        const appendHeadingPath = (nodes: HeadingMatch[]): boolean => {
          for (const heading of nodes) {
            if (!headingLines(heading).some(line => line.start === occurrence.lineStart)) continue;
            const initialTitle = heading === headings[0] && heading.title === note.name
              && note.text.slice(0, heading.start).trim() === ''
              && /^ {0,3}#[\t ]/.test(note.text.slice(heading.start));
            if (!initialTitle) path.push(`<button title="Go to heading: ${h(heading.title)}" data-id="${h(note.id)}" data-offset="${heading.start}" class="ancestor">${fragment(note.id, heading.start, heading.title)}</button>${timeLabel(headingMinutes(note.id, heading, date))}`);
            appendHeadingPath(heading.children);
            return true;
          }
          return false;
        };
        appendHeadingPath(headings);
        const end = note.text.indexOf('\n', occurrence.lineStart);
        const lineEnd = end < 0 ? note.text.length : end;
        const raw = note.text.slice(occurrence.lineStart, lineEnd);
        const listPrefix = /^\s*(?:[-+*]|\d+[.)])[\t ]+(?:\[[ xX]\][\t ]+)?/.exec(raw);
        const contentStart = occurrence.lineStart + (listPrefix?.[0].length ?? 0);
        const dateTimeTags = note.tags.filter(item => item.start >= contentStart && item.end <= lineEnd
          && (item.tag === date || /^(?:\d{2}:\d{2}(?:-(?:\d{2}:\d{2})?)?|\d+[mh])$/.test(item.tag)));
        const leading = [...dateTimeTags].sort((a, b) => Number(b.tag === date) - Number(a.tag === date) || a.start - b.start)
          .map(item => fragment(note.id, occurrence.lineStart, note.text.slice(item.start, item.end)));
        const remaining: string[] = [];
        let cursor = contentStart;
        for (const item of dateTimeTags.sort((a, b) => a.start - b.start)) {
          const text = note.text.slice(cursor, item.start).trim();
          if (text) remaining.push(fragment(note.id, occurrence.lineStart, text));
          cursor = item.end;
        }
        const tail = note.text.slice(cursor, lineEnd).trim();
        if (tail) remaining.push(fragment(note.id, occurrence.lineStart, tail));
        return `<li class="timeline-row"><button title="Go to source line in ${h(note.id)}" data-id="${h(note.id)}" data-offset="${occurrence.lineStart}" class="content">${[...leading, ...remaining].join(' ')}</button> ${path.join(' / ')}</li>`;
      }).join('');
      return `<section class="date-group"><h2>${h(date || 'No date')}</h2><ul>${rows}</ul></section>`;
    }).join('') : '';
    const branch = (parent: string): string => `<ul>${orderedSubset.filter(n => n.parent === parent).map(n => `<li><button title="Open note: ${h(n.id)}" data-id="${h(n.id)}" class="${isMatch(n) ? 'match' : 'ancestor'}">${markHtml(n)} ${noteTitle(n)}</button>${timeLabel(noteMinutes(n.id))}${noteContent(n)}${branch(n.id)}</li>`).join('')}</ul>`;
    const body = timelineMode ? timelineBody || '<p>No matching notes.</p>' : subset.length ? branch('') : '<p>No matching notes.</p>';
    const titleHtml = activeQuery ? h(title) : tag === INCOMPLETE_TIME_TAG
      ? `<span class="${classFor(tag)}">${h(title)}</span>`
      : renderTagText(title, parseTags(title), classFor);
    const sortLabels: Record<DateTagSortMode, string> = { note: 'Notes', time: 'Time' };
    const sortControl = !activeQuery
      ? `<div class="sort-control"><button type="button" title="Change result order (current: ${sortLabels[dateSortMode]})" data-action="toggle-date-sort" data-sort-mode="${dateSortMode}">Sort: ${sortLabels[dateSortMode]}</button></div>`
      : '';
    const tagCss = [...tagClasses].map(([declaration, name]) => `.${name}{${declaration}}`).join('');
    const { cspSource } = panel.webview;
    const iconCss = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'codicons', 'codicon.css'));
    const resultsCss = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'results.css'));
    const resultsScript = panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'results.js'));
    const findWidget = '<div id="results-find" role="search" aria-label="Find in results" hidden>'
      + '<input id="results-find-input" type="text" aria-label="Find in results" placeholder="Find" autocomplete="off" spellcheck="false">'
      + '<span id="results-find-count" role="status" aria-live="polite"></span>'
      + '<button id="results-find-previous" type="button" aria-label="Previous Match" title="Previous Match (Shift+Enter)"><i class="codicon codicon-arrow-up" aria-hidden="true"></i></button>'
      + '<button id="results-find-next" type="button" aria-label="Next Match" title="Next Match (Enter)"><i class="codicon codicon-arrow-down" aria-hidden="true"></i></button>'
      + '<button id="results-find-close" type="button" aria-label="Close Find" title="Close (Escape)"><i class="codicon codicon-close" aria-hidden="true"></i></button></div>';
    const renderHtml = (nonce: string): string => `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${cspSource}; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'"><link rel="stylesheet" href="${iconCss}"><link rel="stylesheet" href="${resultsCss}"><style nonce="${nonce}">body{font-family:var(--vscode-font-family);color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);padding:12px;line-height:1.35}h1{font-size:1.3em;margin:0 0 6px}h2{font-size:1.05em;margin:12px 0 4px;color:var(--vscode-descriptionForeground)}p{margin:0 0 8px}.sort-control{margin:0 0 8px;color:var(--vscode-descriptionForeground)}.date-group ul{margin-bottom:4px}ul{list-style:none;margin:0;padding-left:18px;border-left:1px solid var(--vscode-tree-indentGuidesStroke)}li{margin:0}ul:empty{display:none}button{font:inherit;text-align:left;color:inherit;background:transparent;border:0;padding:1px 4px;cursor:pointer;max-width:100%;overflow-wrap:anywhere}button:hover,button:focus{background:var(--vscode-list-hoverBackground);outline:1px solid var(--vscode-focusBorder)}button .codicon{vertical-align:middle;position:relative;top:-1px}.work-time{font-size:0.85em;margin-left:4px;color:var(--vscode-descriptionForeground);white-space:nowrap}.content{white-space:pre-wrap}${linkCss}${tagCss}${iconColors.map((color, i) => `.note-icon-${i}{color:${color}}`).join('')}</style></head><body>${findWidget}<main id="results-content" tabindex="-1"><h1>${titleHtml}${timeLabel(sumMinutes([...ownMinutes.values()]))}</h1><p>${count} ${count === 1 ? 'note' : 'notes'}</p>${sortControl}${body}</main><script nonce="${nonce}" src="${resultsScript}"></script></body></html>`;
    // A fresh CSP nonce must not make unchanged results reload and interrupt in-panel find.
    const content = renderHtml('');
    if (content === lastResultsContent) return;
    panel.webview.html = renderHtml(crypto.randomBytes(16).toString('hex'));
    lastResultsContent = content;
  }
  function filter(tag: string, preserveFocus = false) {
    activeTag = tag;
    activeQuery = undefined;
    showResults(tag === INCOMPLETE_TIME_TAG ? tag : `@${tag}`, preserveFocus);
  }
  async function search() {
    const query = await vscode.window.showInputBox({
      prompt: 'Search note names and content (case-insensitive partial match)',
      placeHolder: 'Search keyword', value: activeQuery ?? ''
    });
    if (!query?.trim()) return;
    await refresh();
    activeQuery = query.trim();
    activeTag = undefined;
    showResults(`Search: ${activeQuery}`);
  }
  function showResults(title: string, preserveFocus = false) {
    if (!panel) {
      panel = vscode.window.createWebviewPanel('fnote.results', `fnote: ${title}`, vscode.ViewColumn.Active, { enableFindWidget: false, retainContextWhenHidden: true, enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] });
      panel.onDidDispose(() => { panel = undefined; lastResultsContent = undefined; }, null, context.subscriptions);
      panel.webview.onDidReceiveMessage(guard((message: unknown) => {
        if (typeof message !== 'object' || message === null) return;
        if ('type' in message && message.type === 'toggleDateTagSort') {
          const index = dateTagSortModes.indexOf(currentDateTagSort());
          dateTagSortOverride = dateTagSortModes[(index + 1) % dateTagSortModes.length];
          renderResults();
          return;
        }
        if (!('id' in message) || typeof message.id !== 'string') return;
        const offset = 'offset' in message ? message.offset : undefined;
        if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)) return;
        return open(message.id, offset);
      }), null, context.subscriptions);
    }
      panel.title = `fnote: ${title}`; renderResults(); panel.reveal(undefined, preserveFocus);
  }
  const command = <Args extends unknown[], Result>(name: string, fn: (...args: Args) => Result) => context.subscriptions.push(vscode.commands.registerCommand(`fnote.${name}`, guard(fn)));
  command('closeAllNotes', async () => {
    const noteUris = new Set(notes.map(note => file(note.id).toString()));
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs)
      .filter(tab => tab.input instanceof vscode.TabInputText && noteUris.has(tab.input.uri.toString()));
    if (tabs.length && !await vscode.window.tabGroups.close(tabs, true)) return;
    panel?.dispose();
  });
  command('expandNotes', () => tree.expandAll());
  command('expandTags', () => tags.expandAll());
  command('expandFavorite', () => favorite.expandAll());
  command('collapseNotes', () => tree.collapseAll());
  command('collapseTags', () => tags.collapseAll());
  command('collapseFavorite', () => favorite.collapseAll());
  async function setShowArchived(value: boolean): Promise<void> {
    if (value !== showArchived) await writeStatus('', { showArchived: value });
    showArchived = value;
    await Promise.all([tree.setShowArchived(value), favorite.setShowArchived(value), display.setOption('showArchived', value)]);
    await vscode.commands.executeCommand('setContext', 'fnote.showArchived', showArchived);
  }
  async function setShowHeadings(value: boolean): Promise<void> {
    if (value !== showHeadings) await writeStatus('', { showHeadings: value });
    showHeadings = value;
    await Promise.all([tree.setShowHeadings(value), favorite.setShowHeadings(value), display.setOption('showHeadings', value)]);
  }
  const toggleShowArchived = () => queueNoteOperation(() => setShowArchived(!showArchived));
  command('toggleShowArchived', toggleShowArchived);
  command('toggleShowArchivedChecked', toggleShowArchived);
  command('toggleDateTagSort', () => {
    const index = dateTagSortModes.indexOf(currentDateTagSort());
    dateTagSortOverride = dateTagSortModes[(index + 1) % dateTagSortModes.length];
    renderResults();
  });
  command('findInResults', () => panel?.webview.postMessage({ type: 'showFind' }));
  command('search', search); command('open', open); command('filter', filter); command('refresh', refresh);
  command('addFavorite', (n?: { id?: string }) => {
    const id = n?.id ?? tree.selectedFavoriteId;
    if (id) return addFavorite(id);
  });
  command('removeFavorite', (n?: { id?: string }) => {
    const id = n?.id ?? favorite.selectedFavoriteId;
    if (id) return changeFavorites(ids => ids.filter(entry => entry !== id));
  });
  for (const [name, delta] of [['favoriteUp', -1], ['favoriteDown', 1]] as const) command(name, async (n?: { id?: string }) => {
    const id = n?.id ?? favorite.selectedFavoriteId;
    if (!id) return;
    const index = favoriteIds.indexOf(id), target = favoriteIds[index + delta];
    if (index >= 0 && target !== undefined) await reorderFavorite(id, target, delta < 0 ? 'before' : 'after');
  });
  command('add', () => add()); command('addChild', (n?: Note) => { n = selected(n); return add(n?.id ?? ''); });
  command('addAttachment', (n?: Note) => addAttachment(selected(n)));
  command('dropAttachments', async (noteId: string, values: string[]) => {
    if (typeof noteId !== 'string' || !Array.isArray(values)) return;
    await copyAttachments(noteId, values.filter(value => typeof value === 'string').map(droppedUri));
  });
  command('dropAttachmentFiles', receiveAttachmentFiles);
  command('openAttachment', openAttachment);
  command('deleteAttachment', (id?: string) => deleteAttachment(typeof id === 'string' ? id : tree.selectedAttachmentId));
  command('rename', async (n?: Note) => {
    if (!n) {
      const attachmentId = tree.selectedAttachmentId;
      if (attachmentId && await tree.startRename(attachmentId)) return;
    }
    n = selected(n); if (!n) return;
    if (await tree.startRename(n.id)) return;
    const name = await vscode.window.showInputBox({ value: n.name, prompt: 'New note name', validateInput: validateName });
    if (name) await applyNoteEdit({ mode: 'rename', id: n.id, name });
  });
  command('move', async (n?: Note) => {
    n = selected(n); if (!n) return;
    const target = await vscode.window.showQuickPick([{ label: 'Top Level', id: '' }, ...notes.filter(p => !within(p.id, n.id)).map(p => ({ label: p.id, id: p.id }))], { placeHolder: 'Select the destination parent note' });
    if (target) await move(n.id, target.id);
  });
  const toggleArchive = async (n: Note | undefined): Promise<void> => {
    n = selected(n); if (!n) return;
    const descendants = notes.filter(note => note.id !== n!.id && within(note.id, n!.id));
    if (descendants.length && await vscode.window.showWarningMessage(
      `Archive or unarchive "${n.name}" and its child notes (${descendants.length + 1} notes in total)?`,
      { modal: true },
      'Apply',
    ) !== 'Apply') return;
    const archived = !n.archived;
    await Promise.all([n, ...descendants].map(note => writeArchiveStatus(note.id, archived)));
    await refresh();
  };
  command('archive', toggleArchive);
  command('archiveChecked', toggleArchive);
  for (const [name, delta] of [['up', -1], ['down', 1]] as const) command(name, async (n?: Note) => {
    n = selected(n); if (!n) return;
    const siblings = notes.filter(p => p.parent === n.parent);
    const index = siblings.findIndex(p => p.id === n.id), other = siblings[index + delta];
    if (!other) return;
    const ids = notes.map(p => p.id), a = ids.indexOf(n.id), b = ids.indexOf(other.id);
    [ids[a], ids[b]] = [ids[b], ids[a]]; order = ids;
    await writeNoteOrder(order); await refresh();
  });
  command('delete', async (n?: Note) => {
    n = selected(n); if (!n) return;
    const count = notes.filter(p => within(p.id, n.id)).length;
    if (await vscode.window.showWarningMessage(`Delete "${n.name}" and its child notes (${count} ${count === 1 ? 'note' : 'notes'} in total)?`, { modal: true }, 'Delete') !== 'Delete') return;
    const edit = new vscode.WorkspaceEdit(); edit.deleteFile(uri(n.id), { recursive: true });
    if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not delete the note.');
    await refresh(); await writeNoteOrder(order);
  });
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'));
  context.subscriptions.push(events, tagEvents, tree, tags, favorite, watcher,
    watcher.onDidCreate(schedule), watcher.onDidDelete(schedule), watcher.onDidChange(schedule),
    vscode.workspace.onDidChangeTextDocument(e => { if (notes.some(n => file(n.id).toString() === e.document.uri.toString())) schedule(); }),
    vscode.workspace.onDidSaveTextDocument(guard(renameFromSavedTitle)),
    vscode.workspace.onDidCloseTextDocument(schedule),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('fnote.dateTagSort')) dateTagSortOverride = undefined;
      if (['fnote.tagStyles', 'fnote.tagColor', 'fnote.tagBackgroundColor'].some(key => e.affectsConfiguration(key))) {
        void vscode.commands.executeCommand('markdown.preview.refresh');
      }
      if (e.affectsConfiguration('fnote') || e.affectsConfiguration('editor.tokenColorCustomizations') || e.affectsConfiguration('workbench.colorTheme')) schedule();
    }),
    vscode.window.onDidChangeVisibleTextEditors(decorate),
    vscode.window.onDidChangeTextEditorSelection(decorate),
    vscode.window.onDidChangeActiveTextEditor(guard(async (editor: vscode.TextEditor | undefined) => {
      const n = notes.find(n => file(n.id).toString() === editor?.document.uri.toString());
      if (n) await tree.reveal(n);
    })),
    { dispose() { disposed = true; clearTimeout(timer); decorationTypes.forEach(d => d.dispose()); panel?.dispose(); } });
  await guard(configureNoteTabLabels)();
  await refresh();
  return preview;
}
