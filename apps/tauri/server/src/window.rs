//! A window with the web app that a server delivers. That page is not part of
//! this app: it gets no command of it, only what moves.js gives.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tauri::webview::{NewWindowResponse, PlatformWebview, WebviewWindowBuilder};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    NavigationCompletedEventHandler, NavigationStartingEventHandler,
    ServerCertificateErrorDetectedEventHandler, WebMessageReceivedEventHandler,
    WebResourceRequestedEventHandler, take_pwstr,
};
use windows::Win32::UI::Shell::{SHCreateMemStream, ShellExecuteW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, Interface, PWSTR, w};

use crate::App;
use crate::moves::Answer;
use crate::servers::{Receives, Server};

const OWN_HOST: &str = "tauri.localhost";
const OWN_PAGE: &str = "http://tauri.localhost/index.html";
/// The web app asks for moves as the first thing it does, so one that has not
/// after this time does not know about them.
const ASKS_WITHIN: Duration = Duration::from_secs(10);
const GOOGLE: &str = "https://accounts.google.com/gsi/client";

/// No name but that of the server can be looked up, whatever a page contains.
pub fn browser_args(origin: Option<&Url>) -> String {
    let host = origin.and_then(Url::host_str).unwrap_or(OWN_HOST);
    let args = format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msOneAuthWAM,msForceOneAuthWAM \
         --disable-background-networking --disable-component-update --disable-domain-reliability \
         --host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE {OWN_HOST}, EXCLUDE ipc.localhost, EXCLUDE {host}\""
    );
    #[cfg(debug_assertions)]
    if let Ok(more) = std::env::var("TSUZUNOWA_TEST_SERVER_ARGS") {
        return format!("{args} {more}");
    }
    args
}

/// Hands an address to the browser of the person.
/// The app next to this one, on its first screen. The link says no more.
fn open_library_app() {
    #[cfg(debug_assertions)]
    if std::env::var_os("TSUZUNOWA_TEST_DATA").is_some() {
        println!("start of the other app");
        return;
    }
    if let Ok(path) = std::env::current_exe() {
        let app = path.with_file_name("tsuzunowa.exe");
        let _ = std::process::Command::new(app).arg("--start").spawn();
    }
}

fn open_outside(url: &Url) {
    if url.scheme() == "tsuzunowa" {
        return open_library_app();
    }
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    #[cfg(debug_assertions)]
    if std::env::var_os("TSUZUNOWA_TEST_DATA").is_some() {
        println!("outside {url}");
        return;
    }
    let address = HSTRING::from(url.as_str());
    unsafe { ShellExecuteW(None, w!("open"), &address, None, None, SW_SHOWNORMAL) };
}

fn label(server: &Server) -> String {
    format!("server-{}", server.id)
}

/// Shows the window of a server, or makes it. Not for the main thread once the
/// app runs: a window cannot be made while it waits.
/// A test that somebody works next to must neither take the keyboard from them
/// nor get their clicks, so its windows are beside the screen.
pub fn is_aside() -> bool {
    cfg!(debug_assertions) && std::env::var_os("TSUZUNOWA_TEST_DATA").is_some()
}

/// The web view takes the keyboard when a test clicks in it, but Windows gives
/// it to nothing inside a disabled window. A test does not need it.
pub fn build_aside(
    window: WebviewWindowBuilder<'_, tauri::Wry, AppHandle>,
) -> tauri::Result<WebviewWindow> {
    let window = window.position(-9000.0, 0.0);
    let window = window.focused(false).focusable(false).build()?;
    window.set_enabled(false)?;
    Ok(window)
}

pub fn to_front(window: &WebviewWindow) -> tauri::Result<()> {
    if is_aside() {
        return Ok(());
    }
    let _ = window.unminimize();
    window.set_focus()
}

pub fn show(app: &AppHandle, server: &Server) -> Result<(), String> {
    match app.get_webview_window(&label(server)) {
        Some(window) => to_front(&window).map_err(|error| error.to_string()),
        None => open(app, server, label(server), None).map_err(|error| error.to_string()),
    }
}

/// Every window of a server.
pub fn all(app: &AppHandle, server: &Server) -> Vec<tauri::WebviewWindow> {
    let first = label(server);
    let more = format!("{first}-");
    let windows = app.webview_windows().into_iter();
    let windows = windows.filter(|(name, _)| *name == first || name.starts_with(&more));
    windows.map(|(_, window)| window).collect()
}

/// Tells the page of a server that a page from a library is waiting for it.
pub fn announce(app: &AppHandle, server: &Server) {
    for window in all(app, server) {
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(page) = webview.controller().CoreWebView2() {
                let _ = page.PostWebMessageAsJson(w!(r#"{"moves":"arrived"}"#));
            }
        });
    }
}

/// Tries once more to open the server, from the page that says it did not work.
pub fn retry(window: &tauri::WebviewWindow, server: &Server) -> Result<(), String> {
    let address = HSTRING::from(&server.origin);
    let go = move |webview: PlatformWebview| unsafe {
        if let Ok(page) = webview.controller().CoreWebView2() {
            let _ = page.Navigate(&address);
        }
    };
    window.with_webview(go).map_err(|error| error.to_string())
}

fn open(app: &AppHandle, server: &Server, label: String, at: Option<Url>) -> tauri::Result<()> {
    let origin: Url = server.origin.parse().map_err(tauri::Error::InvalidUrl)?;
    let address = at.unwrap_or_else(|| origin.clone());
    let (stays, own) = (origin.clone(), origin.clone());
    let (opener, opened) = (app.clone(), server.clone());
    let data: PathBuf = app.state::<App>().servers.data.join(&server.id);
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("Tsuzunowa")
        .inner_size(1200.0, 800.0)
        .data_directory(data)
        .additional_browser_args(&browser_args(Some(&origin)))
        .initialization_script(include_str!("moves.js").replace("__ORIGIN__", &server.origin))
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .on_navigation(move |url| {
            if url.origin() == stays.origin() || url.host_str() == Some(OWN_HOST) {
                return true;
            }
            open_outside(url);
            false
        })
        .on_new_window(move |url, _| {
            if url.origin() != own.origin() {
                open_outside(&url);
            } else if url.scheme() != "blob" {
                // A person is signed in here, and not in the browser.
                static COUNT: AtomicU32 = AtomicU32::new(1);
                let label = format!(
                    "{}-{}",
                    self::label(&opened),
                    COUNT.fetch_add(1, Ordering::Relaxed)
                );
                let (app, server) = (opener.clone(), opened.clone());
                std::thread::spawn(move || open(&app, &server, label, Some(url)));
            }
            NewWindowResponse::Deny
        });
    let window = if is_aside() {
        build_aside(window)?
    } else {
        window.build()?
    };
    let app = app.clone();
    let server = server.clone();
    // Others can show a single attachment, which asks for nothing.
    let is_first = window.label() == self::label(&server);
    window.with_webview(move |webview| {
        let opened = Opened {
            server,
            is_first,
            origin,
        };
        if let Err(error) = unsafe { prepare(&webview, app, opened, address) } {
            eprintln!("The window could not be prepared: {error}");
            std::process::exit(1);
        }
    })
}

struct Opened {
    server: Server,
    is_first: bool,
    origin: Url,
}

/// Windows cannot be made on the main thread, where the events arrive.
fn note(app: &AppHandle, server: &Server, receives: Option<Receives>, workspaces: bool) {
    let (app, server) = (app.clone(), server.clone());
    std::thread::spawn(move || crate::note(&app, &server, receives, workspaces));
}

/// The window shows a page of this app first, so all of this is in place when
/// it goes to the server.
unsafe fn prepare(
    webview: &PlatformWebview,
    app: AppHandle,
    Opened {
        server,
        is_first,
        origin,
    }: Opened,
    address: Url,
) -> windows::core::Result<()> {
    unsafe {
        let page = webview.controller().CoreWebView2()?;
        let environment = webview.environment();
        let mut token = 0;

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
        page.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, _| {
                next.fetch_add(1, Ordering::Relaxed);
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
                                crate::note(&app, &server, Some(Receives::Outdated), false);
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
        let maker = environment.clone();
        page.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut address = PWSTR::null();
                args.Request()?.Uri(&mut address)?;
                if !take_pwstr(address).starts_with(GOOGLE) {
                    return Ok(());
                }
                let script = SHCreateMemStream(Some(include_bytes!("google.js")));
                let response = maker.CreateWebResourceResponse(
                    script.as_ref(),
                    200,
                    w!("OK"),
                    w!("Content-Type: text/javascript"),
                )?;
                args.SetResponse(&response)
            })),
            &mut token,
        )?;

        page.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |page, args| {
                let (Some(page), Some(args)) = (page, args) else {
                    return Ok(());
                };
                let mut message = PWSTR::null();
                args.TryGetWebMessageAsString(&mut message)?;
                let request: Value = serde_json::from_str(&take_pwstr(message)).unwrap_or_default();
                let Some(call) = request["moves"].as_u64() else {
                    return Ok(());
                };
                let mut source = PWSTR::null();
                args.Source(&mut source)?;
                let source: Option<Url> = take_pwstr(source).parse().ok();
                if source.map(|url| url.origin()) != Some(origin.origin()) {
                    return Ok(());
                }
                let number = shown.load(Ordering::Relaxed);
                let is_new = asked.swap(number, Ordering::Relaxed) != number;
                let state = app.state::<App>();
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
