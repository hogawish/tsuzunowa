use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, w};

use crate::failure::{Failure, Outcome};

pub fn open(address: &str) -> Outcome<()> {
    let address = HSTRING::from(address);
    let result = unsafe { ShellExecuteW(None, w!("open"), &address, None, None, SW_SHOWNORMAL) };
    // Anything up to 32 is an error code in the clothes of a handle.
    if result.0 as usize > 32 {
        Ok(())
    } else {
        Err(Failure::new("io", "Windows could not open this address."))
    }
}
