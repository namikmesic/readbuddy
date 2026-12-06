// PRELOAD — the bridge. Runs before the UI loads, in a sandbox that can do IPC
// but has no file system access. It exposes a tiny, explicit API on
// `window.readbuddy`: the UI can do exactly these things and nothing else.
// (Same idea as Tauri's capabilities allowlist.) Note what's NOT here: the API
// key. The UI can set or clear it, but never read it back.

import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type AiEvent, type OpenedBook, type ReadBuddyApi, type Theme } from '../shared/api'

const api: ReadBuddyApi = {
  showOpenDialog: () => ipcRenderer.invoke(IPC.showOpenDialog),

  onBookOpened: (callback) => {
    ipcRenderer.on(IPC.bookOpened, (_event, book: OpenedBook) => callback(book))
    ipcRenderer.send(IPC.rendererReady)
  },

  onCommand: (callback) => {
    ipcRenderer.on(IPC.command, (_event, command: string) => callback(command))
  },

  recent: {
    list: () => ipcRenderer.invoke(IPC.recentList),
    open: (path) => ipcRenderer.invoke(IPC.recentOpen, path)
  },

  ai: {
    hasKey: () => ipcRenderer.invoke(IPC.aiHasKey),
    setKey: (key) => ipcRenderer.invoke(IPC.aiSetKey, key),
    clearKey: () => ipcRenderer.invoke(IPC.aiClearKey),
    ask: (request) => ipcRenderer.invoke(IPC.aiAsk, request),
    cancel: (requestId) => ipcRenderer.send(IPC.aiCancel, requestId),
    compact: (bookId, title) => ipcRenderer.invoke(IPC.aiCompact, bookId, title),
    onEvent: (callback) => {
      ipcRenderer.on(IPC.aiEvent, (_event, e: AiEvent) => callback(e))
    },
    undoNoteChange: (bookId, turnId, index) => ipcRenderer.invoke(IPC.aiUndoNoteChange, bookId, turnId, index)
  },

  theme: {
    get: () => ipcRenderer.invoke(IPC.themeGet),
    set: (theme) => ipcRenderer.invoke(IPC.themeSet, theme),
    onChange: (callback) => {
      ipcRenderer.on(IPC.themeChanged, (_event, theme: Theme) => callback(theme))
    }
  },

  notes: {
    list: (bookId) => ipcRenderer.invoke(IPC.notesList, bookId),
    add: (bookId, note) => ipcRenderer.invoke(IPC.notesAdd, bookId, note),
    update: (bookId, id, patch) => ipcRenderer.invoke(IPC.notesUpdate, bookId, id, patch),
    remove: (bookId, id) => ipcRenderer.invoke(IPC.notesRemove, bookId, id),
    restore: (bookId, id) => ipcRenderer.invoke(IPC.notesRestore, bookId, id),
    exportMarkdown: (bookId, title) => ipcRenderer.invoke(IPC.notesExport, bookId, title)
  },

  session: {
    load: (bookId) => ipcRenderer.invoke(IPC.sessionLoad, bookId),
    deleteTurns: (bookId, ids) => ipcRenderer.invoke(IPC.sessionDeleteTurns, bookId, ids)
  }
}

contextBridge.exposeInMainWorld('readbuddy', api)
