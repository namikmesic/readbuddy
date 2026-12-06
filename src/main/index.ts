// MAIN PROCESS — the "backend". Plain Node.js with access to the file system,
// native dialogs and menus, the Claude API key and calls (ai.ts), SQLite (db.ts).
//
// It has no DOM. The UI runs in a separate renderer process, and the two talk
// over IPC (see src/preload/index.ts for the bridge).

import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { IPC, type AskRequest, type NoteInput, type NotePatch, type OpenedBook, type Theme } from '../shared/api'
import * as ai from './ai'
import * as noteTools from './noteTools'
import * as readerNotes from './readerNotes'
import { addRecent, applyTheme, getTheme, isRecent, listRecent, setTheme } from './settings'
import * as session from './session'

let mainWindow: BrowserWindow | null = null
/** The window's page is loaded and listening for books. */
let windowReady = false
/** Books asked for before the window could take them (launch, macOS Open With). */
const pendingBooks: string[] = []

function createWindow(): void {
  windowReady = false
  const win = (mainWindow = new BrowserWindow({
    width: 1100,
    height: 900,
    show: false, // shown once ready, avoids a white flash
    title: 'ReadBuddy',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // Security defaults, spelled out: the UI gets no Node.js access at all,
      // only the small API the preload script exposes.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  }))

  win.once('ready-to-show', () => win.show())
  // macOS keeps the app running with no window: forget it, so nothing uses a dead one.
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
      windowReady = false
    }
  })
  // Reloading: not listening again until the page says so.
  win.webContents.on('did-start-loading', () => {
    if (mainWindow === win) windowReady = false
  })

  // Links inside a PDF (http://...) open in the real browser, never inside our window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault()
  })

  // In `npm run dev`, electron-vite serves the UI with live reload.
  // Otherwise load the built files from disk.
  // The saved theme travels in the URL, so the page's very first frame has the right colors.
  const theme = getTheme()
  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}?theme=${theme}`)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), { query: { theme } })
  }
}

async function openBook(path: string): Promise<void> {
  if (!mainWindow || !windowReady) {
    // Sent once the page is listening (see rendererReady).
    pendingBooks.push(path)
    if (!mainWindow && app.isReady()) createWindow()
    return
  }
  const win = mainWindow
  try {
    const data = await readFile(path)
    const book: OpenedBook = { name: basename(path), path, data: new Uint8Array(data) }
    if (!win.isDestroyed()) win.webContents.send(IPC.bookOpened, book)
    app.addRecentDocument(path)
    addRecent(path) // for the start screen's Recent list
  } catch (err) {
    dialog.showErrorBox('Could not open file', `${path}\n\n${String(err)}`)
  }
}

async function showOpenDialog(): Promise<void> {
  if (!mainWindow) createWindow()
  if (!mainWindow) return
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  if (!result.canceled && result.filePaths[0]) await openBook(result.filePaths[0])
}

/** A .pdf path given on the command line: `npm start -- ~/books/sicp.pdf` */
function pdfFromCommandLine(): string | undefined {
  return process.argv
    .slice(1)
    .filter((arg) => arg.toLowerCase().endsWith('.pdf'))
    .map((arg) => resolve(arg))
    .find((path) => existsSync(path))
}

/** Ask the UI to do something (from a menu item). */
function sendCommand(command: string): void {
  mainWindow?.webContents.send(IPC.command, command)
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { label: 'AI Settings…', click: () => sendCommand('ai-settings') },
              { label: 'Compact AI Conversation Now', click: () => sendCommand('ai-compact') },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const }
            ]
          }
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => showOpenDialog() },
        { label: 'Export Notes…', click: () => sendCommand('notes-export') },
        ...(isMac
          ? []
          : [
              { label: 'AI Settings…', click: () => sendCommand('ai-settings') },
              { label: 'Compact AI Conversation Now', click: () => sendCommand('ai-compact') }
            ]),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    // Needed on macOS for Cmd+C / Cmd+A to work in the text layer.
    { role: 'editMenu' },
    {
      label: 'View',
      // No built-in zoom items here on purpose: Cmd +/- zoom the PDF (handled in the UI),
      // not the whole window.
      submenu: [
        {
          label: 'Appearance',
          submenu: (['system', 'light', 'dark'] as Theme[]).map((theme) => ({
            label: { system: 'Match System', light: 'Light', dark: 'Dark' }[theme],
            type: 'radio' as const,
            checked: getTheme() === theme,
            click: () => changeTheme(theme)
          }))
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

ipcMain.handle(IPC.showOpenDialog, () => showOpenDialog())

// Recent books (start screen). Only paths already in the list can be opened this way.
ipcMain.handle(IPC.recentList, () => listRecent())
ipcMain.handle(IPC.recentOpen, (_e, path: string) => {
  if (typeof path === 'string' && isRecent(path)) return openBook(path)
})

// Theme: one source of truth here; the menu and the toolbar button both change it.
function changeTheme(theme: Theme): void {
  setTheme(theme)
  buildMenu() // update the radio checkmark
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send(IPC.themeChanged, theme)
}
ipcMain.handle(IPC.themeGet, () => getTheme())
ipcMain.handle(IPC.themeSet, (_e, theme: Theme) => changeTheme(theme))

// AI: the UI asks, the backend (which holds the API key) talks to Claude and
// streams the answer back to the window that asked.
ipcMain.handle(IPC.aiHasKey, () => ai.hasKey())
ipcMain.handle(IPC.aiSetKey, (_e, key: string) => ai.setKey(key))
ipcMain.handle(IPC.aiClearKey, () => ai.clearKey())
ipcMain.handle(IPC.aiAsk, (e, req: AskRequest) => {
  const sender = e.sender
  // Returns once the question is stored; the answer then streams back as events.
  return ai.ask(req, (event) => {
    if (!sender.isDestroyed()) sender.send(IPC.aiEvent, event)
  })
})
ipcMain.on(IPC.aiCancel, (_e, requestId: string) => ai.cancel(requestId))
ipcMain.handle(IPC.aiUndoNoteChange, (_e, bookId: string, turnId: number, index: number) => noteTools.undoChange(bookId, turnId, index))
ipcMain.handle(IPC.aiCompact, (e, bookId: string, title: string) => {
  const sender = e.sender
  void ai.compact(bookId, title, 'manual', (event) => {
    if (!sender.isDestroyed()) sender.send(IPC.aiEvent, event)
  })
})
ipcMain.handle(IPC.sessionLoad, (_e, bookId: string) => session.loadTurns(bookId))

// The reader's own notes and to-dos.
ipcMain.handle(IPC.notesList, (_e, bookId: string) => readerNotes.list(bookId))
ipcMain.handle(IPC.notesAdd, (_e, bookId: string, note: NoteInput) => readerNotes.add(bookId, note))
ipcMain.handle(IPC.notesUpdate, (_e, bookId: string, id: number, patch: NotePatch) => readerNotes.update(bookId, id, patch))
ipcMain.handle(IPC.notesRemove, (_e, bookId: string, id: number) => readerNotes.remove(bookId, id))
ipcMain.handle(IPC.notesRestore, (_e, bookId: string, id: number) => readerNotes.restore(bookId, id))
ipcMain.handle(IPC.notesExport, async (e, bookId: string, title: string) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  // File names can't hold / : etc. on every system.
  const safe = title.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 100) || 'Book'
  const options = {
    title: 'Export notes',
    defaultPath: join(app.getPath('documents'), `${safe} - notes.md`),
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  }
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  await writeFile(result.filePath, readerNotes.toMarkdown(bookId, title), 'utf8')
  return result.filePath
})
ipcMain.handle(IPC.sessionDeleteTurns, (_e, bookId: string, ids: number[]) => session.deleteTurns(bookId, ids))

// The UI tells us when it's listening, so books (command line, Open With) aren't sent too early.
ipcMain.on(IPC.rendererReady, (e) => {
  if (e.sender !== mainWindow?.webContents) return
  windowReady = true
  for (const path of pendingBooks.splice(0)) void openBook(path)
})

// macOS: "Open With → ReadBuddy" or dropping a file on the Dock icon. This can
// arrive before the app is ready (launched by opening a file): it's queued.
app.on('open-file', (event, path) => {
  event.preventDefault()
  void openBook(path)
})

app.whenReady().then(() => {
  const fromCommandLine = pdfFromCommandLine()
  if (fromCommandLine) pendingBooks.push(fromCommandLine)
  applyTheme() // before the window exists, so there's no light/dark flash
  buildMenu()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
