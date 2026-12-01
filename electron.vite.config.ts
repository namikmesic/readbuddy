import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import { normalizePath } from 'vite'
import { viteStaticCopy } from 'vite-plugin-static-copy'

// PDF.js loads some data files at runtime, only when a PDF needs them:
//   cmaps/          character maps for CJK and other non-Latin text
//   standard_fonts/ the 14 "standard" fonts that PDFs may use without embedding
//   wasm/           decoders for JPEG 2000 / JBIG2 images (common in scanned books)
//   iccs/           color profiles
// We copy them next to the UI so they're served from the app itself.
const pdfjsAsset = (dir: string) => ({
  src: normalizePath(resolve(__dirname, 'node_modules/pdfjs-dist', dir)),
  dest: 'pdfjs',
  rename: { stripBase: 2 } // node_modules/pdfjs-dist/cmaps/x -> pdfjs/cmaps/x
})

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    plugins: [
      viteStaticCopy({
        targets: ['cmaps', 'standard_fonts', 'wasm', 'iccs'].map(pdfjsAsset)
      })
    ]
  }
})
