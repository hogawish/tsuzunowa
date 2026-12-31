//! What the window shows: the page of this device, or a server. There is one
//! window, and others only when a person asks for them.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::webview::{NewWindowResponse, WebviewWindowBuilder};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WindowEvent, Wry};

use crate::failure::{Failure, Outcome};
use crate::server::servers::Server;
use crate::server::view;
use crate::settings::Settings;
use crate::{MAIN, browser_args, mark, open_url};

/// Where the page of this device is to go. It closes what is open itself, and
/// takes this when it comes up again.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "id")]
pub enum Go {
    /// The first screen, to create a workspace.
    Create,
    /// The first screen.
    Manage,
    Library(String),
}

#[derive(Default)]
pub struct Place {
    next: Mutex<Option<Go>>,
    /// The workspace on this device that is open.
    library: Mutex<Option<String>>,
    title: Mutex<Option<String>>,
    /// Whether the page is to be seen as soon as it is where it should be.
    is_awaited: AtomicBool,
}

impl Place {
    pub fn starting(next: Option<Go>) -> Self {
        Self {
            next: Mutex::new(next),
            ..Default::default()
        }
    }

    pub fn library(&self) -> Option<String> {
        self.library.lock().unwrap().clone()
    }

    pub fn set_title(&self, title: String) {
        *self.title.lock().unwrap() = Some(title);
    }
}

/// How long the page may take before it is shown as it is.
const PATIENCE: Duration = Duration::from_secs(5);

/// Taken by the page when it comes up. Before, it only looks.
#[tauri::command]
pub fn place_next(place: State<Place>, take: bool) -> Option<Go> {
    let mut next = place.next.lock().unwrap();
    if take { next.take() } else { next.clone() }
}

/// The page is where it should be, with this workspace or with none.
#[tauri::command]
pub fn place_ready(
    window: WebviewWindow,
    app: AppHandle,
    place: State<Place>,
    library: Option<String>,
) -> Outcome<()> {
    let is_open = library.is_some();
    *place.library.lock().unwrap() = library;
    if place.is_awaited.swap(false, Ordering::Relaxed) {
        show_device(&app);
    } else if app.state::<Settings>().server().is_none() {
        mark::set(&window, is_open)?;
    }
    Ok(())
}

/// Shows the page of this device as it is.
pub fn show_device(app: &AppHandle) {
    app.state::<Settings>().set_server(None);
    view::hide(app, MAIN);
    let place = app.state::<Place>();
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = mark::set(&window, place.library().is_some());
        let title = place.title.lock().unwrap().clone();
        let _ = window.set_title(title.as_deref().unwrap_or("Tsuzunowa"));
        let _ = view::to_front(&window);
    }
}

/// Shows the page of this device at another place. Not for the main thread.
pub fn go(app: &AppHandle, next: Go) {
    let place = app.state::<Place>();
    *place.next.lock().unwrap() = Some(next);
    place.is_awaited.store(true, Ordering::Relaxed);
    match app.get_webview_window(MAIN) {
        Some(window) => {
            let _ = window.eval("window.dispatchEvent(new Event('tsuzunowa:go'))");
        }
        None => {
            if let Err(error) = open_main(app) {
                eprintln!("The window could not be opened: {error}");
            }
        }
    }
    let own = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PATIENCE);
        let is_late = &own.state::<Place>().is_awaited;
        if is_late.swap(false, Ordering::Relaxed) {
            show_device(&own);
        }
    });
}

/// The first screen, for a link that asks for it.
pub fn first(app: &AppHandle) {
    go(app, Go::Create);
}

/// Shows a server in a window, and remembers it for the next start.
pub fn show_server(app: &AppHandle, window: &str, server: &Server, to: Option<String>) {
    if window == MAIN {
        app.state::<Place>()
            .is_awaited
            .store(false, Ordering::Relaxed);
        app.state::<Settings>().set_server(Some(&server.id));
        if app.get_webview_window(MAIN).is_none()
            && let Err(error) = open_main(app)
        {
            eprintln!("The window could not be opened: {error}");
            return;
        }
    }
    view::show(app, window, server, to);
    if let Some(window) = app.get_webview_window(window) {
        let _ = view::to_front(&window);
    }
}

/// A window of its own, which only somebody who asks for it gets.
pub fn open_window(app: &AppHandle, server: &Server, to: String) {
    static COUNT: AtomicU32 = AtomicU32::new(1);
    let (app, server) = (app.clone(), server.clone());
    // One cannot be made on the main thread, where the events arrive.
    std::thread::spawn(move || {
        let label = format!("extra-{}", COUNT.fetch_add(1, Ordering::Relaxed));
        // What Tauri has in it is empty and never seen.
        let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("blank.html".into()))
            .title("Tsuzunowa")
            .inner_size(1200.0, 800.0)
            .on_navigation(|url| url.host_str() == Some("tauri.localhost"));
        match build(window) {
            Ok(window) => {
                follow(&window);
                view::show(&app, &label, &server, Some(to));
            }
            Err(error) => eprintln!("The window could not be opened: {error}"),
        }
    });
}

/// Where the web view of this app keeps its things, in a test.
static WEB_DATA: OnceLock<PathBuf> = OnceLock::new();

pub fn keep_web_data(folder: PathBuf) {
    let _ = WEB_DATA.set(folder);
}

/// All pages of this app share one web view process.
pub fn build<'a, M: Manager<Wry>>(
    window: WebviewWindowBuilder<'a, Wry, M>,
) -> tauri::Result<WebviewWindow> {
    let mut window = window.additional_browser_args(&browser_args());
    if let Some(folder) = WEB_DATA.get() {
        window = window.data_directory(folder.clone());
    }
    if !view::is_aside() {
        return window.build();
    }
    // A test that somebody works next to must neither take the keyboard from
    // them nor get their clicks.
    let window = window.position(-9000.0, 0.0);
    let window = window.focused(false).focusable(false).build()?;
    // The web view takes the keyboard when a test clicks in it, but Windows
    // gives it to nothing inside a disabled window. A test does not need it.
    window.set_enabled(false)?;
    Ok(window)
}

/// What a server in the window needs to know about it.
fn follow(window: &WebviewWindow) {
    let (app, name) = (window.app_handle().clone(), window.label().to_string());
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_)
        | WindowEvent::ScaleFactorChanged { .. }
        | WindowEvent::ThemeChanged(_) => view::refit(&app, &name),
        WindowEvent::Moved(_) => view::moved(&name),
        WindowEvent::Focused(true) => view::focused(&app, &name),
        WindowEvent::Destroyed => {
            view::forget(&name);
            crate::list::forget(&app, &name);
        }
        _ => {}
    });
}

/// Keeps the page in its window, and other pages out of it.
pub fn open_main(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let config = &app.config().app.windows[0];
    let window = WebviewWindowBuilder::from_config(app, config)?
        .on_document_title_changed(|window, title| {
            let app = window.app_handle();
            app.state::<Place>().set_title(title.clone());
            if app.state::<Settings>().server().is_none() {
                let _ = window.set_title(&title);
            }
        })
        .on_navigation(|url| url.host_str() == Some("tauri.localhost"))
        .on_new_window(|url, _| {
            // A link in a page. Its address may be anything.
            let _ = open_url(url);
            NewWindowResponse::Deny
        });
    let window = build(window)?;
    follow(&window);
    Ok(window)
}

/// The colors of the two kinds of workspaces, and which are chosen.
#[tauri::command]
pub fn colors(settings: State<Settings>) -> serde_json::Value {
    settings.colors()
}

#[tauri::command(async)]
pub fn colors_choose(app: AppHandle, settings: State<Settings>, id: String) -> Outcome<()> {
    settings.set_colors(&id)?;
    view::repaint(&app);
    Ok(())
}

/// Opens the list of all workspaces, at a place of the page.
#[tauri::command]
pub fn list_open(window: WebviewWindow, app: AppHandle, x: f64, y: f64) -> Outcome<()> {
    if !(x.is_finite() && y.is_finite()) {
        return Err(Failure::new("refused", "This is not a place."));
    }
    crate::list::open(&app, window.label(), x, y);
    Ok(())
}
