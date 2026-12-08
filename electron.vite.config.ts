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

// Test coverage builds (READBUDDY_COVERAGE=1, see scripts/coverage.mjs) embed source maps
// and skip minifying, so measured coverage maps back to lines in src/.
const coverage = process.env['READBUDDY_COVERAGE'] === '1'
const build = coverage ? { sourcemap: 'inline' as const, minify: false } : {}

export default defineConfig({
  main: { build },
  preload: { build },
  renderer: {
    build,
    plugins: [
      viteStaticCopy({
        targets: ['cmaps', 'standard_fonts', 'wasm', 'iccs'].map(pdfjsAsset)
      })
    ]
  }
})
