// Markdown rendering for Claude's answers.
//
// marked: a mature CommonMark + GitHub-flavoured Markdown parser (nesting like
//   **bold with `code`**, tables, quotes, links, nested lists).
// DOMPurify: the standard HTML sanitizer. marked produces HTML; DOMPurify strips
//   anything that could run code (scripts, event handlers, javascript: links)
//   before it touches the page. Model output is untrusted input, like any web text.

import DOMPurify from 'dompurify'
import { Marked } from 'marked'

const markdown = new Marked({ gfm: true, breaks: false, async: false })

// Never treat the answer's text as HTML: raw tags like <img onerror=...> are shown
// as literal text. Answers don't need HTML, and untrusted HTML shouldn't even be
// parsed. DOMPurify below stays as a second safety net.
const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
markdown.use({ renderer: { html: ({ text }) => escapeHtml(text) } })

// Links open in the real browser (the main process routes target=_blank there).
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer')
  }
})

export function renderMarkdown(source: string): DocumentFragment {
  const html = markdown.parse(source) as string
  return DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    // No images, forms or embeds in answers; just text formatting.
    FORBID_TAGS: ['img', 'style', 'form', 'input', 'button', 'iframe', 'svg', 'math'],
    FORBID_ATTR: ['style']
  })
}
