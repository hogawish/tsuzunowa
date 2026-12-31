//! Servers, and what moves to them. Their pages are in web views of their own;
//! see `view.rs`.
pub mod files;
pub mod known;
pub mod moves;
pub mod servers;
pub mod view;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};
use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow};

use files::text;
use known::{Known, Said};
use moves::Moves;
use servers::{Receives, Server, Servers};

use crate::{MAIN, place};

/// The dialog in which servers are added and removed.
pub const LIST: &str = "servers";

pub struct State {
    pub servers: Servers,
    pub known: Known,
    pub moves: Moves,
    /// What the list has to say the next time it is shown.
    problem: Mutex<Option<String>>,
    /// The workspace that a person is picking a server for in the list.
    picking: Mutex<Option<String>>,
}

impl State {
    /// The folder of the libraries, the one with the list of servers, and the
    /// one for what their pages keep. None is made before it is needed.
    pub fn new(libraries: &Path, folder: PathBuf, data: PathBuf) -> Self {
        let servers = Servers { folder, data };
        let _ = servers.delete_removed();
        Self {
            known: Known::new(servers.folder.join("workspaces.json")),
            servers,
            moves: Moves {
                folder: libraries.join("moves"),
            },
            problem: Mutex::new(None),
            picking: Mutex::new(None),
        }
    }
}

/// Gives back what a server cannot take, and says why.
fn refuse(app: &AppHandle, ids: &[String], origin: &str, reason: Receives) {
    let state = app.state::<State>();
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
    let state = app.state::<State>();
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

/// A server said which workspaces a person has there.
fn said(app: &AppHandle, server: &str, said: Said) {
    if let Err(error) = app.state::<State>().known.set(server, Some(said)) {
        eprintln!("The names could not be kept: {error}");
    }
    crate::list::refresh(app);
}

/// Not for the main thread: a window cannot be made while it waits.
fn show_list(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LIST) {
        window.eval("show()").map_err(text)?;
        return view::to_front(&window).map_err(text);
    }
    let mut window =
        WebviewWindowBuilder::new(app, LIST, WebviewUrl::App("servers/index.html".into()))
            .title("Servers")
            .inner_size(560.0, 520.0)
            .minimizable(false)
            .maximizable(false)
            .skip_taskbar(true)
            .center()
            .on_navigation(|url| url.host_str() == Some("tauri.localhost"));
    // It stays in front of the window it belongs to.
    if let Some(main) = app.get_webview_window(MAIN) {
        window = window.owner(&main).map_err(text)?;
    }
    place::build(window).map(|_| ()).map_err(text)
}

fn send(app: &AppHandle, id: &str, server: &Server) -> Result<(), String> {
    app.state::<State>().moves.choose(id, &server.origin)?;
    show(app, server);
    Ok(())
}

/// Shows a server for which something waits.
pub fn show(app: &AppHandle, server: &Server) {
    place::show_server(app, MAIN, server, None);
    view::announce(app, &server.id);
}

/// Goes on with something that a library hands over.
fn go_on(app: &AppHandle, id: &str) -> Result<(), String> {
    let state = app.state::<State>();
    let Ok(found) = state.moves.read(id) else {
        return show_list(app);
    };
    if state.moves.end(id)?.is_some() {
        // The page of the server takes back what it wrote, or opens it.
        return match state.moves.left_at(id)? {
            Some(origin) => {
                view::tell(app, &state.servers.add(&origin)?);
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
        // It was begun there, and nobody has to do anything for the rest.
        (Some(origin), _) => {
            view::tell(app, &state.servers.add(&origin)?);
            Ok(())
        }
        (None, [only]) => send(app, id, only),
        _ => {
            if found.is_workspace() {
                *state.picking.lock().map_err(text)? = Some(found.id);
            }
            show_list(app)
        }
    }
}

/// Takes up a move that the page of this device has put in its folder.
#[tauri::command(async)]
pub fn move_open(app: AppHandle, id: String) -> Result<(), String> {
    #[cfg(debug_assertions)]
    if std::env::var_os("TSUZUNOWA_TEST_HANDS_OFF").is_some() {
        // The test plays the part of the server itself.
        return Ok(());
    }
    if !servers::is_id(&id) {
        return Err("This is not an id.".into());
    }
    go_on(&app, &id).or_else(|_| show_list(&app))
}

/// Shows a server in place of this device, or the dialog with all of them.
#[tauri::command(async)]
pub fn server_open(app: AppHandle, id: Option<String>) -> Result<(), String> {
    let state = app.state::<State>();
    let Some(id) = id else {
        // A person came for something else.
        state.picking.lock().map_err(text)?.take();
        return show_list(&app);
    };
    place::show_server(&app, MAIN, &state.servers.find(&id)?, None);
    Ok(())
}

/// The servers, for the first screen of the libraries.
#[tauri::command(async)]
pub fn servers_list(app: tauri::State<State>) -> Result<Value, String> {
    let servers = app.servers.all()?.into_iter();
    let servers = servers.map(|server| {
        json!({
            "id": server.id,
            "origin": server.origin,
            "receives": server.receives,
            "workspaces": server.workspaces,
        })
    });
    Ok(servers.collect())
}

#[tauri::command]
pub fn servers_state(app: tauri::State<State>) -> Result<Value, String> {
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
pub fn server_add(app: tauri::State<State>, address: String) -> Result<Server, String> {
    app.servers.add(&address)
}

/// From the dialog, which has nothing more to say then.
#[tauri::command(async)]
pub fn server_show(window: WebviewWindow, app: AppHandle, id: String) -> Result<(), String> {
    let server = app.state::<State>().servers.find(&id)?;
    window.close().map_err(text)?;
    place::show_server(&app, MAIN, &server, None);
    Ok(())
}

#[tauri::command(async)]
pub fn server_remove(app: AppHandle, id: String) -> Result<(), String> {
    let state = app.state::<State>();
    let server = state.servers.find(&id)?;
    let waiting = state.moves.for_server(&server.origin);
    if waiting
        .iter()
        .any(|found| !state.moves.is_open_to_all(found))
    {
        return Err("Something is still being moved to this server.".into());
    }
    state.servers.remove(&id)?;
    let _ = state.known.set(&id, None);
    view::close(&app, &id);
    Ok(())
}

#[tauri::command(async)]
pub fn move_send(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
    server: String,
) -> Result<(), String> {
    let state = app.state::<State>();
    send(&app, &id, &state.servers.find(&server)?)?;
    state.picking.lock().map_err(text)?.take();
    window.close().map_err(text)
}

#[tauri::command(async)]
pub fn move_cancel(app: tauri::State<State>, id: String) -> Result<(), String> {
    app.moves.cancel(&id).map(|_| ())
}

/// Closes the web views of a server, as if the app had been started anew.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn test_close_server(app: AppHandle, id: String) {
    view::close(&app, &id);
}
