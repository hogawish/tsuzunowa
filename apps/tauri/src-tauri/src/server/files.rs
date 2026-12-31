use std::fs::{self, File};
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
use windows::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
use windows::core::PCWSTR;

pub fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn write_partial(path: &Path, bytes: &[u8]) -> Result<std::path::PathBuf, String> {
    let mut name = path.as_os_str().to_owned();
    name.push(".server");
    let mut file = File::create(&name).map_err(text)?;
    file.write_all(bytes).map_err(text)?;
    file.sync_all().map_err(text)?;
    Ok(name.into())
}

/// The old file or the new one stays, never a part. The folder has to be there.
pub fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::rename(write_partial(path, bytes)?, path).map_err(text)
}

/// Writes a file unless there is one by now, and says whether it did. The app
/// for libraries may do the same at the same moment.
pub fn write_once(path: &Path, bytes: &[u8]) -> Result<bool, String> {
    let partial = write_partial(path, bytes)?;
    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    let (from, to) = (wide(&partial), wide(path));
    // Without the flag to replace, it fails when there is a file.
    let moved = unsafe {
        MoveFileExW(
            PCWSTR(from.as_ptr()),
            PCWSTR(to.as_ptr()),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    let Err(error) = moved else { return Ok(true) };
    let _ = fs::remove_file(partial);
    if [ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS]
        .iter()
        .any(|code| error.code() == code.to_hresult())
    {
        Ok(false)
    } else {
        Err(text(error))
    }
}
