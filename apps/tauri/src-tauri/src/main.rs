#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// The build passes `--report=<file>` to see that the installed app gets as far
/// as showing its page. Without it nothing is written.
#[tauri::command]
fn page_loaded(agent: String) -> Result<(), String> {
    let report = std::env::args().find_map(|arg| arg.strip_prefix("--report=").map(String::from));
    match report {
        Some(path) => std::fs::write(path, agent).map_err(|error| error.to_string()),
        None => Ok(()),
    }
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![page_loaded])
        .run(tauri::generate_context!())
        .expect("the app could not start");
}
