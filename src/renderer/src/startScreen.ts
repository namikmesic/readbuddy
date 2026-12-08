// The start screen (before a book is open): Open, and the recent books. The backend
// keeps the list (paths) and only opens paths that are on it.

import type { RecentBook } from '../../shared/api'
import { $ } from './dom'

function recentItem(book: RecentBook): HTMLLIElement {
  const li = document.createElement('li')
  const button = document.createElement('button')
  button.className = 'recent-book'
  button.title = book.path
  const name = document.createElement('span')
  name.className = 'recent-name'
  name.textContent = book.name
  const folder = document.createElement('span')
  folder.className = 'recent-folder'
  folder.textContent = book.folder
  button.append(name, folder)
  button.addEventListener('click', () => void window.readbuddy.recent.open(book.path))
  li.append(button)
  return li
}

/** The Open buttons (toolbar and start screen) and the recent books. */
export function setUpOpening(): void {
  for (const id of ['open', 'open-empty']) $(id).addEventListener('click', () => window.readbuddy.showOpenDialog())
  void showRecent()
}

async function showRecent(): Promise<void> {
  const books = await window.readbuddy.recent.list()
  $('recent-list').replaceChildren(...books.map(recentItem))
  $('recent').hidden = books.length === 0
}
