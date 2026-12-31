//! The icon of the window, with a mark while a workspace on this device is open.
use tauri::WebviewWindow;
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateIconFromResourceEx, HICON, ICON_BIG, ICON_SMALL, LR_DEFAULTCOLOR, SendMessageW,
    WM_SETICON,
};

use crate::failure::{Failure, Outcome};

/// The small one is for the title, and the large one for the taskbar.
const PLAIN: [&[u8]; 2] = [
    include_bytes!("../icons/window-16.png"),
    include_bytes!("../icons/window-48.png"),
];
const MARKED: [&[u8]; 2] = [
    include_bytes!("../icons/device-16.png"),
    include_bytes!("../icons/device-48.png"),
];

pub fn set(window: &WebviewWindow, is_open: bool) -> Outcome<()> {
    let window = window.hwnd().map_err(|error| Failure::new("io", error))?;
    let icons = if is_open { MARKED } else { PLAIN };
    for (bytes, kind) in icons.into_iter().zip([ICON_SMALL, ICON_BIG]) {
        let icon = read(bytes).map_err(|error| Failure::new("io", error))?;
        let (kind, icon) = (WPARAM(kind as usize), LPARAM(icon.0 as isize));
        // The page asks once each time it is loaded, so the few that are
        // replaced are left to Windows.
        unsafe { SendMessageW(window, WM_SETICON, Some(kind), Some(icon)) };
    }
    Ok(())
}

fn read(png: &[u8]) -> windows::core::Result<HICON> {
    unsafe { CreateIconFromResourceEx(png, true, 0x0003_0000, 0, 0, LR_DEFAULTCOLOR) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_reads_every_icon() {
        for icon in PLAIN.into_iter().chain(MARKED) {
            assert!(!read(icon).unwrap().is_invalid());
        }
    }
}
