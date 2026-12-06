import * as vscode from 'vscode';
import * as crypto from 'node:crypto';
import { linkIconUri } from './linkMark';

interface DisplaySettings { showArchived: boolean; showHeadings: boolean }
export type DisplaySetting = keyof DisplaySettings;

// A shared control above the note views; VS Code exposes no stable container-title toolbar API.
export class DisplayView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private subscriptions: vscode.Disposable[] = [];
  constructor(private settings: DisplaySettings, private readonly change: (setting: DisplaySetting, value: boolean) => Promise<void>) {}

  async setOption(setting: DisplaySetting, value: boolean): Promise<void> {
    this.settings[setting] = value;
    await this.view?.webview.postMessage({ type: setting, value });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const webview = view.webview;
    webview.options = { enableScripts: true, localResourceRoots: [] };
    const nonce = crypto.randomBytes(16).toString('hex');
    webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'"><style nonce="${nonce}">
body{margin:0;padding:6px 12px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background);font-family:var(--vscode-font-family);font-size:var(--vscode-font-size)}
label{display:flex;align-items:center;gap:9px;cursor:pointer}label+label{margin-top:6px}
input[type="checkbox"]{appearance:none;-webkit-appearance:none;display:grid;place-content:center;flex:none;box-sizing:border-box;width:18px;height:18px;margin:0;padding:0;border:1px solid var(--vscode-checkbox-border,transparent);border-radius:3px;background:var(--vscode-checkbox-background);color:var(--vscode-checkbox-foreground);cursor:inherit}
input[type="checkbox"]::before{content:"";width:16px;height:16px;background:currentColor;mask:url("${linkIconUri('check')}") center / contain no-repeat;visibility:hidden}
input[type="checkbox"]:checked::before{visibility:visible}
input[type="checkbox"]:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
@media (forced-colors:active){input[type="checkbox"]{forced-color-adjust:none;border-color:ButtonText;background:Canvas;color:CanvasText}input[type="checkbox"]:focus-visible{outline-color:Highlight}}
</style></head><body><label title="Show or hide archived notes in Favorite and List"><input id="show-archived" type="checkbox"${this.settings.showArchived ? ' checked' : ''}>Show Archived Notes</label><label title="Show or hide Markdown headings in Favorite and List"><input id="show-headings" type="checkbox"${this.settings.showHeadings ? ' checked' : ''}>Show Markdown Headings</label><script nonce="${nonce}">
const api = acquireVsCodeApi();
const checkboxes = { showArchived: document.getElementById('show-archived'), showHeadings: document.getElementById('show-headings') };
for (const [type, checkbox] of Object.entries(checkboxes)) {
  checkbox.addEventListener('change', () => api.postMessage({ type, value: checkbox.checked }));
}
window.addEventListener('message', ({ data }) => {
  if ((data?.type === 'showArchived' || data?.type === 'showHeadings') && typeof data.value === 'boolean') checkboxes[data.type].checked = data.value;
});
api.postMessage({ type: 'ready' });
</script></body></html>`;
    this.subscriptions.push(webview.onDidReceiveMessage(async (message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      if (message.type === 'ready') {
        await this.setOption('showArchived', this.settings.showArchived);
        await this.setOption('showHeadings', this.settings.showHeadings);
      } else if ((message.type === 'showArchived' || message.type === 'showHeadings') && 'value' in message && typeof message.value === 'boolean') {
        try { await this.change(message.type, message.value); }
        catch (error) {
          await this.setOption(message.type, this.settings[message.type]);
          void vscode.window.showErrorMessage(`fnote: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }));
  }

  dispose(): void { for (const subscription of this.subscriptions) subscription.dispose(); }
}
