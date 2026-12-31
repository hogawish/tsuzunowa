use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::database;
use crate::failure::{Failure, Outcome};

const FORMAT: &str = "tsuzunowa-library";
const VERSION: u32 = 1;
const CONTENTS: &str = "library.json";
const DATABASE: &str = "library.db";
const FILES: &str = "files/";
/// Room for the list of several hundred thousand attachments.
const LONGEST_CONTENTS: u64 = 256 * 1024 * 1024;

/// A whole library in one file: the database, the attachments as they are, and
/// at the end what the file holds, so that a cut-off one can be told apart.
#[derive(Serialize, Deserialize)]
struct Contents {
    format: String,
    version: u32,
    library: Json,
    files: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    name: String,
    size: u64,
    sha256: String,
}

/// Writes a library to `target`, reads the result back, and only then gives it
/// its name. Returns the names of the attachments it holds.
pub fn write(database: &Path, files: &Path, library: Json, target: &Path) -> Outcome<Vec<String>> {
    let mut name = target.as_os_str().to_owned();
    name.push(".partial");
    let partial = PathBuf::from(name);
    let result = write_partial(database, files, library, &partial).and_then(|names| {
        read_contents(&mut open(&partial)?, |_, _| Ok(Box::new(std::io::sink())))?;
        fs::rename(&partial, target)?;
        Ok(names)
    });
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

/// Writes a copy into a folder the app keeps copies in. Nothing that is there
/// already is written over.
pub fn write_copy(
    database: &Path,
    files: &Path,
    library: Json,
    folder: &Path,
    name: &str,
) -> Outcome<()> {
    let target = copy_path(folder, name)?;
    if target.exists() {
        return Err(Failure::new(
            "already_exists",
            "This file is already there.",
        ));
    }
    write(database, files, library, &target)?;
    Ok(())
}

/// Removes a copy of one library, and what an attempt that was cut off left of
/// it. Any other file stays, whatever its name.
pub fn delete_copy(folder: &Path, name: &str, id: &str) -> Outcome<()> {
    let path = copy_path(folder, name)?;
    crate::files::delete(&copy_path(folder, &format!("{name}.partial"))?)?;
    if !path.exists() {
        return Ok(());
    }
    if read_list(&mut open(&path)?)?.1 != id {
        return Err(Failure::new(
            "refused",
            "This is not a copy of the workspace.",
        ));
    }
    crate::files::delete(&path)
}

fn copy_path(folder: &Path, name: &str) -> Outcome<PathBuf> {
    if !is_plain(name) || !(name.ends_with(".zip") || name.ends_with(".zip.partial")) {
        return Err(Failure::new("refused", "This is not the name of a copy."));
    }
    Ok(folder.join(name))
}

fn write_partial(
    database: &Path,
    files: &Path,
    library: Json,
    partial: &Path,
) -> Outcome<Vec<String>> {
    let mut names = Vec::new();
    if files.exists() {
        for entry in fs::read_dir(files)? {
            let entry = entry?;
            let name = entry.file_name().into_string();
            // Nothing but attachments is kept here, and those have plain names.
            if let (true, Ok(name)) = (entry.file_type()?.is_file(), name)
                && is_plain(&name)
            {
                names.push(name);
            }
        }
    }
    names.sort();

    // Attachments are mostly compressed already. Storing them as they are is
    // quick, and they can be read back without unpacking anything.
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .large_file(true);
    let mut zip = ZipWriter::new(BufWriter::new(File::create(partial)?));
    let mut entries = Vec::new();
    let mut add = |name: String, path: &Path| -> Outcome<()> {
        zip.start_file(&name, options).map_err(broken)?;
        let (size, sha256) = copy(&mut File::open(path)?, &mut zip)?;
        entries.push(Entry { name, size, sha256 });
        Ok(())
    };
    add(DATABASE.into(), database)?;
    for name in &names {
        add(format!("{FILES}{name}"), &files.join(name))?;
    }

    let contents = Contents {
        format: FORMAT.into(),
        version: VERSION,
        library,
        files: entries,
    };
    zip.start_file(CONTENTS, options).map_err(broken)?;
    zip.write_all(&serde_json::to_vec(&contents).map_err(broken)?)?;
    let file = zip.finish().map_err(broken)?;
    file.into_inner()
        .map_err(|error| Failure::from(error.into_error()))?
        .sync_all()?;
    Ok(names)
}

/// Puts an exported library into the folder of libraries and returns what its
/// manifest says. One that is already there is only replaced when asked to,
/// and then set aside rather than removed.
pub fn restore(source: &Path, libraries: &Path, replace: bool) -> Outcome<Json> {
    let mut zip = open(source)?;
    let id = read_list(&mut zip)?.1;
    let home = libraries.join(&id);
    if home.exists() && !replace {
        return Err(Failure::new(
            "already_exists",
            "This workspace is already here.",
        ));
    }

    let incoming = libraries.join(format!(".restoring-{id}"));
    if incoming.exists() {
        // Left by an attempt that was cut off.
        fs::remove_dir_all(&incoming)?;
    }
    let result = unpack(&mut zip, &incoming).and_then(|library| {
        if home.exists() {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(broken)?;
            fs::rename(
                &home,
                libraries.join(format!("{id}.replaced-{}", now.as_millis())),
            )?;
        }
        fs::rename(&incoming, &home)?;
        Ok(library)
    });
    if result.is_err() {
        let _ = fs::remove_dir_all(&incoming);
    }
    result
}

fn unpack(zip: &mut ZipArchive<BufReader<File>>, folder: &Path) -> Outcome<Json> {
    fs::create_dir_all(folder.join(FILES))?;
    let library = read_contents(zip, |name, _| {
        Ok(Box::new(File::create_new(folder.join(name))?))
    })?;
    database::check(&folder.join(DATABASE))?;
    // A folder without this file is no library, so it comes last.
    let mut manifest = File::create_new(folder.join(CONTENTS))?;
    manifest.write_all(&serde_json::to_vec(&library).map_err(broken)?)?;
    manifest.sync_all()?;
    Ok(library)
}

/// Checks the list of a file without reading what it names: every name is a
/// plain one, is there once, and nothing is there that the list leaves out.
fn read_list<R: Read + Seek>(zip: &mut ZipArchive<R>) -> Outcome<(Contents, String)> {
    let contents: Contents = {
        let entry = zip.by_name(CONTENTS).map_err(broken)?;
        if entry.size() > LONGEST_CONTENTS {
            return Err(broken("Its list is too long."));
        }
        serde_json::from_reader(BufReader::new(entry.take(LONGEST_CONTENTS))).map_err(broken)?
    };
    if contents.format != FORMAT {
        return Err(broken("It is not an exported workspace."));
    }
    if contents.version > VERSION {
        return Err(Failure::new(
            "too_new",
            "It was written by a newer version of the app.",
        ));
    }
    let id = contents.library["id"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Err(broken("It does not say which workspace it is."));
    }

    let mut seen = HashSet::new();
    for Entry { name, .. } in &contents.files {
        let known = name == DATABASE || name.strip_prefix(FILES).is_some_and(is_plain);
        // Windows takes two names that differ in case for the same file.
        if !known || !seen.insert(name.to_lowercase()) {
            return Err(broken(format!("It holds a file it should not: {name}")));
        }
    }
    if !seen.contains(DATABASE) || zip.len() != contents.files.len() + 1 {
        return Err(broken("Its list does not match what it holds."));
    }
    Ok((contents, id))
}

/// Reads everything a file holds and compares it with its list.
fn read_contents<R: Read + Seek>(
    zip: &mut ZipArchive<R>,
    mut target: impl FnMut(&str, u64) -> Outcome<Box<dyn Write>>,
) -> Outcome<Json> {
    let (contents, _) = read_list(zip)?;
    let mut listed: HashMap<&str, &Entry> = contents
        .files
        .iter()
        .map(|entry| (entry.name.as_str(), entry))
        .collect();
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index).map_err(broken)?;
        let name = entry.name().map_err(broken)?.into_owned();
        if name == CONTENTS {
            continue;
        }
        let expected = listed
            .remove(name.as_str())
            .ok_or_else(|| broken(format!("It holds a file it does not list: {name}")))?;
        let mut target = target(&name, expected.size)?;
        // One byte more than expected is enough to see that there is more.
        let found = copy(&mut (&mut entry).take(expected.size + 1), &mut target)?;
        if found != (expected.size, expected.sha256.clone()) {
            return Err(broken(format!("{name} is not what was written.")));
        }
    }
    Ok(contents.library)
}

fn copy(from: &mut impl Read, to: &mut impl Write) -> Outcome<(u64, String)> {
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        let read = from.read(&mut buffer).map_err(|error| match error.kind() {
            // How a damaged entry shows itself.
            std::io::ErrorKind::InvalidData | std::io::ErrorKind::UnexpectedEof => broken(error),
            std::io::ErrorKind::Other => broken(error),
            _ => error.into(),
        })?;
        if read == 0 {
            to.flush()?;
            return Ok((size, format!("{:x}", hash.finalize())));
        }
        hash.update(&buffer[..read]);
        to.write_all(&buffer[..read])?;
        size += read as u64;
    }
}

fn open(path: &Path) -> Outcome<ZipArchive<BufReader<File>>> {
    ZipArchive::new(BufReader::new(File::open(path)?)).map_err(broken)
}

/// A name of one file in this very folder, on Windows too.
fn is_plain(name: &str) -> bool {
    !name.is_empty()
        && !name.ends_with(['.', ' '])
        && !name.starts_with('.')
        && !name
            .chars()
            .any(|c| c.is_control() || r#"/\:*?"<>|"#.contains(c))
}

fn broken(error: impl ToString) -> Failure {
    Failure::new("invalid_archive", error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("tsuzunowa-{name}-{}", std::process::id()));
            fs::create_dir_all(path.join("from/files")).unwrap();
            fs::create_dir_all(path.join("libraries")).unwrap();
            let db = rusqlite::Connection::open(path.join("from/library.db")).unwrap();
            db.execute_batch("create table t (a); insert into t values (42)")
                .unwrap();
            fs::write(path.join("from/files/a.txt"), "first").unwrap();
            fs::write(path.join("from/files/b.bin"), vec![9; 3_000_000]).unwrap();
            Self(path)
        }

        fn export(&self) -> Outcome<Vec<String>> {
            write(
                &self.0.join("from/library.db"),
                &self.0.join("from/files"),
                json!({ "id": "abc1", "name": "Notes" }),
                &self.0.join("out.zip"),
            )
        }

        fn restore(&self, replace: bool) -> Outcome<Json> {
            restore(&self.0.join("out.zip"), &self.0.join("libraries"), replace)
        }

        fn libraries(&self) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(self.0.join("libraries"))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }

        /// Writes a file by hand, the way someone with bad intent would.
        fn forge(&self, files: &[(&str, &str)], listed: &[&str]) {
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            let mut zip = ZipWriter::new(File::create(self.0.join("out.zip")).unwrap());
            for (name, text) in files {
                zip.start_file(*name, options).unwrap();
                zip.write_all(text.as_bytes()).unwrap();
            }
            let list: Vec<_> = listed
                .iter()
                .map(|name| json!({ "name": name, "size": 1, "sha256": "" }))
                .collect();
            zip.start_file(CONTENTS, options).unwrap();
            let contents = json!({ "format": FORMAT, "version": 1, "library": { "id": "abc1" }, "files": list });
            zip.write_all(contents.to_string().as_bytes()).unwrap();
            zip.finish().unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn brings_back_exactly_what_was_written() {
        let folder = Folder::new("round-trip");
        assert_eq!(folder.export().unwrap(), ["a.txt", "b.bin"]);
        assert!(!folder.0.join("out.zip.partial").exists());
        assert_eq!(folder.restore(false).unwrap()["name"], "Notes");

        let home = folder.0.join("libraries/abc1");
        for name in ["library.db", "files/a.txt", "files/b.bin"] {
            assert_eq!(
                fs::read(home.join(name)).unwrap(),
                fs::read(folder.0.join("from").join(name)).unwrap()
            );
        }
        let manifest: Json =
            serde_json::from_slice(&fs::read(home.join("library.json")).unwrap()).unwrap();
        assert_eq!(manifest, json!({ "id": "abc1", "name": "Notes" }));
    }

    #[test]
    fn leaves_a_library_alone_unless_told_to_replace_it() {
        let folder = Folder::new("replace");
        folder.export().unwrap();
        folder.restore(false).unwrap();
        fs::write(folder.0.join("libraries/abc1/files/a.txt"), "changed").unwrap();
        assert_eq!(folder.restore(false).unwrap_err().code, "already_exists");
        folder.restore(true).unwrap();
        let names = folder.libraries();
        assert_eq!(names.len(), 2);
        let aside = names
            .iter()
            .find(|name| name.contains(".replaced-"))
            .unwrap();
        let read = |name: &str| {
            fs::read_to_string(folder.0.join("libraries").join(name).join("files/a.txt")).unwrap()
        };
        assert_eq!(
            (read("abc1"), read(aside)),
            ("first".into(), "changed".into())
        );
    }

    #[test]
    fn refuses_a_damaged_or_cut_off_file_and_leaves_nothing_behind() {
        let folder = Folder::new("damage");
        folder.export().unwrap();
        let path = folder.0.join("out.zip");
        let good = fs::read(&path).unwrap();
        let mut changed = good.clone();
        let middle = good.len() / 2;
        changed[middle] ^= 1;
        for bad in [
            &changed[..],
            &good[..middle],
            &good[..good.len() - 1],
            b"text",
        ] {
            fs::write(&path, bad).unwrap();
            assert_eq!(folder.restore(false).unwrap_err().code, "invalid_archive");
            assert!(folder.libraries().is_empty());
        }
    }

    #[test]
    fn refuses_names_that_lead_out_of_the_library() {
        let folder = Folder::new("names");
        for name in [
            "files/../../evil.txt",
            "../evil.txt",
            "files/a\\..\\..\\evil.txt",
            "C:/evil.txt",
            "files/a.txt:stream",
            "files/sub/a.txt",
            "files/",
            "backups/a.db",
        ] {
            folder.forge(&[("library.db", "x"), (name, "x")], &["library.db", name]);
            assert_eq!(
                folder.restore(false).unwrap_err().code,
                "invalid_archive",
                "{name}"
            );
        }
        // In the file, but not in its list; and in its list twice.
        folder.forge(&[("library.db", "x"), ("files/a", "x")], &["library.db"]);
        assert_eq!(folder.restore(false).unwrap_err().code, "invalid_archive");
        folder.forge(
            &[("library.db", "x"), ("files/a", "x"), ("files/A", "x")],
            &["library.db", "files/a", "files/A"],
        );
        assert_eq!(folder.restore(false).unwrap_err().code, "invalid_archive");
        assert!(folder.libraries().is_empty());
        assert!(!folder.0.join("evil.txt").exists());
    }

    #[test]
    fn keeps_an_earlier_export_when_a_new_one_fails() {
        let folder = Folder::new("keep");
        folder.export().unwrap();
        let before = fs::read(folder.0.join("out.zip")).unwrap();
        fs::remove_file(folder.0.join("from/library.db")).unwrap();
        assert_eq!(folder.export().unwrap_err().code, "not_found");
        assert_eq!(fs::read(folder.0.join("out.zip")).unwrap(), before);
        assert!(!folder.0.join("out.zip.partial").exists());
    }

    #[test]
    fn keeps_and_removes_copies_and_nothing_else() {
        let folder = Folder::new("copies");
        let copies = folder.0.join("copies");
        let copy = |name: &str| {
            write_copy(
                &folder.0.join("from/library.db"),
                &folder.0.join("from/files"),
                json!({ "id": "abc1", "name": "Notes" }),
                &copies,
                name,
            )
        };
        // A folder that is gone, such as a drive that is not plugged in.
        assert_eq!(copy("a.zip").unwrap_err().code, "not_found");
        fs::create_dir(&copies).unwrap();
        copy("a.zip").unwrap();
        assert_eq!(copy("a.zip").unwrap_err().code, "already_exists");
        for name in ["../a.zip", "a.txt", "C:a.zip"] {
            assert_eq!(copy(name).unwrap_err().code, "refused", "{name}");
            assert_eq!(
                delete_copy(&copies, name, "abc1").unwrap_err().code,
                "refused"
            );
        }

        fs::write(copies.join("mine.zip"), "something else").unwrap();
        assert!(delete_copy(&copies, "mine.zip", "abc1").is_err());
        assert!(delete_copy(&copies, "a.zip", "other").is_err());
        fs::write(copies.join("b.zip.partial"), "cut off").unwrap();
        delete_copy(&copies, "b.zip", "abc1").unwrap();
        delete_copy(&copies, "a.zip", "abc1").unwrap();
        let left: Vec<_> = fs::read_dir(&copies)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["mine.zip"]);
    }

    /// Slow, and needs 9 GB for a moment: `cargo test --release -- --ignored`.
    #[test]
    #[ignore]
    fn carries_a_file_of_more_than_four_gigabytes() {
        let folder = Folder::new("large");
        let size = (4 << 30) + 12_345;
        File::create(folder.0.join("from/files/b.bin"))
            .unwrap()
            .set_len(size)
            .unwrap();
        folder.export().unwrap();
        folder.restore(false).unwrap();
        let restored = folder.0.join("libraries/abc1/files/b.bin");
        assert_eq!(fs::metadata(restored).unwrap().len(), size);
    }
}
