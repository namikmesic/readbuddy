# ReadBuddy

A PDF/e-book reader with an integrated AI assistant (eventually). Right now: a hello-world app that opens a PDF and renders its pages.

**Stack:** [Tauri 2](https://tauri.app) (Rust backend + webview UI) and [`pdfium-render`](https://crates.io/crates/pdfium-render), a Rust wrapper around PDFium, Chrome's PDF engine.

```
src/                 UI: plain HTML/CSS/JS, no bundler
  main.js            calls Rust via invoke("open_pdf") / invoke("render_page")
src-tauri/
  src/main.rs        Rust commands: open PDF, render page -> PNG bytes
  tauri.conf.json    window, CSP, bundle settings
  capabilities/      allowlist of what the UI's JavaScript may call
  pdfium/            PDFium shared library (downloaded, gitignored)
scripts/
  get-pdfium.sh      downloads PDFium for your OS
```

## How a page gets on screen

1. You pick a file. JS calls `invoke("open_pdf", { path })`.
2. Rust opens it with PDFium and returns `{ page_count, title, file_name }` as JSON.
3. JS calls `invoke("render_page", { index, width })`.
4. PDFium runs that page's content stream and paints it into a bitmap. Rust encodes it as PNG and returns the raw bytes.
5. JS wraps the bytes in a Blob URL and puts it in an `<img>`.

There's no text layer yet, so you can't select text. That's the next step.

## Setup

1. Install Rust: https://rustup.rs
2. Install Tauri's OS prerequisites: https://tauri.app/start/prerequisites/
   - macOS: `xcode-select --install`
   - Linux (Debian/Ubuntu): `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev libxdo-dev build-essential pkg-config`
   - Windows: Microsoft C++ Build Tools + WebView2 (already on Windows 11)
3. Download PDFium:
   ```bash
   ./scripts/get-pdfium.sh
   ```
   If the app later fails to load PDFium, pin the build `pdfium-render` targets: `PDFIUM_VERSION=8125 ./scripts/get-pdfium.sh`

## Run

```bash
cd src-tauri
cargo run                    # then click "Open PDF…"
cargo run -- ~/some/book.pdf # or open a file straight away
```

Arrow keys or PageUp/PageDown flip pages.
