//! The web app that a server delivers, in a window of this app. It is a web
//! view of its own that Tauri knows nothing of, so its pages get no command of
//! this app, only what moves.js and shell.js give. What it keeps is in a folder
//! for each server, which also gives it a browser process of its own.
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Manager, Theme, Url, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    AddScriptToExecuteOnDocumentCreatedCompletedHandler, CoreWebView2EnvironmentOptions,
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    DocumentTitleChangedEventHandler, NavigationCompletedEventHandler,
    NavigationStartingEventHandler, NewWindowRequestedEventHandler,
    ServerCertificateErrorDetectedEventHandler, WebMessageReceivedEventHandler,
    WebResourceRequestedEventHandler, take_pwstr,
};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::UI::Shell::SHCreateMemStream;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR, w};

use super::moves::Answer;
use super::servers::{Receives, Server};
use super::{State, known};
use crate::label::Label;
use crate::settings::Settings;

/// Never looked up: what it shows is a part of this program.
const OWN_PAGE: &str = "http://tsuzunowa.localhost/";
/// The web app asks for moves as the first thing it does, so one that has not
/// after this time does not know about them.
const ASKS_WITHIN: Duration = Duration::from_secs(10);
const GOOGLE: &str = "https://accounts.google.com/gsi/client";

/// No name but that of the server can be looked up, whatever a page contains.
fn browser_args(origin: &Url) -> String {
    let host = origin.host_str().unwrap_or("none.localhost");
    let args = format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msOneAuthWAM,msForceOneAuthWAM,IntensiveWakeUpThrottling \
         --disable-background-networking --disable-component-update --disable-domain-reliability \
         --host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE {host}\""
    );
    #[cfg(debug_assertions)]
    if let Ok(more) = std::env::var("TSUZUNOWA_TEST_SERVER_ARGS") {
        return format!("{args} {more}");
    }
    args
}

/// Hands an address to the browser of the person.
fn open_outside(app: &AppHandle, url: &Url) {
    if url.scheme() == "tsuzunowa" {
        // A link of the web app to the first screen. It says no more.
        let app = app.clone();
        std::thread::spawn(move || crate::place::first(&app));
        return;
    }
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    #[cfg(debug_assertions)]
    if std::env::var_os("TSUZUNOWA_TEST_DATA").is_some() {
        println!("outside {url}");
        return;
    }
    let _ = crate::shell::open(url.as_str());
}

struct View {
    /// What the web view is in. Tauri has one for its own, which stays above
    /// everything beside it even while the web view in it is hidden.
    holder: HWND,
    /// Not there while it is still being made.
    page: Option<(ICoreWebView2Controller, ICoreWebView2)>,
    title: String,
    /// Whether the page that is shown knows about the list.
    has_shell: Rc<Cell<bool>>,
}

/// What this app put into one of its windows.
struct Host {
    label: Label,
    views: HashMap<String, View>,
    /// The server that is seen. Without one it is the page of this device.
    shown: Option<String>,
}

thread_local! {
    /// Windows and web views belong to the main thread, so only that one has
    /// them. Nothing is called while it is borrowed: a call can lead back here.
    static HOSTS: RefCell<HashMap<String, Host>> = RefCell::default();
}

fn on_main(app: &AppHandle, work: impl FnOnce(&AppHandle) + Send + 'static) {
    let own = app.clone();
    let _ = app.run_on_main_thread(move || work(&own));
}

/// A test that somebody works next to must not take the keyboard from them.
pub fn is_aside() -> bool {
    cfg!(debug_assertions) && std::env::var_os("TSUZUNOWA_TEST_DATA").is_some()
}

pub fn to_front(window: &WebviewWindow) -> tauri::Result<()> {
    if is_aside() {
        return Ok(());
    }
    let _ = window.unminimize();
    let _ = window.show();
    window.set_focus()
}

/// The server that is seen in a window.
fn shown(label: &str) -> Option<String> {
    HOSTS.with_borrow(|hosts| hosts.get(label)?.shown.clone())
}

fn controller(label: &str, server: &str) -> Option<ICoreWebView2Controller> {
    HOSTS.with_borrow(|hosts| {
        let (controller, _) = hosts.get(label)?.views.get(server)?.page.as_ref()?;
        Some(controller.clone())
    })
}

/// Shows a server in a window, at a path of it when there is one. Everything
/// that was open stays as it was.
pub fn show(app: &AppHandle, window: &str, server: &Server, to: Option<String>) {
    let (window, server) = (window.to_string(), server.clone());
    on_main(app, move |app| {
        let Some(own) = app.get_webview_window(&window) else {
            return;
        };
        if let Err(error) = unsafe { open(app, &own, &server, to) } {
            eprintln!("The server could not be shown: {error}");
        }
    });
}

unsafe fn open(
    app: &AppHandle,
    window: &WebviewWindow,
    server: &Server,
    to: Option<String>,
) -> windows::core::Result<()> {
    let failed = || windows::core::Error::from(windows::Win32::Foundation::E_FAIL);
    let parent = window.hwnd().map_err(|_| failed())?;
    let name = window.label().to_string();
    if !HOSTS.with_borrow(|hosts| hosts.contains_key(&name)) {
        let host = Host {
            label: Label::new(parent)?,
            views: HashMap::new(),
            shown: None,
        };
        HOSTS.with_borrow_mut(|hosts| hosts.insert(name.clone(), host));
    }
    let origin: Url = server.origin.parse().map_err(|_| failed())?;
    let mut address = origin.clone();
    if let Some(to) = &to {
        address = origin.join(to).map_err(|_| failed())?;
        if address.origin() != origin.origin() {
            return Err(failed());
        }
    }
    let there = HOSTS.with_borrow_mut(|hosts| {
        let host = hosts.get_mut(&name)?;
        host.shown = Some(server.id.clone());
        let view = host.views.get(&server.id)?;
        Some((view.page.clone(), view.has_shell.get()))
    });
    match there {
        Some((Some((_, page)), has_shell)) if to.is_some() => unsafe {
            if has_shell {
                // Without loading the web app anew.
                let message = json!({ "shell": "open", "to": to });
                page.PostWebMessageAsJson(&HSTRING::from(message.to_string()))?;
            } else {
                page.Navigate(&HSTRING::from(address.as_str()))?;
            }
        },
        Some(_) => {}
        None => {
            let style = WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN;
            let holder = unsafe {
                CreateWindowExW(
                    WS_EX_NOPARENTNOTIFY,
                    w!("STATIC"),
                    w!(""),
                    style,
                    0,
                    0,
                    1,
                    1,
                    Some(parent),
                    None,
                    None,
                    None,
                )?
            };
            let has_shell = Rc::new(Cell::new(false));
            let view = View {
                holder,
                page: None,
                title: "Tsuzunowa".into(),
                has_shell: has_shell.clone(),
            };
            HOSTS.with_borrow_mut(|hosts| {
                if let Some(host) = hosts.get_mut(&name) {
                    host.views.insert(server.id.clone(), view);
                }
            });
            let opened = Opened {
                window: name.clone(),
                is_first: name == crate::MAIN,
                server: server.clone(),
                origin,
                has_shell,
            };
            unsafe { make(app.clone(), holder, opened, address)? };
        }
    }
    place(app, window);
    Ok(())
}

/// Makes the web view. It goes to the address once all of it is in place.
unsafe fn make(
    app: AppHandle,
    holder: HWND,
    opened: Opened,
    address: Url,
) -> windows::core::Result<()> {
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe { options.set_additional_browser_arguments(browser_args(&opened.origin)) };
    let data = app.state::<State>().servers.data.join(&opened.server.id);
    let made = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |_, found| {
        let Some(environment) = found else {
            eprintln!("The web view has no environment.");
            return Ok(());
        };
        let maker = environment.clone();
        let ready =
            CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |_, controller| {
                let Some(controller) = controller else {
                    eprintln!("The web view could not be made.");
                    return Ok(());
                };
                let (name, id) = (opened.window.clone(), opened.server.id.clone());
                let page = unsafe { controller.CoreWebView2()? };
                let is_wanted = HOSTS.with_borrow_mut(|hosts| {
                    let views = hosts.get_mut(&name).map(|host| &mut host.views);
                    let Some(view) = views.and_then(|views| views.get_mut(&id)) else {
                        return false;
                    };
                    view.page = Some((controller.clone(), page.clone()));
                    true
                });
                // The window or the server went away meanwhile.
                if !is_wanted {
                    return unsafe { controller.Close() };
                }
                unsafe { prepare(&page, &maker, app.clone(), opened, address)? };
                if let Some(window) = app.get_webview_window(&name) {
                    place(&app, &window);
                }
                Ok(())
            }));
        unsafe { environment.CreateCoreWebView2Controller(holder, &ready) }
    }));
    unsafe {
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            &HSTRING::from(data.as_os_str()),
            &ICoreWebView2EnvironmentOptions::from(options),
            &made,
        )
    }
}

/// Brings what is seen of a window in line with what is to be shown in it.
fn place(app: &AppHandle, window: &WebviewWindow) {
    let name = window.label().to_string();
    let Some(id) = shown(&name) else { return };
    fit(app, window);
    let views: Vec<_> = HOSTS.with_borrow(|hosts| {
        let views = hosts.get(&name).map(|host| host.views.iter());
        let views = views.into_iter().flatten();
        views
            .map(|(id, view)| {
                let controller = view.page.as_ref().map(|(controller, _)| controller.clone());
                (id.clone(), view.holder, controller, view.title.clone())
            })
            .collect()
    });
    // The next one first, or the empty window would be seen.
    for (_, holder, controller, title) in views.iter().filter(|(own, ..)| *own == id) {
        unsafe {
            if let Some(controller) = controller {
                let _ = controller.SetIsVisible(true);
            }
            let _ = ShowWindow(*holder, SW_SHOWNOACTIVATE);
        }
        let _ = window.set_title(title);
    }
    for (_, holder, controller, _) in views.iter().filter(|(own, ..)| *own != id) {
        unsafe {
            let _ = ShowWindow(*holder, SW_HIDE);
            if let Some(controller) = controller {
                let _ = controller.SetIsVisible(false);
            }
        }
    }
    let _ = window.with_webview(|webview| unsafe {
        let _ = webview.controller().SetIsVisible(false);
    });
    let _ = crate::mark::set(window, false);
    focus(&name);
}

/// Shows the page of this device again.
pub fn hide(app: &AppHandle, window: &str) {
    let window = window.to_string();
    on_main(app, move |app| {
        let Some(own) = app.get_webview_window(&window) else {
            return;
        };
        HOSTS.with_borrow_mut(|hosts| {
            if let Some(host) = hosts.get_mut(&window) {
                host.shown = None;
            }
        });
        let _ = own.with_webview(move |webview: PlatformWebview| unsafe {
            let controller = webview.controller();
            let _ = controller.SetIsVisible(true);
            let views: Vec<_> = HOSTS.with_borrow(|hosts| {
                let Some(host) = hosts.get(&window) else {
                    return Vec::new();
                };
                host.label.hide();
                let views = host.views.values();
                views.map(|view| (view.holder, view.page.clone())).collect()
            });
            for (holder, page) in views {
                let _ = ShowWindow(holder, SW_HIDE);
                if let Some((controller, _)) = page {
                    let _ = controller.SetIsVisible(false);
                }
            }
            if !is_aside() {
                let _ = controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
        });
    });
}

/// The keyboard goes to what is seen.
fn focus(window: &str) {
    if is_aside() {
        return;
    }
    if let Some(controller) = shown(window).and_then(|id| controller(window, &id)) {
        let _ = unsafe { controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) };
    }
}

/// Tauri gives the keyboard to its own page whenever the window gets it, also
/// while that page is hidden. This comes after.
pub fn focused(app: &AppHandle, window: &str) {
    let (app, window) = (app.clone(), window.to_string());
    std::thread::spawn(move || on_main(&app, move |_| focus(&window)));
}

/// After the size, the scale, the theme or the colors changed.
pub fn refit(app: &AppHandle, window: &str) {
    let window = window.to_string();
    on_main(app, move |app| {
        if let Some(window) = app.get_webview_window(&window) {
            fit(app, &window);
        }
    });
}

/// The label follows the colors that a person chose.
pub fn repaint(app: &AppHandle) {
    for label in app.webview_windows().keys() {
        refit(app, label);
    }
}

fn fit(app: &AppHandle, window: &WebviewWindow) {
    let Ok(parent) = window.hwnd() else { return };
    let mut area = RECT::default();
    if unsafe { GetClientRect(parent, &mut area) }.is_err() || area.right < 1 || area.bottom < 1 {
        // There is no size while it is minimized.
        return;
    }
    let is_dark = window.theme().is_ok_and(|theme| theme == Theme::Dark);
    let color = app.state::<Settings>().look().server[usize::from(is_dark)];
    let ink = if is_dark { [0; 3] } else { [255; 3] };
    let scale = window.scale_factor().unwrap_or(1.0) as f32;
    let name = window.label();
    let views: Vec<_> = HOSTS.with_borrow(|hosts| {
        let views = hosts.get(name).map(|host| host.views.values());
        let views = views.into_iter().flatten();
        views.map(|view| (view.holder, view.page.clone())).collect()
    });
    for (holder, page) in views {
        unsafe {
            let flags = SWP_NOACTIVATE | SWP_NOCOPYBITS;
            let _ = SetWindowPos(holder, Some(HWND_TOP), 0, 0, area.right, area.bottom, flags);
            if let Some((controller, _)) = page {
                let _ = controller.SetBounds(area);
            }
        }
    }
    HOSTS.with_borrow(|hosts| {
        if let Some(host) = hosts.get(name)
            && host.shown.is_some()
        {
            host.label.show(area.right, scale, color, ink);
        }
    });
}

/// The web views place what they open, such as a menu, by where the window is.
pub fn moved(window: &str) {
    let controllers: Vec<_> = HOSTS.with_borrow(|hosts| {
        let views = hosts.get(window).map(|host| host.views.values());
        let pages = views
            .into_iter()
            .flatten()
            .filter_map(|view| view.page.clone());
        pages.map(|(controller, _)| controller).collect()
    });
    for controller in controllers {
        let _ = unsafe { controller.NotifyParentWindowPositionChanged() };
    }
}

/// The window is gone, and with it what was in it.
pub fn forget(window: &str) {
    let host = HOSTS.with_borrow_mut(|hosts| hosts.remove(window));
    for view in host.into_iter().flat_map(|host| host.views.into_values()) {
        if let Some((controller, _)) = view.page {
            let _ = unsafe { controller.Close() };
        }
    }
}

/// Closes a server in every window. One that showed it goes back to this
/// device, and one that was made for it closes.
pub fn close(app: &AppHandle, server: &str) {
    let server = server.to_string();
    on_main(app, move |app| {
        let closed: Vec<_> = HOSTS.with_borrow_mut(|hosts| {
            let hosts = hosts.iter_mut().filter_map(|(name, host)| {
                let view = host.views.remove(&server)?;
                Some((name.clone(), view, host.shown.as_ref() == Some(&server)))
            });
            hosts.collect()
        });
        for (name, view, was_shown) in closed {
            if let Some((controller, _)) = view.page {
                let _ = unsafe { controller.Close() };
            }
            let _ = unsafe { DestroyWindow(view.holder) };
            if !was_shown {
                continue;
            }
            if name == crate::MAIN {
                crate::place::show_device(app);
            } else if let Some(window) = app.get_webview_window(&name) {
                let _ = window.close();
            }
        }
    });
}

/// Tells the pages of a server that something from a library waits for it.
pub fn announce(app: &AppHandle, server: &str) {
    let server = server.to_string();
    on_main(app, move |_| {
        let pages: Vec<_> = HOSTS.with_borrow(|hosts| {
            let views = hosts.values().filter_map(|host| host.views.get(&server));
            views.filter_map(|view| view.page.clone()).collect()
        });
        for (_, page) in pages {
            let _ = unsafe { page.PostWebMessageAsJson(w!(r#"{"moves":"arrived"}"#)) };
        }
    });
}

/// Has a server go on with a move. It does so unseen when it is open already, so
/// that a person stays where they are.
pub fn tell(app: &AppHandle, server: &Server) {
    let server = server.clone();
    on_main(app, move |app| {
        if HOSTS.with_borrow(|hosts| {
            hosts
                .values()
                .any(|host| host.views.contains_key(&server.id))
        }) {
            return announce(app, &server.id);
        }
        // The window may have to be made, which is not for this thread.
        let app = app.clone();
        std::thread::spawn(move || super::show(&app, &server));
    });
}

struct Opened {
    window: String,
    server: Server,
    /// Others can show a single attachment, which asks for nothing.
    is_first: bool,
    origin: Url,
    has_shell: Rc<Cell<bool>>,
}

/// Windows cannot be made on the main thread, where the events arrive.
fn note(app: &AppHandle, server: &Server, receives: Option<Receives>, workspaces: bool) {
    let (app, server) = (app.clone(), server.clone());
    std::thread::spawn(move || super::note(&app, &server, receives, workspaces));
}

unsafe fn text_of(
    read: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>,
) -> windows::core::Result<String> {
    let mut text = PWSTR::null();
    read(&mut text)?;
    Ok(take_pwstr(text))
}

/// The web view shows a page of this app first, and goes to the server from
/// there.
unsafe fn prepare(
    page: &ICoreWebView2,
    environment: &ICoreWebView2Environment,
    app: AppHandle,
    Opened {
        window,
        server,
        is_first,
        origin,
        has_shell,
    }: Opened,
    address: Url,
) -> windows::core::Result<()> {
    unsafe {
        let (page, environment) = (page.clone(), environment.clone());
        let mut token = 0;

        // The same as Tauri gives its own pages.
        let settings = page.Settings()?;
        settings.SetIsStatusBarEnabled(false)?;
        settings.SetIsZoomControlEnabled(false)?;
        settings.SetAreDevToolsEnabled(cfg!(debug_assertions))?;
        // Nothing of this app is there to be called.
        settings.SetAreHostObjectsAllowed(false)?;
        if let Ok(settings) = settings.cast::<ICoreWebView2Settings6>() {
            settings.SetIsSwipeNavigationEnabled(false)?;
            settings.SetIsPinchZoomEnabled(false)?;
        }

        // Without this, the web view shows a page of its own that offers to go
        // on anyway.
        let refused = Arc::new(AtomicBool::new(false));
        let seen = refused.clone();
        page.cast::<ICoreWebView2_14>()?
            .add_ServerCertificateErrorDetected(
                &ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
                    seen.store(true, Ordering::Relaxed);
                    match args {
                        Some(args) => {
                            args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)
                        }
                        None => Ok(()),
                    }
                })),
                &mut token,
            )?;

        // Which page this is, and the last one that asked for something.
        let shown = Arc::new(AtomicU32::new(0));
        let asked = Arc::new(AtomicU32::new(0));
        let next = shown.clone();
        let (stays, leaving, knows) = (origin.clone(), app.clone(), has_shell.clone());
        page.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let to = text_of(|place| args.Uri(place))?;
                let url: Option<Url> = to.parse().ok();
                let is_own = to.starts_with(OWN_PAGE);
                if !is_own && url.as_ref().map(Url::origin) != Some(stays.origin()) {
                    if let Some(url) = url {
                        open_outside(&leaving, &url);
                    }
                    return args.SetCancel(true);
                }
                next.fetch_add(1, Ordering::Relaxed);
                knows.set(false);
                Ok(())
            })),
            &mut token,
        )?;

        let (opener, opened, own) = (app.clone(), server.clone(), origin.clone());
        page.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                let Ok(url) = text_of(|place| args.Uri(place))?.parse::<Url>() else {
                    return Ok(());
                };
                if url.origin() != own.origin() {
                    open_outside(&opener, &url);
                } else if url.scheme() != "blob" {
                    // A person is signed in here, and not in the browser.
                    let query = url.query().map(|query| format!("?{query}"));
                    let to = format!("{}{}", url.path(), query.unwrap_or_default());
                    crate::place::open_window(&opener, &opened, to);
                }
                Ok(())
            })),
            &mut token,
        )?;

        let (titled, window_name, id) = (app.clone(), window.clone(), server.id.clone());
        page.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |page, _| {
                let Some(page) = page else { return Ok(()) };
                let title = text_of(|place| page.DocumentTitle(place))?;
                HOSTS.with_borrow_mut(|hosts| {
                    let views = hosts.get_mut(&window_name).map(|host| &mut host.views);
                    if let Some(view) = views.and_then(|views| views.get_mut(&id)) {
                        view.title = title.clone();
                    }
                });
                if self::shown(&window_name).as_ref() == Some(&id)
                    && let Some(window) = titled.get_webview_window(&window_name)
                {
                    let _ = window.set_title(&title);
                }
                Ok(())
            })),
            &mut token,
        )?;

        let (heard, current) = (asked.clone(), shown.clone());
        let (noting, noted) = (app.clone(), server.clone());
        let opened = AtomicBool::new(false);
        page.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |page, args| {
                let (Some(page), Some(args)) = (page, args) else {
                    return Ok(());
                };
                // Events arrive on this thread, so the first page has not been
                // missed. Leaving it earlier counts as a failure.
                if !opened.swap(true, Ordering::Relaxed) {
                    return page.Navigate(&HSTRING::from(address.as_str()));
                }
                let mut ok = Default::default();
                args.IsSuccess(&mut ok)?;
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                args.WebErrorStatus(&mut status)?;
                let mut answered = 0;
                args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()?
                    .HttpStatusCode(&mut answered)?;
                // The status of a refused certificate is a plain abort.
                let certificate = refused.swap(false, Ordering::Relaxed);
                // What a server says itself stays, but a gateway that has no
                // server behind it is as good as no answer.
                if ok.as_bool()
                    || status == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
                    || (1..500).contains(&answered)
                {
                    let number = current.load(Ordering::Relaxed);
                    let mut source = PWSTR::null();
                    page.Source(&mut source)?;
                    if is_first
                        && ok.as_bool()
                        && answered == 200
                        && !take_pwstr(source).starts_with(OWN_PAGE)
                        && heard.load(Ordering::Relaxed) != number
                    {
                        let (heard, current) = (heard.clone(), current.clone());
                        let (app, server) = (noting.clone(), noted.clone());
                        std::thread::spawn(move || {
                            std::thread::sleep(ASKS_WITHIN);
                            if current.load(Ordering::Relaxed) == number
                                && heard.load(Ordering::Relaxed) != number
                            {
                                super::note(&app, &server, Some(Receives::Outdated), false);
                            }
                        });
                    }
                    return Ok(());
                }
                let reason = if certificate {
                    "certificate"
                } else {
                    "unreachable"
                };
                page.Navigate(&HSTRING::from(format!("{OWN_PAGE}#{reason}")))
            })),
            &mut token,
        )?;

        page.AddWebResourceRequestedFilter(
            &HSTRING::from(format!("{GOOGLE}*")),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        )?;
        page.AddWebResourceRequestedFilter(
            &HSTRING::from(format!("{OWN_PAGE}*")),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        )?;
        let maker = environment.clone();
        page.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                let address = text_of(|place| request.Uri(place))?;
                let (content, headers) = if address.starts_with(OWN_PAGE) {
                    (
                        include_bytes!("own.html").as_slice(),
                        w!("Content-Type: text/html\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"),
                    )
                } else if address.starts_with(GOOGLE) {
                    (
                        include_bytes!("google.js").as_slice(),
                        w!("Content-Type: text/javascript"),
                    )
                } else {
                    return Ok(());
                };
                let content = SHCreateMemStream(Some(content));
                let response =
                    maker.CreateWebResourceResponse(content.as_ref(), 200, w!("OK"), headers)?;
                args.SetResponse(&response)
            })),
            &mut token,
        )?;

        let scripts = [include_str!("moves.js"), include_str!("shell.js")].join("\n");
        let scripts = scripts.replace("__ORIGIN__", &server.origin);
        let onenote = crate::onenote::Session::default();
        page.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |page, args| {
                let (Some(page), Some(args)) = (page, args) else {
                    return Ok(());
                };
                let message = text_of(|place| args.TryGetWebMessageAsString(place))?;
                let request: Value = serde_json::from_str(&message).unwrap_or_default();
                let source = text_of(|place| args.Source(place))?;
                let is_own = source.starts_with(OWN_PAGE);
                let source: Option<Url> = source.parse().ok();
                if !is_own && source.map(|url| url.origin()) != Some(origin.origin()) {
                    return Ok(());
                }
                match request["shell"].as_str() {
                    Some("retry") if is_own => {
                        return page.Navigate(&HSTRING::from(origin.as_str()));
                    }
                    Some("list") => {
                        let at = |name: &str| request[name].as_f64().unwrap_or(0.0);
                        crate::list::open(&app, &window, at("x"), at("y"));
                        return Ok(());
                    }
                    Some("workspaces") if !is_own => {
                        has_shell.set(true);
                        super::said(&app, &server.id, known::read(&request));
                        return Ok(());
                    }
                    _ => {}
                }
                let Some(call) = request["moves"].as_u64().filter(|_| !is_own) else {
                    return Ok(());
                };
                if request["op"]
                    .as_str()
                    .is_some_and(|op| op.starts_with("one"))
                {
                    let result = app
                        .get_webview_window(&window)
                        .and_then(|w| w.hwnd().ok())
                        .ok_or_else(|| "The window closed.".to_owned())
                        .and_then(|owner| onenote.answer(owner, &request));
                    return reply(&page, &environment, call, result);
                }
                let number = shown.load(Ordering::Relaxed);
                let is_new = asked.swap(number, Ordering::Relaxed) != number;
                let state = app.state::<State>();
                if request["op"] == "setReceiving" {
                    let receives = if request["receiving"] == true {
                        Receives::Yes
                    } else {
                        Receives::OnDemand
                    };
                    let workspaces = receives == Receives::Yes && request["workspaces"] == true;
                    note(&app, &server, Some(receives), workspaces);
                    return reply(&page, &environment, call, Ok(Answer::Value(Value::Null)));
                }
                // It was updated. What it takes is known once a person is in.
                if is_new
                    && state
                        .servers
                        .find(&server.id)
                        .is_ok_and(|server| server.receives == Some(Receives::Outdated))
                {
                    note(&app, &server, None, false);
                }
                let answer = state
                    .moves
                    .answer(&origin.origin().ascii_serialization(), &request);
                reply(&page, &environment, call, answer)
            })),
            &mut token,
        )?;

        let first = page.clone();
        // It only counts for the pages that come after it is in place.
        page.AddScriptToExecuteOnDocumentCreated(
            &HSTRING::from(scripts),
            &AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(
                move |result, _| {
                    result?;
                    first.Navigate(&HSTRING::from(format!("{OWN_PAGE}#opening")))
                },
            )),
        )
    }
}

unsafe fn reply(
    page: &ICoreWebView2,
    environment: &ICoreWebView2Environment,
    call: u64,
    answer: Result<Answer, String>,
) -> windows::core::Result<()> {
    let mut data = json!({ "moves": "answer", "call": call });
    unsafe {
        match answer {
            Ok(Answer::Bytes(bytes)) => {
                data["length"] = json!(bytes.len());
                // There is no buffer without a size.
                let buffer = environment
                    .cast::<ICoreWebView2Environment12>()?
                    .CreateSharedBuffer(bytes.len().max(1) as u64)?;
                let mut start = std::ptr::null_mut();
                buffer.Buffer(&mut start)?;
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), start, bytes.len());
                page.cast::<ICoreWebView2_17>()?.PostSharedBufferToScript(
                    &buffer,
                    COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
                    &HSTRING::from(data.to_string()),
                )?;
                return buffer.Close();
            }
            Ok(Answer::Value(value)) => data["value"] = value,
            Err(error) => data["error"] = json!(error),
        }
        page.PostWebMessageAsJson(&HSTRING::from(data.to_string()))
    }
}
