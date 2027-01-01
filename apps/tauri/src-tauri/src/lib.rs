mod archive;
mod database;
mod dialog;
mod failure;
mod files;
mod handoff;
mod label;
mod list;
mod mark;
mod onenote;
mod place;
mod places;
mod server;
mod settings;
mod shell;
mod single;

use std::path::PathBuf;

use serde_json::Value as Json;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, State, Url, WebviewWindow};

use database::{Answer, Databases, Param};
use dialog::Ask;
use failure::{Failure, Outcome};
use place::{Go, Place};
use places::Places;
use settings::Settings;

/// The window that is always there. Others are for one server each.
pub const MAIN: &str = "main";

/// What the installer writes into the link. The address itself is not passed
/// on, and nothing but this is looked at.
const START: &str = "--start";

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
fn find_data_folder(app: &AppHandle) -> tauri::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        return Ok(folder.into());
    }
    Ok(app.path().config_dir()?.join("Tsuzunowa"))
}

/// Out of reach of the page. What is lost with it can be chosen again.
fn find_settings_folder(app: &AppHandle) -> tauri::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        return Ok(PathBuf::from(folder).with_file_name("settings"));
    }
    app.path().app_local_data_dir()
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
    // It goes on with a move while a server is seen in its place.
    ",IntensiveWakeUpThrottling",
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

/// The list of servers, and what their pages keep. The second is large, and of
/// no use on another device.
fn find_server_folders(app: &AppHandle) -> tauri::Result<(PathBuf, PathBuf)> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        let own = PathBuf::from(folder).with_file_name("servers");
        return Ok((own.clone(), own.join("data")));
    }
    const NAME: &str = "Tsuzunowa Servers";
    let path = app.path();
    Ok((
        path.config_dir()?.join(NAME),
        path.local_data_dir()?.join(NAME),
    ))
}

/// What a page of this app may ask for. The list and the dialog show text that
/// servers wrote, and have no use for the files of a person.
fn may(window: &str, command: &str) -> bool {
    let in_list = matches!(
        command,
        "list_state" | "list_fit" | "list_go" | "list_close"
    );
    let in_dialog = matches!(
        command,
        "servers_state"
            | "server_add"
            | "server_remove"
            | "server_show"
            | "move_send"
            | "move_cancel"
    );
    if window.starts_with(list::PREFIX) {
        in_list
    } else if window == server::LIST {
        in_dialog
    } else {
        window == MAIN && !in_list && !in_dialog
    }
}

/// Another start of the app, which hands over what it was started for.
fn hear(app: &AppHandle, request: &str) {
    if request == START {
        return place::first(app);
    }
    // It was closed while another window stayed.
    if app.get_webview_window(MAIN).is_none() {
        if let Err(error) = place::open_main(app) {
            eprintln!("The window could not be opened: {error}");
        }
        let id = app.state::<Settings>().server();
        let state = app.state::<server::State>();
        if let Some(server) = id.and_then(|id| state.servers.find(&id).ok()) {
            return place::show_server(app, MAIN, &server, None);
        }
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = server::view::to_front(&window);
    }
}

pub fn run() {
    // A test names one folder for all web views. It would win over the ones of
    // the servers. No other thread is there yet.
    if let Some(folder) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
        unsafe { std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER") };
        place::keep_web_data(folder.into());
    }
    let is_asked = std::env::args().skip(1).any(|arg| arg == START);
    let handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            onenote::onenote,
            data_folder,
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
            choose_save,
            choose_library,
            choose_folder,
            library_export,
            library_copy,
            library_copy_delete,
            library_restore,
            open_url,
            place::place_next,
            place::place_ready,
            place::colors,
            place::colors_choose,
            place::list_open,
            list::list_state,
            list::list_fit,
            list::list_go,
            list::list_close,
            server::move_open,
            server::server_open,
            server::servers_list,
            server::servers_state,
            server::server_add,
            server::server_remove,
            server::server_show,
            server::move_send,
            server::move_cancel,
            #[cfg(debug_assertions)]
            test_choose,
            #[cfg(debug_assertions)]
            test_done,
            #[cfg(debug_assertions)]
            server::test_close_server,
        ]);
    tauri::Builder::default()
        .setup(move |app| {
            let app = app.handle();
            let places = Places::new(find_data_folder(app)?, &find_settings_folder(app)?);
            // Attachments are shown straight from the disk.
            app.asset_protocol_scope()
                .allow_directory(places.root(), true)?;
            let (folder, data) = find_server_folders(app)?;
            let request = if is_asked { START } else { "" };
            let Some(single) = single::claim(places.root(), request)? else {
                // The one that is open does it.
                std::process::exit(0);
            };
            let state = server::State::new(places.root(), folder, data);
            let settings = Settings::new(&find_settings_folder(app)?);
            let last = settings.server().filter(|_| !is_asked);
            let last = last.and_then(|id| state.servers.find(&id).ok());
            if last.is_none() {
                settings.set_server(None);
            }
            app.manage(places);
            app.manage(settings);
            app.manage(state);
            place::open_main(app)?;
            if let Some(server) = last {
                place::show_server(app, MAIN, &server, None);
            }
            onenote::start(find_settings_folder(app)?.join("onenote"));
            let own = app.clone();
            single.listen(move |request| {
                // The next one is heard while this one is still being shown.
                let app = own.clone();
                std::thread::spawn(move || hear(&app, &request));
            });
            Ok(())
        })
        .manage(Databases::default())
        .manage(onenote::Session::default())
        .manage(Place::starting(is_asked.then_some(Go::Create)))
        .manage(list::Lists::default())
        .on_page_load(|webview, load| {
            if webview.label() == MAIN && load.event() == PageLoadEvent::Started {
                webview.state::<Databases>().close_all();
            }
        })
        .invoke_handler(move |invoke| {
            let window = invoke.message.webview_ref().label();
            if !may(window, invoke.message.command()) {
                invoke.resolver.reject("Not from this window.");
                return true;
            }
            handler(invoke)
        })
        .run(tauri::generate_context!())
        .expect("the app could not start");
}
