// A tiny Markdown renderer for Claude's answers.
//
// It only builds DOM nodes and sets their textContent, never innerHTML, so
// whatever the model writes can't turn into HTML or scripts in our window.
// Supports what answers actually use: paragraphs, headings, bullet and numbered
// lists, code blocks, `inline code`, **bold** and *italic*.

export function renderMarkdown(source: string): DocumentFragment {
  const root = document.createDocumentFragment()
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // ```code block``` (also renders while still streaming, before the closing fence)
    if (line.trimStart().startsWith('```')) {
      const code: string[] = []
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) code.push(lines[i++])
      i++ // closing fence
      const pre = document.createElement('pre')
      const el = document.createElement('code')
      el.textContent = code.join('\n')
      pre.append(el)
      root.append(pre)
      continue
    }

    // # Heading
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      const h = document.createElement('h4')
      appendInline(h, heading[2])
      root.append(h)
      i++
      continue
    }

    // - bullet / 1. numbered list
    const listItem = /^\s*([-*•]|\d+[.)])\s+/
    if (listItem.test(line)) {
      const ordered = /^\s*\d/.test(line)
      const list = document.createElement(ordered ? 'ol' : 'ul')
      while (i < lines.length && listItem.test(lines[i])) {
        const li = document.createElement('li')
        appendInline(li, lines[i].replace(listItem, ''))
        list.append(li)
        i++
      }
      root.append(list)
      continue
    }

    if (!line.trim()) {
      i++
      continue
    }

    // Paragraph: consecutive non-empty lines that aren't another block.
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trimStart().startsWith('```') &&
      !/^#{1,4}\s/.test(lines[i]) &&
      !listItem.test(lines[i])
    ) {
      para.push(lines[i++])
    }
    const p = document.createElement('p')
    appendInline(p, para.join(' '))
    root.append(p)
  }
  return root
}

/** `code`, **bold**, *italic* / _italic_. Everything else is plain text. */
function appendInline(parent: HTMLElement, text: string): void {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0
    if (at > last) parent.append(text.slice(last, at))
    const token = match[0]
    let el: HTMLElement
    if (token.startsWith('`')) {
      el = document.createElement('code')
      el.textContent = token.slice(1, -1)
    } else if (token.startsWith('**')) {
      el = document.createElement('strong')
      el.textContent = token.slice(2, -2)
    } else {
      el = document.createElement('em')
      el.textContent = token.slice(1, -1)
    }
    parent.append(el)
    last = at + token.length
  }
  if (last < text.length) parent.append(text.slice(last))
}
