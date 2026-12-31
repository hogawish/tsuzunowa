//! One app at a time. A second one hands over what it was started for.
use std::fs::OpenOptions;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{Read, Write};
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::thread;
use std::time::Duration;

use windows::Win32::Foundation::{ERROR_PIPE_CONNECTED, HANDLE};
use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};
use windows::core::HSTRING;

const MOST_BYTES: u64 = 4096;

pub struct Single {
    name: HSTRING,
    pipe: HANDLE,
}

// The handle is used by one thread at a time.
unsafe impl Send for Single {}

fn make(name: &HSTRING, first: bool) -> windows::core::Result<HANDLE> {
    let more = if first {
        FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        Default::default()
    };
    let pipe = unsafe {
        CreateNamedPipeW(
            name,
            PIPE_ACCESS_INBOUND | more,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            2,
            0,
            MOST_BYTES as u32,
            0,
            None,
        )
    };
    if pipe.is_invalid() {
        Err(windows::core::Error::from_thread())
    } else {
        Ok(pipe)
    }
}

/// Nothing comes back when an app was already open for this folder.
pub fn claim(folder: &Path, request: &str) -> Result<Option<Single>, String> {
    let mut hash = DefaultHasher::new();
    folder.hash(&mut hash);
    let name = format!(r"\\.\pipe\tsuzunowa-server-{:x}", hash.finish());
    for _ in 0..50 {
        if let Ok(pipe) = make(&HSTRING::from(&name), true) {
            let name = HSTRING::from(&name);
            return Ok(Some(Single { name, pipe }));
        }
        // Windows lets only the app in front bring another to the front.
        let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        if let Ok(mut other) = OpenOptions::new().write(true).open(&name)
            && other.write_all(request.as_bytes()).is_ok()
        {
            return Ok(None);
        }
        // It is just closing, or hears another one out.
        thread::sleep(Duration::from_millis(100));
    }
    Err("The app is open and does not answer.".into())
}

impl Single {
    pub fn listen(mut self, hear: impl Fn(String) + Send + 'static) {
        thread::spawn(move || {
            // All of it, not its parts, which could not move to a thread.
            let single = &mut self;
            loop {
                let connected = unsafe { ConnectNamedPipe(single.pipe, None) };
                let is_there = match connected {
                    Ok(()) => true,
                    Err(error) => error.code() == ERROR_PIPE_CONNECTED.to_hresult(),
                };
                // There is always one more, or a second app could take its place.
                let Ok(next) = make(&single.name, false) else {
                    return;
                };
                let stream = unsafe { std::fs::File::from_raw_handle(single.pipe.0) };
                single.pipe = next;
                let mut request = String::new();
                if is_there && stream.take(MOST_BYTES).read_to_string(&mut request).is_ok() {
                    hear(request);
                }
            }
        });
    }
}
