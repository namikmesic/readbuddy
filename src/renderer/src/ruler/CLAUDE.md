# src/renderer/src/ruler: the reading ruler

A frosted "sheet of paper" under the text you're reading that steps by line, sentence
or paragraph. Three layers, each usable on its own:

```
PDF.js getTextContent()
  └─ lines.ts   extractLines()  → PageLines { width, height, lines: Line[] }   pure geometry, no DOM
       └─ units.ts  buildUnits(pageLines, mode) → Unit[]                         pure, no DOM
            └─ ruler.ts  ReadingRuler: settings + decisions; cursor (model) + paper (view)
```

`ruler.ts` is the ruler as the app sees it (settings, public API) and makes the
decisions: how the view follows each kind of move, what a settings or layout change
means. The work is done by:

| File | What it does | DOM? |
|---|---|---|
| `cursor.ts` | `ReadingCursor`: where you're reading and how it moves (step, paragraph, click, "start here", saved place), queued; tells the ruler it `moved` and why (`MoveKind`: `step` / `placed` / `opened`) | no, unit-tested |
| `paper.ts` | `Paper`: the frosted sheet on screen: the layer, drawing it under a cursor (`show`), scrolling to one (`scrollTo`), refreshing as pages scroll into view, reporting visible / above / below | yes |
| `position.ts` | the cursor (`{ page, unit }`) and saved `RulerPosition` as page geometry: `findUnit` (saved position → unit), `stepFrom` (next/previous unit or paragraph, across pages), `lineAt` (closest line to a point), `unitRects`, `paperBox` (where the paper goes, in px) | no, unit-tested |
| `pageUnits.ts` | `PageUnits`: loads and caches each page's lines and units for the current step mode (async, with sync peeks) | no |
| `placement.ts` | `Placement`: cursor ↔ screen. The paper's box in the scroll container (`paper`), on screen / above / below (`where`, pure `whereIs`), the first unit at the top of the view, the unit under a click | yes |
| `motion.ts` | `Motion`: animates the paper and the page scroll on one clock; tells our scrolling from the reader's (`ours`, `readerScrolled`). Pure `scrollTarget` decides where to scroll | yes (`scrollTarget` tested) |
| `veils.ts` | `Veils`: the frosted pieces, one per nearby page, each a blurred copy of the page canvas | yes |

`lines.ts` is also reused by `ai/bookText.ts` to give Claude page text in reading order.
It's the place to build book indexing (chunks for retrieval) on top of.

## lines.ts: text fragments to lines in reading order

PDFs have no lines, only positioned text fragments. Steps: fragments → rows (same
height) → pieces (split at gaps > ~1em) → column gutters (x where many rows have a gap,
recursive for 3 columns) → lines per column → reading order (column by column, full-width
lines break bands) → paragraph starts (indent, big vertical gap, font change, short
previous line; indented runs like code stay one block).

- Coordinates: page units at viewport scale 1 (PDF points), origin **top-left**, y down.
- `Line` carries `spans` (where each fragment's text sits) so `xAtOffset(line, offset)`
  can estimate the x of a character (glyph-width weights, PDF.js gives fragment widths only).
- Skips rotated/vertical text, whitespace-only fragments and tiny (< 1 unit) text.

## units.ts: what one step covers

- `line`: one unit per line. `paragraph`: lines grouped by `paraStart` / block change.
- `sentence`: paragraph text joined (trailing hyphens join words), split with
  `Intl.Segmenter`, false splits merged (abbreviations, tiny fragments, lowercase starts).
  Indented blocks (code) go line by line. Each unit is `rows: {line, x0, x1}[]`, so
  a sentence can start and end mid-line.

## The ruler: behaviour and invariants

- **Cursor** = `{ page, unit }`; units depend on the step mode. The saved form is
  `RulerPosition { page, index (line), x }`, which survives mode switches (`findUnit`).
- **All moves are queued** (`ReadingCursor`: `step`, `goTo`, `placeAtView`, `placeAtPoint`;
  the ruler's `move(dir, 'step' | 'paragraph')` steps) because loading a page's lines is async. A step
  that finishes after the step mode changed is dropped.
- **The paper spans whole lines and the full page width.** Its edge sits under the last
  line of the current unit. A step that wouldn't move the edge (sentence ends on the
  same line) is skipped.
- **Drawing:** one `.ruler-layer` in the scroll container. Each nearby page gets a
  `.ruler-veil` holding a **blurred copy of the page canvas** (`Veils`). The copy is made
  once per (canvas, blur) and cached; far pages are evicted in `Veils.write`. Roles
  by reading order: pages before the current one are sharp, the current page is masked
  from the paper edge down (`--y1`), later pages are fully frosted.
- **Motion:** the paper and the page scroll are animated by **one clock** (`Motion`). In
  "fixed" mode both move the same distance with the same easing, so the edge holds still
  on screen. A new move mid-way restarts the clock from where everything is.
- **Reader vs our scrolling:** `Motion.claimScroll` marks our own scrolls (`ours`); any
  other scroll sets `Motion.readerScrolled`, and the next step restarts from what's on
  screen. Moving the ruler clears it.
- `afterLayoutChange()` must be called after zoom/spread changes; `pageRendered(n)` after
  PDF.js redraws a page.

Performance traps: never re-blur per frame (the copy cache is the whole trick), and
keep per-frame work (`Veils.write`) to transforms and CSS variables.
