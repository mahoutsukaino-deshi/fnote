# Release notes

[日本語](CHANGELOG.ja.md)

## v0.1.17 (Unreleased)

- Show a dot beside the Display title while any tag or untagged visibility option is off, and remove it when all tags are shown. Archive and heading visibility do not affect this indicator.
- Remove the `@` prefix from Display tag names and match their indentation, ordering, colors, and icons to the tag list.
- Add tag visibility filters, Untagged, and Select All / Clear All to Display. Filter Favorite and List by any selected tag while retaining ancestor paths, omit tags ineligible for note icons, and save selections across restarts.
- Match Display checkboxes to VS Code's standard size, corner radius, check icon, and theme colors.
- Add a shared **Show Markdown Headings** checkbox in Display for Favorite and List. Show headings by default, save the choice across restarts, and preserve hidden heading favorites and their order.
- Move the archived-note visibility checkbox from List to a shared Display area at the top of Fnote, applying it to both Favorite and List. Preserve the saved preference and favorite registrations and order while hidden.
- Fix plain text containing a colon, such as `a:b` and `key:value`, being displayed as a link in the note editor and tag/search results. Preserve URLs with `://`, `file:`, `mailto:`, `urn:`, and explicit Markdown and wiki links.

## v0.1.16

- Apply tag text and background colors in the standard Markdown preview, using the same default and per-tag settings as the editor, including child tags, dates, and incomplete time tags. Refresh open previews when these settings change. Leave inline code and code blocks uncolored.
- Always include archived notes in Tags, tag counts, and tag results, even when List's archive visibility checkbox is off. Keep tags found only in archived notes available, and include archived entries in date and time results and work-time totals.

## v0.1.15

- Show hover descriptions for icon buttons and clickable icons in List, Tags, favorites, and results. Describe the current action for archive visibility and tree expansion controls.
- Add a checkbox beside the search and add icons in the List title bar to show or hide archived notes, including their headings and attachments. Show archived notes by default and save the choice in the storage root's `.status` for the next launch. Keep unarchived children visible under their nearest visible ancestor without changing their storage hierarchy. Favorites, keyword search, and tag filtering retain their existing behavior.

## v0.1.14

- Enable find within tag and keyword results with `Ctrl+F` (`Cmd+F` on macOS).
- Match the editor's theme colors for current and other in-panel find highlights.
- Use the same in-panel navigation for `Enter` and the next arrow to address cases where Enter fails to advance. Support `Shift+Enter` and the previous arrow, show match counts and position, and preserve IME confirmation without navigating.
- Keep the find query and match position across rerenders and tab switches. Skip result page reloads when rescanning leaves the displayed content unchanged.

## v0.1.13

- Fix the extension failing to load after VSIX installation because a required runtime module was omitted. Include compiled JavaScript automatically and test loading the extension using only packaged files.
- Add and remove favorites for Markdown headings (`#`–`######`). Save a heading directly with its descendant headings, reorder shortcuts, restore them after restart, and follow body position changes and note renames or moves. Show `#` headings after the initial title in the list.
- Fix heading favorites disappearing immediately after registration when v0.1.12 shares the same storage. Store heading references and display positions in `.favorite-headings`, migrating existing entries automatically.
- Update a heading favorite's name and destination when its title or level is edited, preserving its registration and display order, including renaming just one of multiple identically named headings.

## v0.1.12

- Display child notes and headings in favorite as a tree with the same icons, colors, and collapsed tag priorities as the note list. Click headings to jump to their positions in the note; attachments are excluded.
- Add **Collapse All / Expand All** buttons to favorite, switching between them according to the expansion state just like the note list.
- Save the note list and favorite expansion states separately in `.status` at the storage root and restore them on the next launch, including headings and Collapse All / Expand All changes.

## v0.1.11

- Resize the extension icon to 1024×1024 pixels to fix Marketplace publishing errors.
- Shorten the note and tag view names to `List` and `Tags`.
- Rename a note's folder when its first-line `#` heading changes and is saved. Preserve child notes and attachments, and update supported relative links, favorites, and display order. Report conflicting or invalid names without renaming the folder.
- Show each note's storage folder name instead of `index.md` in editor tabs while keeping the standard Markdown file editor. Require VS Code 1.88 or later.
- Add a **favorite** area for shortcuts to frequently used notes, displayed as a flat list with note tag icons.
- Add **Add to favorite** in the note list context menu and **Remove from favorite** in the favorite context menu. Removing a shortcut preserves the original note.
- Support reordering within favorite by drag and drop or **Move Up / Move Down**. Store favorite note IDs and display order in `.status` at the storage root, distinguish identically named notes in different hierarchies, and follow notes renamed or moved within the extension.
- Fix icon selection for parent notes and collapsed Markdown headings by comparing their own and descendant tags together according to the configured priority.
- Include tags with an omitted or blank `mark` in `fnote.tagStyles` priority comparisons, using `fnote.defaultTagMark` when no parent icon can be inherited.
- Inherit tag icon shapes and colors independently, giving a child tag's `markColor` or `color` precedence over ancestor colors.
- Improve selection and display updates when dragging unselected rows or receiving list updates during a note-list drag.

## v0.1.10

- Prevent Markdown link syntax from briefly appearing while typing by reusing link decorations instead of disposing and recreating them.
- Support Ctrl+Click navigation for Markdown links to headings in the current or another note, such as `[](#title)`.
- Show the note's tag icon on Markdown heading rows in the note list, with a configurable heading mark and color.
- Add optional Time mode for date-tag results with `fnote.dateTagSort`.
- Add a Sort button to cycle date-tag result modes without changing settings.
- Group date-tag results by date across notes in Time mode, allowing a note to appear in multiple date groups.
- Enable the same date-ordered Time mode for regular tag results, placing undated lines in a final **No date** group.

## v0.1.9

- Keep focus in the tag list after selecting a tag so the Up and Down arrow keys can move between tags like they do in the note list.

## v0.1.8

- Add inline name editing when creating or renaming notes and attachments.
- Update supported relative Markdown and wiki links when notes, attachments, and directories are moved or renamed.
- Add archive and unarchive support for notes, including optional descendant updates; archived notes are excluded from tag results, counts, and work-time totals.
- Improve note list navigation, keyboard shortcuts, context menus, and drag-and-drop support for attachments.
- Store the ordering of direct child notes in `.status` files so copied or synchronized storage preserves note ordering.

## v0.1.7

- Allow `fnote.storagePath` to be set in workspace settings and support `${workspace}/` and `${workspaceFolder}/` path variables.
- Add a dedicated Fnote view container to the activity bar with its own icon, moving the notes and tags views out of Explorer.

## v0.1.6

- Add attachment support for Markdown notes. Files and folders can be copied into a note from the Markdown editor, the note list, or the note menu; attachments are shown in the note list and can be opened or deleted.
- Add `fnote.attachmentMark` and `fnote.attachmentColor` for customizing attachment icons in the editor and note list.
- Support relative links to filenames containing parentheses and encode attachment link paths safely.

## v0.1.5

- Group unfinished time tags such as `@10:00-` under **Incomplete time tags** instead of numeric tags. Select the entry to find unfinished work logs and customize its icon and colors with `fnote.tagStyles`.

## v0.1.4

- Fix editor freezes when parsing long or incomplete Markdown links while editing.

## v0.1.3

- Display links with icons in the note editor and tag/search results.
- Add `fnote.linkMark` to customize link icons. Use the default `$(link-external)`, another bundled Codicon such as `$(globe)`, emoji, or text. An empty string hides the icon.

## v0.1.2

- Update the version number to 0.1.2. No functional changes from v0.1.1.

## v0.1.1

- Support relative links between notes. `[[../Travel/]]` and `[](../Travel/)` open the destination's `index.md` relative to the current note.
- Apply Markdown link color customizations to URLs in tag/search results and refresh them when the theme or color settings change.

## v0.1.0

- Initial release.
- Organize Markdown notes in hierarchies, move and reorder them with drag and drop, and navigate heading outlines.
- Search by tag or keyword and jump to matching locations in source notes.
- Track work time by day, month, and year using date and duration tags.
- Customize tag icons and colors, and configure shared note storage across workspaces.
