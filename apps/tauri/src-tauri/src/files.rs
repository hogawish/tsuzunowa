use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

use crate::failure::Outcome;

pub fn write(path: &Path, bytes: &[u8], append: bool) -> Outcome<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let mut file = if append {
        fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)?
    } else {
        File::create(path)?
    };
    file.write_all(bytes)?;
    Ok(())
}

/// Leaves either the old file or the new one, whatever happens in between.
pub fn replace(path: &Path, bytes: &[u8]) -> Outcome<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(".new");
    write(Path::new(&name), bytes, false)?;
    fs::OpenOptions::new().write(true).open(&name)?.sync_all()?;
    fs::rename(&name, path)?;
    Ok(())
}

/// The copy may be the only one there will be, so it is on the disk before
/// anything refers to it.
pub fn copy(from: &Path, to: &Path) -> Outcome<()> {
    if let Some(folder) = to.parent() {
        fs::create_dir_all(folder)?;
    }
    fs::copy(from, to)?;
    fs::OpenOptions::new().write(true).open(to)?.sync_all()?;
    Ok(())
}

/// Something that is not there counts as deleted.
pub fn delete(path: &Path) -> Outcome<()> {
    let result = if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    match result {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

pub fn list(path: &Path) -> Outcome<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(path)? {
        names.push(entry?.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}
