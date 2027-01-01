use std::path::PathBuf;

use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoTaskMemFree, CoUninitialize,
};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, FileOpenDialog, FileSaveDialog, IFileDialog,
    SIGDN_FILESYSPATH,
};
use windows::core::{HRESULT, HSTRING, Result, w};

use crate::failure::{Failure, Outcome};

pub enum Ask {
    /// Where to save a file, with the name that is suggested.
    Save {
        name: String,
        library: bool,
    },
    OpenLibrary,
    OneNote,
    Folder,
}

/// Shows the file dialog of Windows. None when the person cancels it.
pub fn show(owner: HWND, ask: Ask) -> Outcome<Option<PathBuf>> {
    // The dialog wants a thread of its own kind, and handles are not sent.
    let owner = owner.0 as usize;
    std::thread::spawn(move || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let chosen = choose(HWND(owner as _), &ask);
        CoUninitialize();
        chosen
    })
    .join()
    .map_err(|_| Failure::new("io", "The file dialog stopped."))?
    .map_err(|error| Failure::new("io", error.message()))
}

unsafe fn choose(owner: HWND, ask: &Ask) -> Result<Option<PathBuf>> {
    unsafe {
        let class = match ask {
            Ask::Save { .. } => &FileSaveDialog,
            Ask::OpenLibrary | Ask::OneNote | Ask::Folder => &FileOpenDialog,
        };
        let dialog: IFileDialog = CoCreateInstance(class, None, CLSCTX_INPROC_SERVER)?;
        if matches!(ask, Ask::Folder) {
            // Only what is a folder on the disk, and not a view such as "This PC".
            dialog.SetOptions(dialog.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM)?;
        }
        if let Ask::Save { name, .. } = ask {
            dialog.SetFileName(&HSTRING::from(name))?;
        }
        if matches!(ask, Ask::OneNote) {
            dialog.SetOptions(dialog.GetOptions()? | FOS_FORCEFILESYSTEM)?;
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("OneNote export"),
                pszSpec: w!("*.zip"),
            }])?;
        }
        if matches!(ask, Ask::OpenLibrary | Ask::Save { library: true, .. }) {
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC {
                pszName: w!("Tsuzunowa workspace"),
                pszSpec: w!("*.zip"),
            }])?;
            dialog.SetDefaultExtension(w!("zip"))?;
        }
        if let Err(error) = dialog.Show(Some(owner)) {
            let cancelled = error.code() == HRESULT::from_win32(ERROR_CANCELLED.0);
            return if cancelled { Ok(None) } else { Err(error) };
        }
        let path = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let chosen = path.to_string();
        CoTaskMemFree(Some(path.0 as _));
        Ok(Some(PathBuf::from(chosen?)))
    }
}

#[cfg(test)]
mod tests {
    use std::thread::sleep;
    use std::time::Duration;

    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, GetWindowThreadProcessId, IDCANCEL, IDOK, MESSAGEBOX_RESULT, PostMessageW,
        WM_COMMAND,
    };

    use super::*;

    fn find() -> Option<HWND> {
        let mut last = None;
        loop {
            // Other programs have dialogs of this class too.
            let next = unsafe { FindWindowExW(None, last, w!("#32770"), None) }.ok()?;
            let mut process = 0;
            unsafe { GetWindowThreadProcessId(next, Some(&mut process)) };
            if process == std::process::id() {
                return Some(next);
            }
            last = Some(next);
        }
    }

    /// Presses a button of the dialog this process shows.
    fn press(button: MESSAGEBOX_RESULT) {
        let dialog = (0..50).find_map(|_| {
            sleep(Duration::from_millis(200));
            find()
        });
        // It is there a moment before it can be used.
        sleep(Duration::from_millis(1500));
        let button = WPARAM(button.0 as usize);
        unsafe { PostMessageW(dialog, WM_COMMAND, button, LPARAM(0)) }.unwrap();
    }

    fn ask(button: MESSAGEBOX_RESULT, what: Ask) -> Option<PathBuf> {
        let pressing = std::thread::spawn(move || press(button));
        let chosen = show(HWND::default(), what);
        pressing.join().unwrap();
        chosen.ok().unwrap()
    }

    /// Shows windows, so it only runs when asked for: `cargo test dialog -- --ignored`.
    #[test]
    #[ignore]
    fn answers_with_the_place_or_with_nothing() {
        let save = || Ask::Save {
            name: format!("控え {}.zip", std::process::id()),
            library: true,
        };
        assert_eq!(ask(IDCANCEL, save()), None);
        let place = ask(IDOK, save()).unwrap();
        assert!(place.is_absolute());
        let name = format!("控え {}.zip", std::process::id());
        assert_eq!(place.file_name().unwrap().to_str(), Some(name.as_str()));
        assert!(!place.exists());
        assert_eq!(ask(IDCANCEL, Ask::Folder), None);
        assert!(ask(IDOK, Ask::Folder).unwrap().is_dir());
    }
}
