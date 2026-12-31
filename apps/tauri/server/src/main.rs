#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Opens servers in windows of their own. The app for libraries starts it, and
//! stays an app that reaches nothing outside the device.
mod files;
mod moves;
mod servers;
mod single;
mod window;

use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::{Value, json};
use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow};
use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
use windows::core::w;

use files::text;
use moves::Moves;
use servers::{Receives, Server, Servers};

/// The window with the list of servers.
const LIST: &str = "servers";

pub struct App {
    pub servers: Servers,
    pub moves: Moves,
    /// What the list has to say the next time it is shown.
    problem: Mutex<Option<String>>,
    /// The workspace that a person is picking a server for in the list.
    picking: Mutex<Option<String>>,
}

/// Gives back what a server cannot take, and says why.
fn refuse(app: &AppHandle, ids: &[String], origin: &str, reason: Receives) {
    let state = app.state::<App>();
    let (workspaces, pages): (Vec<_>, Vec<_>) = ids
        .iter()
        .filter(|id| state.moves.refuse(id, reason).unwrap_or(false))
        .filter_map(|id| state.moves.read(id).ok())
        .partition(|found| found.is_workspace());
    let refused = [
        (workspaces, "Nothing was changed"),
        (pages, "The page can be changed there again"),
    ]
    .into_iter()
    .filter(|(moves, _)| !moves.is_empty())
    .collect::<Vec<_>>();
    if refused.is_empty() {
        return;
    }
    let why = match reason {
        Receives::OnDemand => "it shows pages without keeping them on this device",
        _ => "it has to be updated first",
    };
    let host = origin.trim_start_matches("https://");
    let problem = refused
        .into_iter()
        .map(|(moves, rest)| {
            let what = if moves[0].is_workspace() {
                "a whole device workspace"
            } else {
                "pages from a device workspace"
            };
            let names: Vec<_> = moves.iter().map(|m| format!("“{}”", m.name)).collect();
            format!(
                "{} was not moved. {host} cannot take {what} yet: {why}. {rest}.",
                names.join(", ")
            )
        })
        .collect::<Vec<_>>()
        .join(" ");
    if let Ok(mut place) = state.problem.lock() {
        *place = Some(problem);
    }
    let _ = show_list(app);
}

/// Keeps what was seen of a server. Not for the main thread, like `show_list`.
pub fn note(app: &AppHandle, server: &Server, receives: Option<Receives>, workspaces: bool) {
    let state = app.state::<App>();
    let noted = state.servers.set_receives(&server.id, receives, workspaces);
    if let Err(error) = noted {
        eprintln!("The list of servers could not be written: {error}");
    }
    let server = Server {
        receives,
        workspaces,
        ..server.clone()
    };
    for (is_workspace, reason) in [
        (false, server.refuses()),
        (true, server.refuses_workspace()),
    ] {
        let Some(reason) = reason else { continue };
        let waiting = state.moves.for_server(&server.origin).into_iter();
        let waiting = waiting.filter(|found| found.is_workspace() == is_workspace);
        let ids: Vec<String> = waiting.map(|found| found.id).collect();
        refuse(app, &ids, &server.origin, reason);
    }
}

fn show_list(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LIST) {
        window.eval("show()").map_err(text)?;
        return window::to_front(&window).map_err(text);
    }
    let data = app.state::<App>().servers.data.join("list");
    let window = WebviewWindowBuilder::new(app, LIST, WebviewUrl::default())
        .title("Tsuzunowa")
        .inner_size(560.0, 520.0)
        .data_directory(data)
        .additional_browser_args(&window::browser_args(None))
        .on_navigation(|url| url.host_str() == Some("tauri.localhost"));
    let window = if window::is_aside() {
        window::build_aside(window)
    } else {
        window.build()
    };
    window.map(|_| ()).map_err(text)
}

fn send(app: &AppHandle, id: &str, server: &Server) -> Result<(), String> {
    app.state::<App>().moves.choose(id, &server.origin)?;
    window::show(app, server)?;
    window::announce(app, server);
    Ok(())
}

/// What the app was started for: `--move <id>`, `--server <id>`, or the list.
fn act(app: &AppHandle, request: &str) -> Result<(), String> {
    let state = app.state::<App>();
    match request.split_once(' ') {
        Some(("--server", id)) => window::show(app, &state.servers.find(id)?),
        Some(("--move", id)) => {
            let Ok(found) = state.moves.read(id) else {
                return show_list(app);
            };
            if state.moves.end(id)?.is_some() {
                // The page of the server takes back what it wrote, or opens it.
                return match state.moves.left_at(id)? {
                    Some(origin) => {
                        let server = state.servers.add(&origin)?;
                        window::show(app, &server)?;
                        window::announce(app, &server);
                        Ok(())
                    }
                    None => show_list(app),
                };
            }
            let mut servers = state.servers.all()?;
            let refuses = |server: &Server| {
                if found.is_workspace() {
                    server.refuses_workspace()
                } else {
                    server.refuses()
                }
            };
            // As long as nothing was begun, a person picks the server anew.
            let target = if state.moves.is_open_to_all(&found) {
                None
            } else {
                state.moves.target(id)?
            };
            if target.is_none()
                && let Some((first, reason)) = servers
                    .first()
                    .and_then(|first| Some((first.origin.clone(), refuses(first)?)))
                && servers.iter().all(|server| refuses(server).is_some())
            {
                refuse(app, &[id.to_string()], &first, reason);
                return Ok(());
            }
            servers.retain(|server| refuses(server).is_none());
            match (target, servers.as_slice()) {
                (Some(origin), _) => send(app, id, &state.servers.add(&origin)?),
                (None, [only]) => send(app, id, only),
                _ => {
                    if found.is_workspace() {
                        *state.picking.lock().map_err(text)? = Some(found.id);
                    }
                    show_list(app)
                }
            }
        }
        _ => {
            // A person came for something else.
            state.picking.lock().map_err(text)?.take();
            show_list(app)
        }
    }
}

fn act_or_list(app: &AppHandle, request: &str) {
    if act(app, request).is_err() {
        let _ = show_list(app);
    }
}

/// The page of the app is also shown in the window of a server, and there it
/// has no say in the list.
fn only_list(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == LIST {
        Ok(())
    } else {
        Err("Not from this window.".into())
    }
}

#[tauri::command]
fn state(window: WebviewWindow, app: State<App>) -> Result<Value, String> {
    only_list(&window)?;
    let picking = app.picking.lock().ok().and_then(|place| place.clone());
    let picking = picking.filter(|id| app.moves.end(id) == Ok(None));
    let picking = picking.and_then(|id| app.moves.read(&id).ok());
    let waiting = picking.into_iter().chain(app.moves.without_target());
    let waiting = waiting.map(
        |found| json!({ "id": found.id, "name": found.name, "isWorkspace": found.is_workspace() }),
    );
    let problem = app.problem.lock().ok().and_then(|mut place| place.take());
    Ok(json!({
        "problem": problem,
        "servers": app.servers.all()?,
        "waiting": waiting.collect::<Value>(),
    }))
}

#[tauri::command(async)]
fn server_add(window: WebviewWindow, app: State<App>, address: String) -> Result<Server, String> {
    only_list(&window)?;
    app.servers.add(&address)
}

#[tauri::command(async)]
fn server_open(window: WebviewWindow, app: AppHandle, id: String) -> Result<(), String> {
    only_list(&window)?;
    window::show(&app, &app.state::<App>().servers.find(&id)?)?;
    window.close().map_err(text)
}

#[tauri::command(async)]
fn server_remove(window: WebviewWindow, app: AppHandle, id: String) -> Result<(), String> {
    only_list(&window)?;
    let state = app.state::<App>();
    let server = state.servers.find(&id)?;
    let waiting = state.moves.for_server(&server.origin);
    if waiting
        .iter()
        .any(|found| !state.moves.is_open_to_all(found))
    {
        return Err("Something is still being moved to this server.".into());
    }
    state.servers.remove(&id)?;
    for window in window::all(&app, &server) {
        let _ = window.destroy();
    }
    Ok(())
}

#[tauri::command(async)]
fn move_send(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
    server: String,
) -> Result<(), String> {
    only_list(&window)?;
    let state = app.state::<App>();
    send(&app, &id, &state.servers.find(&server)?)?;
    state.picking.lock().map_err(text)?.take();
    window.close().map_err(text)
}

#[tauri::command(async)]
fn move_cancel(window: WebviewWindow, app: State<App>, id: String) -> Result<(), String> {
    only_list(&window)?;
    app.moves.cancel(&id).map(|_| ())
}

#[tauri::command(async)]
fn retry(window: WebviewWindow, app: State<App>) -> Result<(), String> {
    let id = window.label().split('-').nth(1).unwrap_or_default();
    window::retry(&window, &app.servers.find(id)?)
}

/// The folder of the library app, and the two of this one. None is made before
/// it is needed, and none goes away with the app.
fn folders() -> Result<(PathBuf, PathBuf, PathBuf), String> {
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("TSUZUNOWA_TEST_DATA") {
        let folder = PathBuf::from(folder);
        // The test of the other app sets it, and it would win over the folders
        // of the windows here. No other thread is there yet.
        unsafe { std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER") };
        let own = folder.with_file_name("servers");
        return Ok((folder, own.clone(), own.join("data")));
    }
    let known = |name| {
        let folder = std::env::var_os(name).map(PathBuf::from);
        folder.ok_or_else(|| format!("{name} is not set."))
    };
    let (roaming, local) = (known("APPDATA")?, known("LOCALAPPDATA")?);
    Ok((
        roaming.join("Tsuzunowa"),
        roaming.join("Tsuzunowa Servers"),
        local.join("Tsuzunowa Servers"),
    ))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let request = match args.as_slice() {
        [name, id] if servers::is_id(id) => format!("{name} {id}"),
        _ => String::new(),
    };
    let (library, folder, data) = folders().expect("a folder for the app");
    let Some(single) = single::claim(&folder, &request).expect("the app that is open") else {
        return;
    };
    // The same as the app for libraries, so that Windows shows them as one.
    let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(w!("io.github.hogawish.tsuzunowa")) };
    let servers = Servers { folder, data };
    let _ = servers.delete_removed();
    let moves = Moves {
        folder: library.join("moves"),
    };
    tauri::Builder::default()
        .manage(App {
            servers,
            moves,
            problem: Mutex::new(None),
            picking: Mutex::new(None),
        })
        .setup(move |app| {
            act_or_list(app.handle(), &request);
            let handle = app.handle().clone();
            single.listen(move |request| act_or_list(&handle, &request));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            state,
            server_add,
            server_open,
            server_remove,
            move_send,
            move_cancel,
            retry
        ])
        .run(tauri::generate_context!())
        .expect("the app could not start");
}
