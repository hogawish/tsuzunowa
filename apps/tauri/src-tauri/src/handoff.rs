//! What the page cannot do itself when it hands pages over to the app that
//! opens a server.
use std::fs::{self, File};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use sha2::{Digest, Sha256};
use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
use windows::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
use windows::core::PCWSTR;

use crate::failure::{Failure, Outcome};
use crate::files;

/// The other app. It is installed next to this one.
const SERVER_APP: &str = "tsuzunowa-server.exe";

/// The hash of a file, once all of it is on the disk.
pub fn hash(path: &Path) -> Outcome<String> {
    let mut file = fs::OpenOptions::new().read(true).write(true).open(path)?;
    file.sync_all()?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

/// Writes a file as a whole unless there is one by now. Both apps may do this
/// at the same moment, and then one of the two stays.
pub fn write_once(path: &Path, bytes: &[u8]) -> Outcome<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(".library");
    let partial = PathBuf::from(name);
    files::write(&partial, bytes, false)?;
    File::options().write(true).open(&partial)?.sync_all()?;
    let result = move_new(&partial, path);
    if result.is_err() {
        files::delete(&partial)?;
    }
    result
}

fn move_new(from: &Path, to: &Path) -> Outcome<()> {
    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    let (from, to) = (wide(from), wide(to));
    // Without the flag to replace, it fails when there is a file.
    let result = unsafe {
        MoveFileExW(
            PCWSTR(from.as_ptr()),
            PCWSTR(to.as_ptr()),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    result.map_err(|error| {
        let exists = [ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS]
            .iter()
            .any(|code| error.code() == code.to_hresult());
        Failure::new(if exists { "already_exists" } else { "io" }, error)
    })
}

/// Where the other app is, when it is installed.
pub fn server_app() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("TSUZUNOWA_TEST_SERVER_APP") {
        return Some(path.into());
    }
    let path = std::env::current_exe().ok()?.with_file_name(SERVER_APP);
    path.is_file().then_some(path)
}

pub fn open_server_app(id: &str) -> Outcome<()> {
    let is_plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    if id.is_empty() || !id.chars().all(is_plain) {
        return Err(Failure::new("refused", "This is not the id of a move."));
    }
    let app = server_app().ok_or_else(|| Failure::new("not_found", "It is not installed."))?;
    Command::new(app).args(["--move", id]).spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_first_answer() {
        let folder = std::env::temp_dir().join(format!("tsuzunowa-handoff-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let path = folder.join("result.json");
        write_once(&path, b"first").unwrap();
        assert_eq!(
            write_once(&path, b"second").unwrap_err().code,
            "already_exists"
        );
        assert_eq!(fs::read(&path).unwrap(), b"first");
        assert_eq!(files::list(&folder).unwrap(), ["result.json"]);

        // Two at the same moment: exactly one of them is the one that stays.
        for round in 0..50 {
            let path = folder.join(format!("{round}.json"));
            let other = path.clone();
            let thread = std::thread::spawn(move || {
                let partial = other.with_extension("other");
                files::write(&partial, b"other", false).unwrap();
                move_new(&partial, &other).is_ok()
            });
            let won = write_once(&path, b"this").is_ok();
            assert_ne!(won, thread.join().unwrap());
            let expected: &[u8] = if won { b"this" } else { b"other" };
            assert_eq!(fs::read(&path).unwrap(), expected);
        }
        assert_eq!(
            hash(&path).unwrap(),
            "a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e"
        );
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn starts_nothing_for_an_id_that_is_none() {
        for id in ["", "../a", "A", "a b", "--x"] {
            assert_eq!(open_server_app(id).unwrap_err().code, "refused", "{id}");
        }
    }
}
