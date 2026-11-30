import type MarkdownIt = require('markdown-it');
import { escapeHtml, parseTags, parseUrls, styleFor } from './core';
import type { TagMatch, TagStyles } from './core';

interface PreviewSettings {
  tagStyles: TagStyles;
  tagColor: string;
  tagBackgroundColor: string;
}

export interface MarkdownPreviewExtension {
  extendMarkdownIt(md: MarkdownIt): MarkdownIt;
}

// VS Code supplies markdown-it. Keep the import type-only so the VSIX needs no runtime dependency.
export function extendMarkdownPreview(md: MarkdownIt, settings: () => PreviewSettings): MarkdownIt {
  const tagRanges = new WeakMap<object, Map<number, TagMatch>>();
  md.inline.ruler.before('text', 'fnote_tag', (state, silent) => {
    if (state.src[state.pos] !== '@') return false;
    let ranges = tagRanges.get(state);
    if (!ranges) {
      const urls = parseUrls(state.src);
      ranges = new Map(parseTags(state.src)
        .filter(tag => !urls.some(url => tag.start < url.end && tag.end > url.start))
        .map(tag => [tag.start, tag]));
      tagRanges.set(state, ranges);
    }
    const tag = ranges.get(state.pos);
    if (!tag || tag.end > state.posMax) return false;
    if (!silent) {
      const open = state.push('fnote_tag_open', 'span', 1);
      open.meta = tag.tag;
      // A regular text token preserves heading slugs and image alternative text.
      state.push('text', '', 0).content = state.src.slice(tag.start, tag.end);
      state.push('fnote_tag_close', 'span', -1);
    }
    state.pos = tag.end;
    return true;
  });
  md.renderer.rules.fnote_tag_open = (tokens, index) => {
    // Resolve at render time: VS Code can reuse parsed tokens after settings change.
    const config = settings();
    const style = styleFor(tokens[index].meta, config.tagStyles);
    const safeColor = (value: string, fallback: string): string => /^[#a-zA-Z0-9(),.%\s+-]+$/.test(value) ? value : fallback;
    const color = safeColor(style.color || config.tagColor, '#00BFFF');
    const background = safeColor(style.backgroundColor ?? config.tagBackgroundColor, '');
    return `<span class="fnote-tag" style="${escapeHtml(`color:${color}${background ? `;background-color:${background}` : ''}`)}">`;
  };
  md.renderer.rules.fnote_tag_close = () => '</span>';
  return md;
}
