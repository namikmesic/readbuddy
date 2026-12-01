// Hides the extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! ReadBuddy, hello-world edition.
//!
//! The split:
//!   Rust (this file)  -> opens the PDF with PDFium and renders a page to PNG bytes
//!   Webview (src/)    -> buttons + an <img> that shows those PNG bytes
//!
//! The webview talks to us via `invoke("command_name", {args})`, which lands in
//! the functions marked `#[tauri::command]` below. Think of them as API
//! endpoints, except the transport is in-process IPC instead of HTTP.

use std::{io::Cursor, path::PathBuf, sync::Mutex};

use pdfium_render::prelude::*;
use serde::Serialize;
use tauri::{ipc::Response, State};

/// Shared state that every command can access.
struct AppState {
    /// Handle to the PDFium C library. Loaded once at startup.
    pdfium: Pdfium,
    /// The currently open file.
    ///
    /// We store the *path*, not an open PdfDocument. A PdfDocument borrows the
    /// Pdfium handle (it has a lifetime) and wraps raw C pointers, so parking
    /// it in shared state takes extra plumbing. Re-opening per render is cheap:
    /// PDFium only reads the trailer + xref up front and loads objects lazily.
    current: Mutex<Option<PathBuf>>,
}

/// What we tell the UI after opening a file. `Serialize` turns it into JSON.
#[derive(Serialize)]
struct DocInfo {
    file_name: String,
    page_count: i32,
    title: Option<String>,
}

/// Convert any error into a String, which Tauri hands to JS as a rejected Promise.
fn err(e: impl std::fmt::Debug) -> String {
    format!("{e:?}")
}

#[tauri::command]
async fn open_pdf(state: State<'_, AppState>, path: String) -> Result<DocInfo, String> {
    let path = PathBuf::from(path);
    let doc = state.pdfium.load_pdf_from_file(&path, None).map_err(err)?;

    let info = DocInfo {
        file_name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        page_count: doc.pages().len(),
        // From the PDF's /Info dictionary. Often missing or junk like "Microsoft Word - final_v3.docx".
        title: doc
            .metadata()
            .get(PdfDocumentMetadataTagType::Title)
            .map(|t| t.value().to_string())
            .filter(|t| !t.trim().is_empty()),
    };

    *state.current.lock().unwrap() = Some(path);
    Ok(info)
}

/// Render one page to a PNG, `width` pixels wide (height follows the page's aspect ratio).
/// Returns raw bytes; JS receives them as an ArrayBuffer (no base64/JSON overhead).
#[tauri::command]
async fn render_page(state: State<'_, AppState>, index: i32, width: i32) -> Result<Response, String> {
    let path = state.current.lock().unwrap().clone().ok_or("no document open")?;
    let doc = state.pdfium.load_pdf_from_file(&path, None).map_err(err)?;
    let page = doc.pages().get(index).map_err(err)?;

    // This is where PDFium runs the page's content stream (BT ... Tj ... ET etc.)
    // and paints it into a pixel buffer.
    let bitmap = page
        .render_with_config(&PdfRenderConfig::new().set_target_width(width))
        .map_err(err)?;

    let mut png = Vec::new();
    bitmap
        .as_image()
        .map_err(err)?
        .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(err)?;

    Ok(Response::new(png))
}

/// Path passed on the command line (`cargo run -- book.pdf`), if any.
#[tauri::command]
fn startup_file() -> Option<String> {
    std::env::args().nth(1)
}

/// PDFium is a C/C++ shared library (.so / .dylib / .dll) that we load at runtime.
/// Look for it in: $PDFIUM_DIR, then src-tauri/pdfium/{lib,bin} (where
/// scripts/get-pdfium.sh puts it), then the system library path.
fn load_pdfium() -> Pdfium {
    let dev_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("pdfium");
    let candidates = [
        std::env::var_os("PDFIUM_DIR").map(PathBuf::from),
        Some(dev_dir.join("lib")), // macOS / Linux archive layout
        Some(dev_dir.join("bin")), // Windows archive layout
    ];

    // Remember why each attempt failed, so the final error explains itself.
    let mut tried = Vec::new();

    for dir in candidates.into_iter().flatten() {
        let lib = Pdfium::pdfium_platform_library_name_at_path(&dir);
        if !lib.exists() {
            tried.push(format!("  {}\n    -> file not found", lib.display()));
            continue;
        }
        match Pdfium::bind_to_library(&lib) {
            Ok(bindings) => {
                println!("Loaded PDFium from {}", lib.display());
                return Pdfium::new(bindings);
            }
            // File exists but the OS loader refused it: wrong CPU architecture,
            // corrupted download, blocked by macOS security, ...
            Err(e) => tried.push(format!("  {}\n    -> {e:?}", lib.display())),
        }
    }

    match Pdfium::bind_to_system_library() {
        Ok(bindings) => Pdfium::new(bindings),
        Err(_) => {
            tried.push("  system library paths\n    -> not found".into());
            panic!(
                "Could not load PDFium. Tried:\n{}\n\nRun scripts/get-pdfium.sh first.",
                tried.join("\n")
            )
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            pdfium: load_pdfium(),
            current: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![open_pdf, render_page, startup_file])
        .run(tauri::generate_context!())
        .expect("error while running ReadBuddy");
}
