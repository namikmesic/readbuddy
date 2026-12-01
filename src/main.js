// `withGlobalTauri: true` in tauri.conf.json exposes the Tauri API on window,
// so this hello world needs no npm/bundler.
const { invoke } = window.__TAURI__.core;
const { open } = window.__TAURI__.dialog;

const $ = (id) => document.getElementById(id);
const img = $("page");

let pageCount = 0;
let current = 0; // 0-based page index

async function openFile(path) {
  try {
    const info = await invoke("open_pdf", { path });
    pageCount = info.page_count;
    $("title").textContent = info.title ? `${info.title} — ${info.file_name}` : info.file_name;
    await showPage(0);
  } catch (e) {
    showError(e);
  }
}

async function showPage(index) {
  current = index;
  $("pageinfo").textContent = `${current + 1} / ${pageCount}`;
  $("prev").disabled = current === 0;
  $("next").disabled = current >= pageCount - 1;

  // Ask Rust for an image as wide as the on-screen <img>, times devicePixelRatio
  // so it stays sharp on Retina/HiDPI screens.
  const cssWidth = Math.min($("viewport").clientWidth - 48, 900);
  const width = Math.round(cssWidth * window.devicePixelRatio);

  try {
    const bytes = await invoke("render_page", { index, width }); // ArrayBuffer of PNG
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    if (img.src) URL.revokeObjectURL(img.src); // free the previous page's memory
    img.src = url;
    $("viewport").scrollTop = 0;
    $("error").hidden = true;
  } catch (e) {
    showError(e);
  }
}

function showError(e) {
  $("error").textContent = String(e);
  $("error").hidden = false;
}

$("open").addEventListener("click", async () => {
  const path = await open({ filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (path) openFile(path);
});
$("prev").addEventListener("click", () => current > 0 && showPage(current - 1));
$("next").addEventListener("click", () => current < pageCount - 1 && showPage(current + 1));

document.addEventListener("keydown", (e) => {
  if (!pageCount) return;
  if (e.key === "ArrowRight" || e.key === "PageDown") $("next").click();
  if (e.key === "ArrowLeft" || e.key === "PageUp") $("prev").click();
});

// `cargo run -- some.pdf` opens that file straight away.
invoke("startup_file").then((path) => path && openFile(path));
