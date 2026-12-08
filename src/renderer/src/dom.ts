// Small DOM helpers shared by the UI modules.

/** An element by id (the markup is static: see index.html). */
export const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

/** Segmented buttons (a group of buttons with data-value): one click handler for the group. */
export function onPick(groupId: string, apply: (value: string) => void): void {
  $(groupId).addEventListener('click', (e) => {
    const value = (e.target as HTMLElement).closest('button')?.dataset.value
    if (value) apply(value)
  })
}

/** Show which button of a segmented group is chosen (aria-pressed). */
export function showPicked(groupId: string, value: string): void {
  for (const b of $(groupId).querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-pressed', String(b.dataset.value === value))
}
