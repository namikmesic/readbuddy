// A handful of simple line icons, drawn as SVG paths on a 24×24 grid.
// They take the text colour (currentColor), so they work in light and dark.
// In HTML: <button data-icon="folder"> — fillIcons() puts the icon in.

const PATHS: Record<string, string> = {
  folder: 'M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  minus: 'M6 12h12',
  plus: 'M12 6v12M6 12h12',
  chevron: 'M8 10l4 4 4-4',
  // Display options: an open book.
  book: 'M3 5.5h5.5A3.5 3.5 0 0 1 12 9v10a2.5 2.5 0 0 0-2.5-2.5H3zM21 5.5h-5.5A3.5 3.5 0 0 0 12 9v10a2.5 2.5 0 0 1 2.5-2.5H21z',
  // Ruler: lines of text above a sheet of paper.
  ruler: 'M5 5.5h14M5 9.5h14M5 13.5h9M3 17h18v3.5H3z',
  // AI: sparkles.
  sparkles: 'M11 3.5l1.6 4.4 4.4 1.6-4.4 1.6L11 15.5l-1.6-4.4L5 9.5l4.4-1.6zM18 14l.8 2.2 2.2.8-2.2.8L18 20l-.8-2.2-2.2-.8 2.2-.8z',
  // Settings: two sliders.
  settings: 'M4 7h8.5M17.5 7H20M4 17h2.5M11.5 17H20M15 4.5a2.5 2.5 0 1 1 0 5a2.5 2.5 0 1 1 0-5zM9 14.5a2.5 2.5 0 1 1 0 5a2.5 2.5 0 1 1 0-5z',
  // Notes: a page with lines. Edit: a pencil.
  note: 'M6.5 3.5h8l3.5 3.5v13.5H6.5zM14.5 3.5V7H18M9.5 11h5M9.5 14h5M9.5 17h3',
  edit: 'M4.5 19.5h4l10-10-4-4-10 10zM13 7l4 4',
  // Notes tab (toolbar, start screen): a notepad with a pencil, so it doesn't read as "page".
  notes: 'M13.5 20H5.5V4.5h11v6M8.5 8.5h5M8.5 11.5h4M8.5 14.5h2M13.5 20v-2.5l5.5-5.5 2.5 2.5-5.5 5.5z',
  // Key setup: the key is locked away; you pay per question.
  lock: 'M6 11h12v9.5H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  coin: 'M12 3.5a8.5 8.5 0 1 1 0 17a8.5 8.5 0 1 1 0-17zM14.5 9.5c-.4-.9-1.3-1.5-2.5-1.5-1.4 0-2.5.8-2.5 1.9s1 1.6 2.5 1.9 2.5.8 2.5 2-1.1 2-2.5 2c-1.2 0-2.2-.6-2.6-1.6M12 6.5V8M12 16v1.5',
  // Side thread: a speech bubble.
  reply: 'M4.5 5.5h15v10h-9l-4.5 3.5v-3.5H4.5z',
  back: 'M19 12H5M11 18l-6-6 6-6',
  trash: 'M4 7h16M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 11v5M14 11v5',
  close: 'M6 6l12 12M18 6L6 18',
  search: 'M10.5 4.5a6 6 0 1 1 0 12a6 6 0 1 1 0-12zM15 15l5 5',
  alert: 'M12 4l9 16H3zM12 10v4.5M12 17v.5'
}

export function icon(name: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('icon-svg')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', PATHS[name] ?? '')
  svg.append(path)
  return svg
}

/** Put the icon into every element with a data-icon attribute. */
export function fillIcons(root: ParentNode = document): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-icon]')) {
    if (!el.querySelector('.icon-svg')) el.prepend(icon(el.dataset.icon!))
  }
}
