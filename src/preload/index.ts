// PRELOAD — the bridge. Runs before the UI loads, in a sandbox that can do IPC
// but has no file system access. It exposes a tiny, explicit API on
// `window.readbuddy`: the UI can do exactly these things and nothing else.
// (Same idea as Tauri's capabilities allowlist.)

import { contextBridge, ipcRenderer } from 'electron'
import { IPC, type OpenedBook, type ReadBuddyApi } from '../shared/api'

const api: ReadBuddyApi = {
  showOpenDialog: () => ipcRenderer.invoke(IPC.showOpenDialog),

  onBookOpened: (callback) => {
    ipcRenderer.on(IPC.bookOpened, (_event, book: OpenedBook) => callback(book))
    ipcRenderer.send(IPC.rendererReady)
  }
}

contextBridge.exposeInMainWorld('readbuddy', api)
