# src/renderer/src/ruler: the reading ruler

A frosted "sheet of paper" under the text you're reading that steps by line, sentence
or paragraph. Three layers, each usable on its own:

```
PDF.js getTextContent()
  └─ lines.ts   extractLines()  → PageLines { width, height, lines: Line[] }   pure geometry, no DOM
       └─ units.ts  buildUnits(pageLines, mode) → Unit[]                         pure, no DOM
            └─ ruler.ts  ReadingRuler: cursor, stepping, drawing, scrolling      DOM + animation
```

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

## ruler.ts: behaviour and invariants

- **Cursor** = `{ page, unit }`; units depend on the step mode. The saved form is
  `RulerPosition { page, index (line), x }`, which survives mode switches (`findUnit`).
- **All moves are queued** (`enqueue`) because loading a page's lines is async. A step
  that finishes after the step mode changed is dropped.
- **The paper spans whole lines and the full page width.** Its edge sits under the last
  line of the current unit. A step that wouldn't move the edge (sentence ends on the
  same line) is skipped.
- **Drawing:** one `.ruler-layer` in the scroll container. Each nearby page gets a
  `.ruler-veil` holding a **blurred copy of the page canvas**. The copy is made once per
  (canvas, blur) and cached in `blurred`; far pages are evicted in `writeWindow`. Roles
  by reading order: pages before the current one are sharp, the current page is masked
  from the paper edge down (`--y1`), later pages are fully frosted.
- **Motion:** the paper and the page scroll are animated by **one clock** (`anim`,
  `runAnimation`). In "fixed" mode both move the same distance with the same easing, so
  the edge holds still on screen. `rebaseAnimation` retargets mid-move.
- **User vs our scrolling:** `autoScrollUntil` marks our own scrolls; anything else sets
  `userScrolled`, and the next step restarts from what's on screen.
- `afterLayoutChange()` must be called after zoom/spread changes; `pageRendered(n)` after
  PDF.js redraws a page.

Performance traps: never re-blur per frame (the copy cache is the whole trick), and
keep per-frame work in `writeWindow` to transforms and CSS variables.
