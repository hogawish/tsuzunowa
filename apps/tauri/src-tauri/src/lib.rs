mod archive;
mod database;
mod dialog;
mod failure;
mod files;
mod handoff;
mod mark;
mod places;
mod shell;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value as Json;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{Manager, State, Url, WebviewWindow};

use database::{Answer, Databases, Param};
use dialog::Ask;
use failure::{Failure, Outcome};
use handoff::{Open, Server};
use places::Places;

/// Whether a link started the app, which is for its first screen. True once: a
/// workspace that is opened there loads the page anew.
struct AtStart(AtomicBool);

/// What the installer writes into the link. The address itself is not passed
/// on, and nothing but this is looked at.
const START: &str = "--start";

#[tauri::command]
fn shows_start(at_start: State<AtStart>) -> bool {
    at_start.0.swap(false, Ordering::Relaxed)
}

/// Tells apart the windows of the taskbar while a workspace is open.
#[tauri::command]
fn mark_window(window: WebviewWindow, is_open: bool) -> Outcome<()> {
    mark::set(&window, is_open)
}

#[tauri::command]
fn data_folder(places: State<Places>) -> String {
    places.root().to_string_lossy().into_owned()
}

#[tauri::command(async)]
fn database_open(
    places: State<Places>,
    databases: State<Databases>,
    path: String,
    readonly: bool,
) -> Outcome<u32> {
    if path == ":memory:" {
        return databases.open(None, false);
    }
    databases.open(Some(&places.inside(&path)?), readonly)
}

#[tauri::command(async)]
fn database_query(
    databases: State<Databases>,
    id: u32,
    sql: String,
    params: Vec<Param>,
) -> Outcome<Answer> {
    databases.query(id, &sql, params)
}

#[tauri::command(async)]
fn database_close(databases: State<Databases>, id: u32) {
    databases.close(id);
}

#[tauri::command(async)]
fn file_exists(places: State<Places>, path: String) -> Outcome<bool> {
    Ok(places.inside(&path)?.exists())
}

#[tauri::command(async)]
fn file_size(places: State<Places>, path: String) -> Outcome<u64> {
    Ok(std::fs::metadata(places.inside(&path)?)?.len())
}

#[tauri::command(async)]
fn file_list(places: State<Places>, path: String) -> Outcome<Vec<String>> {
    files::list(&places.inside(&path)?)
}

#[tauri::command(async)]
fn file_make_folder(places: State<Places>, path: String) -> Outcome<()> {
    Ok(std::fs::create_dir_all(places.inside(&path)?)?)
}

#[tauri::command(async)]
fn file_delete(places: State<Places>, path: String) -> Outcome<()> {
    files::delete(&places.inside(&path)?)
}

#[tauri::command(async)]
fn file_copy(places: State<Places>, from: String, to: String) -> Outcome<()> {
    // Saving an attachment goes to a place a person chose.
    let to = places.inside(&to).or_else(|_| places.chosen(&to))?;
    files::copy(&places.inside(&from)?, &to)
}

#[tauri::command(async)]
fn file_rename(places: State<Places>, from: String, to: String) -> Outcome<()> {
    Ok(std::fs::rename(places.inside(&from)?, places.inside(&to)?)?)
}

#[tauri::command(async)]
fn file_read(places: State<Places>, path: String) -> Outcome<Response> {
    Ok(Response::new(std::fs::read(places.inside(&path)?)?))
}

/// The bytes are the body of the request and the rest is in its headers, so
/// that a large file does not have to be written out as text.
#[tauri::command(async)]
fn file_write(places: State<Places>, request: Request) -> Outcome<()> {
    let header = |name: &str| {
        let value = request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok());
        value.ok_or_else(|| Failure::new("refused", format!("{name} is missing.")))
    };
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(Failure::new("refused", "Expected bytes."));
    };
    let path = places.inside(&decode(header("x-path")?)?)?;
    match header("x-mode")? {
        "append" => files::write(&path, bytes, true),
        "replace" => files::replace(&path, bytes),
        "once" => handoff::write_once(&path, bytes),
        _ => files::write(&path, bytes, false),
    }
}

#[tauri::command(async)]
fn file_hash(places: State<Places>, path: String) -> Outcome<String> {
    handoff::hash(&places.inside(&path)?)
}

/// Whether the app that opens a server is installed.
#[tauri::command]
fn server_app_exists() -> bool {
    handoff::server_app().is_some()
}

#[tauri::command]
fn server_app_open(id: String) -> Outcome<()> {
    handoff::open_server_app(Open::Move(&id))
}

#[tauri::command(async)]
fn servers_list(app: tauri::AppHandle) -> Outcome<Vec<Server>> {
    let folder = find_servers_folder(&app).map_err(|error| Failure::new("io", error))?;
    Ok(handoff::servers(&folder))
}

/// Opens a server of that list, or the list itself.
#[tauri::command]
fn server_open(id: Option<String>) -> Outcome<()> {
    handoff::open_server_app(id.as_deref().map_or(Open::List, Open::Server))
}

/// Paths are not always ASCII, which is all that a header can carry.
fn decode(path: &str) -> Outcome<String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(path)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .ok_or_else(|| Failure::new("refused", "This is not a path."))
}

fn ask(window: &WebviewWindow, places: &Places, ask: Ask) -> Outcome<Option<PathBuf>> {
    #[cfg(debug_assertions)]
    let answer = places.answer.lock().unwrap().take();
    #[cfg(not(debug_assertions))]
    let answer = None;
    #[cfg(not(debug_assertions))]
    let _ = places;
    match answer {
        Some(path) => Ok(Some(path)),
        None => {
            let owner = window
                .hwnd()
                .map_err(|error| Failure::new("io", error.to_string()))?;
            dialog::show(owner, ask)
        }
    }
}

/// Asks a person for a file, which the page may then use.
fn choose(window: &WebviewWindow, places: &Places, what: Ask) -> Outcome<Option<String>> {
    Ok(ask(window, places, what)?.map(|path| {
        places.choose(path.clone());
        path.to_string_lossy().into_owned()
    }))
}

#[tauri::command(async)]
fn choose_save(
    window: WebviewWindow,
    places: State<Places>,
    name: String,
    library: bool,
) -> Outcome<Option<String>> {
    choose(&window, &places, Ask::Save { name, library })
}

#[tauri::command(async)]
fn choose_library(window: WebviewWindow, places: State<Places>) -> Outcome<Option<String>> {
    choose(&window, &places, Ask::OpenLibrary)
}

/// The folder stays chosen, also when the app is started again.
#[tauri::command(async)]
fn choose_folder(window: WebviewWindow, places: State<Places>) -> Outcome<Option<String>> {
    let Some(path) = ask(&window, &places, Ask::Folder)? else {
        return Ok(None);
    };
    places.choose_folder(path.clone())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command(async)]
fn library_export(
    places: State<Places>,
    database: String,
    files: String,
    library: Json,
    target: String,
) -> Outcome<Vec<String>> {
    archive::write(
        &places.inside(&database)?,
        &places.inside(&files)?,
        library,
        &places.chosen(&target)?,
    )
}

#[tauri::command(async)]
fn library_copy(
    places: State<Places>,
    database: String,
    files: String,
    library: Json,
    folder: String,
    name: String,
) -> Outcome<()> {
    archive::write_copy(
        &places.inside(&database)?,
        &places.inside(&files)?,
        library,
        &places.folder(&folder)?,
        &name,
    )
}

#[tauri::command(async)]
fn library_copy_delete(
    places: State<Places>,
    folder: String,
    name: String,
    id: String,
) -> Outcome<()> {
    archive::delete_copy(&places.folder(&folder)?, &name, &id)
}

#[tauri::command(async)]
fn library_restore(places: State<Places>, source: String, replace: bool) -> Outcome<Json> {
    archive::restore(&places.chosen(&source)?, &places.libraries(), replace)
}

/// Hands an address to the browser of the person.
#[tauri::command]
fn open_url(url: Url) -> Outcome<()> {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return Err(Failure::new("refused", "This address is not opened."));
    }
    shell::open(url.as_str())
}

/// Lets a test choose files without a dialog. A release build has no such way.
#[cfg(debug_assertions)]
#[tauri::command]
fn test_choose(places: State<Places>, path: String) {
    places.choose(path.clone().into());
    *places.answer.lock().unwrap() = Some(path.into());
}

#[cfg(debug_assertions)]
#[tauri::command]
fn test_done(report: String) {
    println!("{report}");
    std::process::exit(0);
}

/// Not in the folder Windows removes together with the app: the libraries in
/// it are the only copy.
fn find_data_folder(app: &tauri::App) -> tauri::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        return Ok(folder.into());
    }
    Ok(app.path().config_dir()?.join("Tsuzunowa"))
}

/// Where the app that opens a server keeps its list.
fn find_servers_folder(app: &tauri::AppHandle) -> tauri::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        return Ok(PathBuf::from(folder).with_file_name("servers"));
    }
    Ok(app.path().config_dir()?.join("Tsuzunowa Servers"))
}

/// Out of reach of the page. What is lost with it can be chosen again.
fn find_settings_folder(app: &tauri::App) -> tauri::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        return Ok(PathBuf::from(folder).with_file_name("settings"));
    }
    app.path().app_local_data_dir()
}

/// Keeps the page in its window, and other pages out of it.
fn open_window(app: &tauri::App) -> tauri::Result<()> {
    let config = &app.config().app.windows[0];
    let mut window = WebviewWindowBuilder::from_config(app, config)?
        .additional_browser_args(&browser_args())
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .on_navigation(|url| url.host_str() == Some("tauri.localhost"))
        .on_new_window(|url, _| {
            // A link in a page. Its address may be anything.
            let _ = open_url(url);
            NewWindowResponse::Deny
        });
    // A test that somebody works next to must neither take the keyboard from
    // them nor get their clicks.
    let is_aside = cfg!(debug_assertions) && std::env::var_os("TSUZUNOWA_TEST_DATA").is_some();
    if is_aside {
        window = window
            .position(-9000.0, 0.0)
            .focused(false)
            .focusable(false);
    }
    let window = window.build()?;
    if is_aside {
        // The web view takes the keyboard when a test clicks in it, but Windows
        // gives it to nothing inside a disabled window. A test does not need it.
        window.set_enabled(false)?;
    }
    Ok(())
}

/// WebView2 asks Microsoft for settings and updates of its own accord. An app
/// that keeps everything on this device has no use for that, so it is told not
/// to, and no name outside the app can be looked up either.
/// These are not settings Microsoft promises to keep. `test/network.mjs` shows
/// whether they still work.
const BROWSER_ARGS: &str = concat!(
    // What Tauri passes when nothing else is given.
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
    // On a PC with a work account it signs in to Microsoft, past the resolver
    // rules below. Either of the two is enough for that.
    ",msOneAuthWAM,msForceOneAuthWAM",
    " --disable-background-networking",
    " --disable-component-update",
    " --disable-domain-reliability",
    " --no-proxy-server",
    " --host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE *.localhost\"",
);

fn browser_args() -> String {
    #[cfg(debug_assertions)]
    if let Ok(more) = std::env::var("TSUZUNOWA_TEST_ARGS") {
        return format!("{BROWSER_ARGS} {more}");
    }
    BROWSER_ARGS.to_string()
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let places = Places::new(find_data_folder(app)?, &find_settings_folder(app)?);
            // Attachments are shown straight from the disk.
            app.asset_protocol_scope()
                .allow_directory(places.root(), true)?;
            app.manage(places);
            open_window(app)?;
            Ok(())
        })
        .manage(Databases::default())
        .manage(AtStart(AtomicBool::new(
            std::env::args().skip(1).any(|arg| arg == START),
        )))
        .on_page_load(|webview, load| {
            if load.event() == PageLoadEvent::Started {
                webview.state::<Databases>().close_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            data_folder,
            shows_start,
            mark_window,
            database_open,
            database_query,
            database_close,
            file_exists,
            file_size,
            file_list,
            file_make_folder,
            file_delete,
            file_copy,
            file_rename,
            file_read,
            file_write,
            file_hash,
            server_app_exists,
            server_app_open,
            servers_list,
            server_open,
            choose_save,
            choose_library,
            choose_folder,
            library_export,
            library_copy,
            library_copy_delete,
            library_restore,
            open_url,
            #[cfg(debug_assertions)]
            test_choose,
            #[cfg(debug_assertions)]
            test_done,
        ])
        .run(tauri::generate_context!())
        .expect("the app could not start");
}
