# src/renderer: the UI

A plain web page (no framework) running PDF.js's ready-made viewer. No Node access:
everything outside the page goes through `window.readbuddy` (see `src/shared/api.ts`).

## Layout

| Path | Responsibility |
|---|---|
| `index.html` | all static markup: toolbar (the labelled `.ask-button` is the main action), popovers (`#display-panel` page layout, `#ruler-panel`, `#settings-panel` appearance + API key + single-key shortcuts), start screen `#empty` (Open, `#recent`, feature cards), the side panel `#ai-panel` (`#panel-tabs`, `#chat-view` with `#ai-setup` / `#ai-start` empty states and `#sr-status`, `#notes-view`), `#ask-popover` (Ask / Note), `#key-dialog`, CSP |
| `src/main.ts` | composition root: builds each component and hands it what it needs from the others. No behaviour of its own |
| `src/bookView.ts` | `createViewer()` (PDF.js viewer on `#viewerContainer` / `#viewer`) and `BookView`: the open book: opening, page number box, saving and restoring the place, zoom and layout restore, back-to-ruler button |
| `src/commands.ts` | `listenForInput`: keyboard shortcuts, clicks in the book (Alt+click, highlights), menu commands from the backend |
| `src/keyboard.ts` | the shortcut tables (which key does what, and when keys are ignored); `commands.ts` supplies the actions |
| `src/toolbar.ts` | theme on first paint, `Popovers` (one open at a time) and what's in each: `DisplayChoices` (page layout, theme), `RulerControls` (also the ruler's on/off button), `SettingsPanel` |
| `src/selectionBar.ts` | the Ask / Note bar that follows a selection |
| `src/startScreen.ts` | the start screen: Open, recent books |
| `src/dom.ts` | `$()` by id, segmented-button helpers |
| `src/panel.ts` | `SidePanel`: the right-hand panel's frame: tabs (`'chat' \| 'notes'`), the toolbar buttons that open them, open/close, resizing. `onChange` listeners |
| `src/styles.css` | layout, theme tokens (`light-dark()`, `[data-theme]`), components |
| `src/zoom.ts` | fit-width / fit-page from the book's *typical* page size (not page 1) |
| `src/storage.ts` | localStorage: ruler settings, single-key shortcuts on/off, per-book position (debounced per book, flushed on `pagehide`) |
| `src/icons.ts` | inline SVG icons; `data-icon="name"` in HTML, `fillIcons()` fills them |
| `src/ruler/` | reading ruler (see `src/ruler/CLAUDE.md`) |
| `src/ai/` | chat, anchors, highlights (see `src/ai/CLAUDE.md`) |
| `src/notes/` | the reader's notes and to-dos (see `src/notes/CLAUDE.md`) |

## How the pieces are composed (`main.ts`)

Components take only what they need through small interfaces, not the whole app:

- `ReadingRuler(container, viewerEl, viewer)` and `HighlightLayer(container, viewerEl, viewer)`
  use a `ViewerLike` (just `getPageView`, `currentPageNumber`).
- `AiChat(highlights, book, notes, side)` uses a `Pick<BookView, …>` (`visiblePages`,
  `scrollToContentY`, `goToPage`, `onScroll`) and a `Pick<NotesPanel, 'show' | 'refresh'>`.
- `NotesPanel(highlights, book, askAbout, side)` uses `scrollToContentY` / `goToPage` of the book.
- Both share the `SidePanel` (each owns one tab) and one `BookText` per book (created in
  `BookView`'s `opened` callback in `main.ts`).
- Narrow types are `Pick<Class, 'member' | …>` rather than hand-written interfaces: it says
  exactly which members are used, and fallow can see that those members are used.
- Callbacks go out as properties or listeners: `ruler.onMove`, `ruler.onVisibility`, `side.onChange(…)`.

To add a component, follow the same pattern: construct it in `main.ts`, pass a narrow
interface, expose callbacks rather than reaching into globals.

## PDF.js facts that matter

- **Events:** `pagesinit` = pages laid out at the *first* page's size; `pagesloaded` =
  real sizes known. Restore zoom/layout at `pagesinit`, page and ruler position at
  `pagesloaded` (otherwise books with a small cover restore to the wrong spot).
- `pagerendered` (ignore `isDetailView`) means the page canvas was redrawn. The ruler
  refreshes its blurred copy then.
- `spreadMode`: 0 single, 1 "Two pages" (odd spreads), 2 "Book" (cover alone).
- One zoom factor for all pages; PDF.js renders 1 PDF point as 96/72 CSS px at 100%.
- PDF.js rebuilds a page's inner DOM on re-render. Overlays go in `#viewerContainer`,
  positioned from page boxes, with coordinates stored as fractions of the page.
- The book's identity is `doc.fingerprints[0]` (same file renamed = same book).

## Input rules

- A plain click never moves the ruler (text selection must stay undisturbed); Alt/Option+click does.
  Clicking a highlight opens its question or note (`highlights.marksAt` returns every hit;
  the open tab's source wins, else the question).
- Single-key shortcuts (R, A, N, arrows, j/k, 1/2/3) are ignored while typing in
  inputs/textarea or with Alt held. Character keys can be turned off in Settings
  (`singleKeys`, WCAG 2.1.4); arrows keep working. Cmd/Ctrl shortcuts: J (chat), = - 0 (zoom).
- The Ask / Note bar (`#ask-popover`) follows any selection: after mouseup for the mouse,
  250ms after `selectionchange` settles for the keyboard. It sits above the selection
  (over text already read), below only when there's no room.
- The user-facing name is "ruler" everywhere (toolbar, panel, "Back to the ruler"). "Paper" is
  only the code's word for the frosted layer.

## Accessibility (keep it)

- `:focus-visible` outline on everything; don't add `outline: none`.
- Targets at least 24px (the ruler chevron).
- Questions vs notes differ by shape too: notes' highlights are underlined.
- Finished answers are announced through `#sr-status` (the chat list's own live updates are off).

## Theming

The backend passes the saved theme in the URL (`?theme=`) so the first frame is right;
`data-theme` on `<html>` forces light/dark, no attribute follows the system. Colors are
tokens using `light-dark()`.

## Settings

`#settings-menu` sits outside `#reader-controls`, so it's visible before a book is open
(things hidden behind "open a book first" got lost once). It holds the theme and the API
key. The key row only shows `ai.hasKey()`, refreshed each time the panel opens; the
button opens `AiChat.openKeyDialog()`.
