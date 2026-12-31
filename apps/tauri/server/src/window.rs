//! A window with the web app that a server delivers. That page is not part of
//! this app: it gets no command of it, only what moves.js gives.
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use serde_json::{Value, json};
use tauri::webview::{NewWindowResponse, PlatformWebview, WebviewWindowBuilder};
use tauri::{AppHandle, Manager, Url, WebviewUrl};
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{
    NavigationCompletedEventHandler, ServerCertificateErrorDetectedEventHandler,
    WebMessageReceivedEventHandler, WebResourceRequestedEventHandler, take_pwstr,
};
use windows::Win32::UI::Shell::{SHCreateMemStream, ShellExecuteW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, Interface, PWSTR, w};

use crate::App;
use crate::moves::Answer;
use crate::servers::Server;

const OWN_HOST: &str = "tauri.localhost";
const OWN_PAGE: &str = "http://tauri.localhost/index.html";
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
fn open_outside(url: &Url) {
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
pub fn show(app: &AppHandle, server: &Server) -> Result<(), String> {
    match app.get_webview_window(&label(server)) {
        Some(window) => {
            let _ = window.unminimize();
            window.set_focus().map_err(|error| error.to_string())
        }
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
        })
        .build()?;
    let app = app.clone();
    window.with_webview(move |webview| {
        if let Err(error) = unsafe { prepare(&webview, app, origin, address) } {
            eprintln!("The window could not be prepared: {error}");
            std::process::exit(1);
        }
    })
}

/// The window shows a page of this app first, so all of this is in place when
/// it goes to the server.
unsafe fn prepare(
    webview: &PlatformWebview,
    app: AppHandle,
    origin: Url,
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
                let asked: Value = serde_json::from_str(&take_pwstr(message)).unwrap_or_default();
                let Some(call) = asked["moves"].as_u64() else {
                    return Ok(());
                };
                let mut source = PWSTR::null();
                args.Source(&mut source)?;
                let source: Option<Url> = take_pwstr(source).parse().ok();
                if source.map(|url| url.origin()) != Some(origin.origin()) {
                    return Ok(());
                }
                let answer = app
                    .state::<App>()
                    .moves
                    .answer(&origin.origin().ascii_serialization(), &asked);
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
