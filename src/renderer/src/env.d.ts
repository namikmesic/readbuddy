import type { ReadBuddyApi } from '../../shared/api'

// Tell TypeScript about the API that src/preload/index.ts puts on `window`.
declare global {
  interface Window {
    readbuddy: ReadBuddyApi
  }
}
