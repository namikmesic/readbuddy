// Runs at compile time: reads tauri.conf.json + capabilities/ and generates
// the glue code (permissions, embedded frontend assets, icons).
fn main() {
    tauri_build::build()
}
