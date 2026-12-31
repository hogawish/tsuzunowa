//! The list of all workspaces: a small window of this app over the one it
//! belongs to. It is the same whether a server or this device is shown, and no
//! page of a server can read it or click in it.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value as Json, json};
use tauri::webview::WebviewWindowBuilder;
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindow, WindowEvent,
};

use crate::failure::{Failure, Outcome};
use crate::place::{self, Go, Place};
use crate::places::Places;
use crate::server::{self, view};
use crate::settings::Settings;

/// Before the label of the window that it belongs to.
pub const PREFIX: &str = "list-";
const WIDTH: f64 = 372.0;
/// A click on the button that opened it closes it first, as every click beside
/// it does, and is not to open it again.
const SAME_CLICK: Duration = Duration::from_millis(250);

#[derive(Default)]
struct Opened {
    /// In pixels of the screen, where it was asked for.
    at: PhysicalPosition<i32>,
    is_wanted: bool,
    closed: Option<Instant>,
}

#[derive(Default)]
pub struct Lists(Mutex<HashMap<String, Opened>>);

pub fn open(app: &AppHandle, window: &str, x: f64, y: f64) {
    let (app, window) = (app.clone(), window.to_string());
    // A window cannot be made on the main thread, where a server asks for it.
    std::thread::spawn(move || {
        if let Err(error) = try_open(&app, &window, x, y) {
            eprintln!("The list could not be opened: {error}");
        }
    });
}

fn try_open(app: &AppHandle, window: &str, x: f64, y: f64) -> tauri::Result<()> {
    let Some(owner) = app.get_webview_window(window) else {
        return Ok(());
    };
    let (corner, size) = (owner.inner_position()?, owner.inner_size()?);
    let scale = owner.scale_factor()?;
    // Inside the window, whatever a page asks for.
    let inside = |at: f64, most: u32| (at * scale).clamp(0.0, f64::from(most)) as i32;
    let at = PhysicalPosition::new(
        corner.x + inside(x, size.width),
        corner.y + inside(y, size.height),
    );
    let label = format!("{PREFIX}{window}");
    {
        let lists = app.state::<Lists>();
        let mut lists = lists.0.lock().unwrap();
        let list = lists.entry(label.clone()).or_default();
        if list
            .closed
            .is_some_and(|closed| closed.elapsed() < SAME_CLICK)
        {
            list.closed = None;
            return Ok(());
        }
        list.at = at;
        list.is_wanted = true;
    }
    if let Some(list) = app.get_webview_window(&label) {
        return list.eval("window.refresh?.()");
    }
    let list = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("list.html".into()))
        .owner(&owner)?
        .title("Workspaces")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .visible(false)
        .inner_size(WIDTH, 200.0)
        .on_navigation(|url| url.host_str() == Some("tauri.localhost"));
    let list = place::build(list)?;
    let own = list.clone();
    list.on_window_event(move |event| {
        if matches!(event, WindowEvent::Focused(false)) {
            hide(&own);
        }
    });
    Ok(())
}

fn hide(list: &WebviewWindow) {
    let app = list.app_handle();
    if let Some(opened) = app
        .state::<Lists>()
        .0
        .lock()
        .unwrap()
        .get_mut(list.label())
        .filter(|opened| opened.is_wanted)
    {
        opened.is_wanted = false;
        opened.closed = Some(Instant::now());
    }
    let _ = list.hide();
}

/// The window it belonged to is gone.
pub fn forget(app: &AppHandle, window: &str) {
    let label = format!("{PREFIX}{window}");
    app.state::<Lists>().0.lock().unwrap().remove(&label);
}

/// Something in it changed while it may be seen.
pub fn refresh(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        let lists = app.state::<Lists>();
        let is_open = |label| {
            lists
                .0
                .lock()
                .unwrap()
                .get(label)
                .is_some_and(|l| l.is_wanted)
        };
        if label.starts_with(PREFIX) && is_open(&label) {
            let _ = window.eval("window.refresh?.()");
        }
    }
}

/// The page has something to show, and says how high that is.
#[tauri::command(async)]
pub fn list_fit(window: WebviewWindow, lists: State<Lists>, height: f64) -> Result<(), String> {
    let text = |error: tauri::Error| error.to_string();
    let at = {
        let lists = lists.0.lock().unwrap();
        match lists.get(window.label()) {
            Some(list) if list.is_wanted => list.at,
            _ => return Ok(()),
        }
    };
    let scale = window.scale_factor().map_err(text)?;
    let mut size: PhysicalSize<u32> =
        LogicalSize::new(WIDTH, height.clamp(40.0, 2000.0)).to_physical(scale);
    let mut place = at;
    let screens = window.available_monitors().map_err(text)?;
    let screen = screens.into_iter().find(|screen| {
        let area = screen.work_area();
        let (left, top) = (area.position.x, area.position.y);
        (left..left + area.size.width as i32).contains(&at.x)
            && (top..top + area.size.height as i32).contains(&at.y)
    });
    if let Some(screen) = screen {
        let area = screen.work_area();
        size.height = size.height.min(area.size.height);
        let right = area.position.x + area.size.width as i32 - size.width as i32;
        let bottom = area.position.y + area.size.height as i32 - size.height as i32;
        place.x = place.x.min(right);
        place.y = place.y.min(bottom);
    }
    window.set_size(size).map_err(text)?;
    window.set_position(place).map_err(text)?;
    window.show().map_err(text)?;
    if view::is_aside() {
        return Ok(());
    }
    window.set_focus().map_err(text)
}

#[tauri::command(async)]
pub fn list_close(window: WebviewWindow) {
    hide(&window);
}

/// The names of the workspaces on this device, without those that are in the
/// trash of the first screen.
fn libraries(places: &Places) -> Vec<Json> {
    let folders = std::fs::read_dir(places.libraries());
    let mut found: Vec<_> = folders
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let (folder, id) = (entry.path(), entry.file_name().into_string().ok()?);
            if folder.join("moved.json").exists() {
                return None;
            }
            let bytes = std::fs::read(folder.join("library.json")).ok()?;
            let facts: Json = serde_json::from_slice(&bytes).ok()?;
            // One that was set aside has another folder name than its own.
            if facts["id"] != id.as_str() {
                return None;
            }
            Some((facts["name"].as_str()?.to_string(), id))
        })
        .collect();
    found.sort_by_cached_key(|(name, id)| (name.to_lowercase(), id.clone()));
    found
        .into_iter()
        .map(|(name, id)| json!({ "id": id, "name": name }))
        .collect()
}

fn owner(list: &WebviewWindow) -> String {
    list.label().trim_start_matches(PREFIX).to_string()
}

#[tauri::command(async)]
pub fn list_state(
    window: WebviewWindow,
    places: State<Places>,
    place: State<Place>,
    settings: State<Settings>,
    state: State<server::State>,
) -> Result<Json, String> {
    let owner = owner(&window);
    // Asked for, and not where the windows are, which only one thread knows.
    let server = if owner == crate::MAIN {
        settings.server()
    } else {
        None
    };
    let library = if owner == crate::MAIN && server.is_none() {
        place.library()
    } else {
        None
    };
    // A list that cannot be read is no reason to hide the rest.
    let servers = state.servers.all().unwrap_or_default().into_iter();
    let servers = servers.map(|server| {
        let said = state.known.of(&server.id);
        json!({ "id": server.id, "origin": server.origin, "said": said })
    });
    Ok(json!({
        "libraries": libraries(&places),
        "servers": servers.collect::<Vec<_>>(),
        "library": library,
        "server": server,
        "colors": settings.colors(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum To {
    /// Where one is created on this device.
    Create,
    /// All that can be done with them: the first screen.
    Manage,
    Library {
        id: String,
    },
    #[serde(rename_all = "camelCase")]
    Server {
        id: String,
        user_id: Option<String>,
        #[serde(default)]
        creates: bool,
        #[serde(default)]
        in_new_window: bool,
    },
}

#[tauri::command(async)]
pub fn list_go(window: WebviewWindow, app: AppHandle, to: To) -> Outcome<()> {
    hide(&window);
    let refuse = |error: String| Failure::new("refused", error);
    let next = match to {
        To::Create => Go::Create,
        To::Manage => Go::Manage,
        To::Library { id } => Go::Library(id),
        To::Server {
            id,
            user_id,
            creates,
            in_new_window,
        } => {
            let state = app.state::<server::State>();
            let server = state.servers.find(&id).map_err(refuse)?;
            let said = state.known.of(&id).unwrap_or_default();
            // Only what that server said of itself becomes an address of it.
            let user = user_id.filter(|id| said.workspaces.iter().any(|w| w.user_id == *id));
            let path = match (user, creates) {
                (Some(user), _) => Some(format!("/workspace/{user}")),
                (None, true) => Some("/create".to_string()),
                (None, false) => None,
            };
            if in_new_window {
                place::open_window(&app, &server, path.unwrap_or_else(|| "/".into()));
            } else {
                place::show_server(&app, &owner(&window), &server, path);
            }
            return Ok(());
        }
    };
    place::go(&app, next);
    Ok(())
}
