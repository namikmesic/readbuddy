# ReadBuddy

A PDF/e-book reader with an integrated AI assistant (eventually). Right now: a PDF viewer with continuous scrolling, selectable text, zoom and page navigation.

**Stack:** [Electron](https://www.electronjs.org) + TypeScript + [PDF.js](https://mozilla.github.io/pdf.js/) (Mozilla's PDF engine, the one inside Firefox), built with [electron-vite](https://electron-vite.org).

## How it's put together

Electron runs two kinds of processes, like a backend and a frontend:

```
┌──────────── main process (Node.js) ────────────┐
│ src/main/index.ts                              │
│ window, menu, file dialog, reading files       │
│ later: Claude API key + calls, SQLite          │
└───────────────▲────────────────────────────────┘
                │ IPC (messages)
┌───────────────┴─ preload (the bridge) ─────────┐
│ src/preload/index.ts                           │
│ exposes a tiny API as window.readbuddy         │
└───────────────▲────────────────────────────────┘
                │
┌───────────────┴─ renderer (Chromium) ──────────┐
│ src/renderer/                                  │
│ toolbar + PDF.js viewer: canvas per page,      │
│ invisible selectable text layer on top         │
└────────────────────────────────────────────────┘

src/shared/api.ts   types used by both sides (defined once)
```

The UI has no Node.js or file system access. It can only call what the preload exposes.

## Run

Requires Node.js 22+.

```bash
npm install
npm run dev                    # live-reloading dev mode
npm start -- ~/books/some.pdf  # build, then open a file straight away
```

`npm install` also downloads the Electron binary (~100 MB), so the first install takes a minute.

- **Open:** button, ⌘O / Ctrl+O, or "Open With" on macOS
- **Zoom:** ⌘+ / ⌘− (Ctrl on Windows/Linux), ⌘0 for fit width
- **Select & copy text:** just drag; ⌘C copies
- **Page layout:** single page or two-page spreads, like an open book (toolbar dropdown)

## Reading ruler

A focus aid, like holding a sheet of paper under the line you're reading, except it knows where the lines are. Turn it on with **R** or the **Ruler** button; the **▾** next to it opens the settings.

| Key | Does |
|---|---|
| `R` | Ruler on / off |
| `↓` `↑` or `J` `K` | Next / previous line (crosses pages) |
| `Shift`+`↓` `↑` or `]` `[` | Next / previous paragraph |
| `1` `2` `3` | Show 1, 2 or 3 lines at once |
| Click | Move the ruler to that line |

Styles: **Spotlight** (dim everything else), **Paper** (cover the text below), **Underline**, **Tint**. Scrolling can keep the line at a fixed height on screen (the page moves under it, like a teleprompter) or only scroll near the edges. Settings, plus your page, zoom, layout and ruler line per book, are remembered.

How it finds lines: PDFs don't contain lines, only text fragments at coordinates. `src/renderer/src/ruler/lines.ts` rebuilds them from geometry: it groups fragments by height, detects column gutters, orders lines column by column, and marks paragraph starts by indentation, spacing or a short previous line.

## Other scripts

```bash
npm run typecheck   # TypeScript checks for both processes
npm run build       # production build into out/
```
