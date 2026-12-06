import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { linkIconUri, linkMark } from './linkMark';
import { escapeHtml } from './core';

interface DisplaySettings { showArchived: boolean; showHeadings: boolean }
export interface DisplayTagAppearance { depth: number; color: string; mark?: string }
export type DisplaySetting = keyof DisplaySettings;
export type DisplayTagChange = { type: 'displayTag'; tag: string; value: boolean }
  | { type: 'displayUntagged'; value: boolean }
  | { type: 'displayAllTags'; value: boolean };

// A shared control above the note views; VS Code exposes no stable container-title toolbar API.
export class DisplayView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private subscriptions: vscode.Disposable[] = [];
  private tags: string[] = [];
  private selectedTags?: readonly string[];
  private tagAppearances: ReadonlyMap<string, DisplayTagAppearance> = new Map();
  private showUntagged = true;
  constructor(private settings: DisplaySettings, private readonly change: (setting: DisplaySetting, value: boolean) => Promise<void>,
    private readonly changeTags: (change: DisplayTagChange) => Promise<void>) {}

  async setOption(setting: DisplaySetting, value: boolean): Promise<void> {
    this.settings[setting] = value;
    await this.view?.webview.postMessage({ type: setting, value });
  }

  private updateIndicator(): void {
    if (!this.view) return;
    const filtered = !this.showUntagged
      || this.tags.some(tag => this.selectedTags !== undefined && !this.selectedTags.includes(tag));
    this.view.description = filtered ? '●' : undefined;
  }

  private tagState() {
    return { type: 'displayTags', tags: this.tags.map(tag => {
      const appearance = this.tagAppearances.get(tag);
      const mark = appearance?.mark ?? '';
      const parsed = linkMark(mark);
      return { tag, checked: this.selectedTags === undefined || this.selectedTags.includes(tag),
        depth: appearance?.depth ?? 0, color: appearance?.color ?? 'var(--vscode-foreground)', mark,
        markText: parsed.text, icon: parsed.icon ? linkIconUri(parsed.icon) : undefined };
    }), showUntagged: this.showUntagged };
  }
  async setTags(tags: string[], selected: readonly string[] | undefined, showUntagged: boolean, appearances: ReadonlyMap<string, DisplayTagAppearance> = new Map()): Promise<void> {
    const previous = JSON.stringify(this.tagState());
    this.tags = [...tags];
    this.selectedTags = selected;
    this.tagAppearances = new Map(appearances);
    this.showUntagged = showUntagged;
    this.updateIndicator();
    const state = this.tagState();
    if (JSON.stringify(state) !== previous) await this.view?.webview.postMessage(state);
  }

  private tagStyles(): string {
    return this.tagState().tags.map(({ depth, color, icon }, index) => {
      const safeColor = /^[#a-zA-Z0-9(),.%\s+-]+$/.test(color) ? color : 'var(--vscode-foreground)';
      return `.display-tag-${index}{padding-inline-start:${(depth + 1) * 16}px}.display-tag-${index} .tag-label,.display-tag-${index} .tag-icon{color:${safeColor}}`
        + (icon ? `.display-tag-${index} .tag-icon{mask:url("${icon}") center / contain no-repeat;background-color:currentColor;width:16px;height:16px}` : '');
    }).join('');
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.updateIndicator();
    this.subscriptions.push(view.onDidDispose(() => { if (this.view === view) this.view = undefined; }));
    const webview = view.webview;
    webview.options = { enableScripts: true, localResourceRoots: [] };
    const nonce = crypto.randomBytes(16).toString('hex');
    webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'"><style nonce="${nonce}">
body{margin:0;padding:6px 12px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size)}
label{display:flex;align-items:center;gap:9px;cursor:pointer}label+label{margin-top:6px}
input[type="checkbox"]{appearance:none;-webkit-appearance:none;display:grid;place-content:center;flex:none;box-sizing:border-box;width:18px;height:18px;margin:0;padding:0;border:1px solid var(--vscode-checkbox-border,transparent);border-radius:3px;background:var(--vscode-checkbox-background);color:var(--vscode-checkbox-foreground);cursor:inherit}
input[type="checkbox"]::before{content:"";width:16px;height:16px;background:currentColor;mask:url("${linkIconUri('check')}") center / contain no-repeat;visibility:hidden}
input[type="checkbox"]:checked::before{visibility:visible}
input[type="checkbox"]:focus{outline:none}
input[type="checkbox"]:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
.tag-icon{flex:none;display:inline-block;margin-inline-end:-4px;text-align:center;line-height:16px}.tag-icon[hidden]{display:none}
section{margin-top:12px}h2{font:inherit;font-weight:600;margin:0 0 6px}.tag-actions{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}button{font:inherit;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground);border:1px solid var(--vscode-button-border,transparent);border-radius:2px;padding:2px 6px;cursor:pointer}button:hover{background:var(--vscode-button-secondaryHoverBackground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}button:disabled{opacity:0.5;cursor:default}.tag-label{overflow-wrap:anywhere;min-width:0}#display-tags:empty::after{content:"No eligible tags";display:block;color:var(--vscode-descriptionForeground);margin-bottom:6px}#display-tags:not(:empty){margin-bottom:6px}
@media (forced-colors:active){input[type="checkbox"]{forced-color-adjust:none;border-color:ButtonText;background:Canvas;color:CanvasText}input[type="checkbox"]:focus-visible{outline-color:Highlight}}
${this.tagStyles()}
</style></head><body><label title="Show or hide archived notes in Favorite and List"><input id="show-archived" type="checkbox"${this.settings.showArchived ? ' checked' : ''}>Show Archived Notes</label><label title="Show or hide Markdown headings in Favorite and List"><input id="show-headings" type="checkbox"${this.settings.showHeadings ? ' checked' : ''}>Show Markdown Headings</label><section aria-labelledby="display-tags-title"><h2 id="display-tags-title">Filter by Tag</h2><div class="tag-actions"><button id="select-all-tags" type="button" title="Select all tags and untagged notes">Select All</button><button id="clear-all-tags" type="button" title="Clear all tags and untagged notes">Clear All</button></div><div id="display-tags">${this.tagState().tags.map(({ tag, checked, markText, icon }, index) => `<label class="display-tag-${index}" title="${escapeHtml(tag)}"><input type="checkbox" data-tag="${escapeHtml(tag)}"${checked ? ' checked' : ''}><span class="tag-icon" aria-hidden="true"${!icon && !markText ? ' hidden' : ''}>${escapeHtml(markText)}</span><span class="tag-label">${escapeHtml(tag)}</span></label>`).join('')}</div><label title="Show notes without an eligible tag, including notes with only excluded, date, or time tags"><input id="show-untagged" type="checkbox"${this.showUntagged ? ' checked' : ''}>Untagged</label></section><script nonce="${nonce}">
const api = acquireVsCodeApi();
const checkboxes = { showArchived: document.getElementById('show-archived'), showHeadings: document.getElementById('show-headings') };
for (const [type, checkbox] of Object.entries(checkboxes)) {
  checkbox.addEventListener('change', () => api.postMessage({ type, value: checkbox.checked }));
}
const tagList = document.getElementById('display-tags');
const untagged = document.getElementById('show-untagged');
const selectAll = document.getElementById('select-all-tags');
const clearAll = document.getElementById('clear-all-tags');
tagList.addEventListener('change', ({ target }) => {
  if (target.matches('input[data-tag]')) api.postMessage({ type: 'displayTag', tag: target.dataset.tag, value: target.checked });
});
untagged.addEventListener('change', () => api.postMessage({ type: 'displayUntagged', value: untagged.checked }));
selectAll.addEventListener('click', () => api.postMessage({ type: 'displayAllTags', value: true }));
clearAll.addEventListener('click', () => api.postMessage({ type: 'displayAllTags', value: false }));
function renderTags(data) {
  const existing = [...tagList.querySelectorAll('input[data-tag]')];
  if (JSON.stringify(existing.map(input => input.dataset.tag)) !== JSON.stringify(data.tags.map(item => item.tag))) {
    const focusedTag = tagList.contains(document.activeElement) ? document.activeElement.dataset.tag : undefined;
    tagList.replaceChildren();
    for (const { tag, checked } of data.tags) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox'; input.dataset.tag = tag; input.checked = checked;
      const text = document.createElement('span'); text.className = 'tag-label'; text.textContent = tag;
      const icon = document.createElement('span'); icon.className = 'tag-icon'; icon.setAttribute('aria-hidden', 'true');
      label.append(input, icon, text); tagList.append(label);
      if (tag === focusedTag) input.focus();
    }
  }
  [...tagList.querySelectorAll('input[data-tag]')].forEach((input, index) => {
    const item = data.tags[index];
    input.checked = item.checked;
    input.parentElement.title = item.tag;
    input.parentElement.style.paddingInlineStart = ((item.depth + 1) * 16) + 'px';
    const icon = input.nextElementSibling;
    icon.hidden = !item.icon && !item.markText;
    icon.textContent = item.markText;
    icon.style.color = item.color;
    icon.style.mask = item.icon ? 'url("' + item.icon + '") center / contain no-repeat' : 'none';
    icon.style.backgroundColor = item.icon ? 'currentColor' : 'transparent';
    icon.style.width = item.icon ? '16px' : 'auto';
    icon.style.height = item.icon ? '16px' : 'auto';
    icon.nextElementSibling.style.color = item.color;
  });
  untagged.checked = data.showUntagged;
  selectAll.disabled = data.showUntagged && data.tags.every(item => item.checked);
  clearAll.disabled = !data.showUntagged && data.tags.every(item => !item.checked);
}
window.addEventListener('message', ({ data }) => {
  if ((data?.type === 'showArchived' || data?.type === 'showHeadings') && typeof data.value === 'boolean') checkboxes[data.type].checked = data.value;
  if (data?.type === 'displayTags') renderTags(data);
});
api.postMessage({ type: 'ready' });
</script></body></html>`;
    this.subscriptions.push(webview.onDidReceiveMessage(async (message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      if (message.type === 'ready') {
        await this.setOption('showArchived', this.settings.showArchived);
        await this.setOption('showHeadings', this.settings.showHeadings);
        await this.view?.webview.postMessage(this.tagState());
      } else if ((message.type === 'showArchived' || message.type === 'showHeadings') && 'value' in message && typeof message.value === 'boolean') {
        try { await this.change(message.type, message.value); }
        catch (error) {
          await this.setOption(message.type, this.settings[message.type]);
          void vscode.window.showErrorMessage(`fnote: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else if ('value' in message && typeof message.value === 'boolean') {
        let change: DisplayTagChange;
        if (message.type === 'displayTag' && 'tag' in message && typeof message.tag === 'string' && this.tags.includes(message.tag)) {
          change = { type: 'displayTag', tag: message.tag, value: message.value };
        } else if (message.type === 'displayUntagged' || message.type === 'displayAllTags') {
          change = { type: message.type, value: message.value };
        } else return;
        try { await this.changeTags(change); }
        catch (error) {
          await this.view?.webview.postMessage(this.tagState());
          void vscode.window.showErrorMessage(`fnote: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }));
  }

  dispose(): void { this.view = undefined; for (const subscription of this.subscriptions) subscription.dispose(); }
}
