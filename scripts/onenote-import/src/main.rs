mod audit;
mod convert;

use anyhow::{Context, Result, bail, ensure};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

const INPUT_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const INPUT_ENTRIES: usize = 25_000;

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.as_slice() == [OsStr::new("--help")] {
        println!("Usage: tsuzunowa-onenote-import <OneDrive ZIP or notebook folder> <output.zip>");
        return Ok(());
    }
    let [input, output] = args.as_slice() else {
        bail!("Usage: tsuzunowa-onenote-import <OneDrive ZIP or notebook folder> <output.zip>");
    };
    let input = Path::new(input);
    let output = Path::new(output);
    ensure!(
        !output.exists(),
        "Output already exists: {}",
        output.display()
    );

    // A private staging directory keeps TOC traversal inside the chosen files.
    let staging = tempfile::tempdir()?;
    let mut remaining = INPUT_BYTES;
    let mut recycled = false;
    if input.is_dir() {
        let root = input.canonicalize()?;
        let label = input
            .file_name()
            .filter(|name| !name.is_empty())
            .unwrap_or(OsStr::new("OneNote"));
        stage_folder(
            &root,
            &staging.path().join(label),
            &mut remaining,
            &mut 0,
            &mut recycled,
            0,
        )?;
    } else {
        let file = File::open(input).context("Open OneDrive ZIP")?;
        ensure!(
            file.metadata()?.len() <= 576 * 1024 * 1024,
            "OneNote ZIP exceeds 576 MB"
        );
        stage_zip(file, staging.path(), &mut remaining, &mut recycled)?;
    }
    let mut notebooks = Vec::new();
    let staged = staging.path().canonicalize()?;
    find_notebooks(&staged, &mut notebooks)?;
    ensure!(
        !notebooks.is_empty(),
        "No OneNote notebook index (.onetoc2) was found"
    );

    let output_dir = output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temporary = NamedTempFile::new_in(output_dir)?;
    let mut archive = ZipWriter::new(temporary.as_file_mut());
    let manifest = convert::write_notebooks(&notebooks, &mut archive, &staged, input, recycled)?;
    let manifest = serde_json::to_vec(&manifest)?;
    ensure!(
        manifest.len() <= convert::MANIFEST_SIZE,
        "Transfer manifest exceeds Tsuzunowa's size limit"
    );
    archive.start_file("tsuzunowa.json", SimpleFileOptions::default())?;
    io::copy(&mut manifest.as_slice(), &mut archive)?;
    ensure!(
        archive.finish()?.metadata()?.len() <= 576 * 1024 * 1024,
        "Converted ZIP exceeds 576 MB"
    );
    temporary.persist_noclobber(output)?;
    println!("Ready for Import from Tsuzunowa: {}", output.display());
    Ok(())
}

fn extension_is(name: &OsStr, suffix: &str) -> bool {
    name.to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(suffix)
}

fn notebook_file(name: &OsStr) -> bool {
    extension_is(name, ".one") || extension_is(name, ".onetoc2")
}

fn recycle_bin(name: &OsStr) -> bool {
    name.eq_ignore_ascii_case("OneNote_RecycleBin")
}

fn copy_bounded(source: impl Read, destination: &Path, remaining: &mut u64) -> Result<()> {
    let mut file = File::create_new(destination)?;
    let copied = io::copy(&mut source.take(*remaining + 1), &mut file)?;
    ensure!(
        copied <= *remaining,
        "OneNote input exceeds the 4 GiB unpacked limit"
    );
    *remaining -= copied;
    Ok(())
}

fn stage_folder(
    input: &Path,
    output: &Path,
    remaining: &mut u64,
    entries: &mut usize,
    recycled: &mut bool,
    depth: usize,
) -> Result<()> {
    ensure!(depth < 64, "OneNote directory is nested too deeply");
    fs::create_dir(output)?;
    for entry in fs::read_dir(input)? {
        let entry = entry?;
        *entries += 1;
        ensure!(
            *entries <= INPUT_ENTRIES,
            "OneNote input has too many entries"
        );
        let name = entry.file_name();
        let kind = entry.file_type()?;
        if recycle_bin(&name) {
            *recycled = true;
            continue;
        }
        if kind.is_dir() || (kind.is_file() && notebook_file(&name)) {
            let source = entry.path().canonicalize()?;
            ensure!(
                source.parent() == Some(input),
                "A notebook entry points outside its folder"
            );
            let destination = output.join(name);
            if kind.is_dir() {
                stage_folder(
                    &source,
                    &destination,
                    remaining,
                    entries,
                    recycled,
                    depth + 1,
                )?;
            } else {
                copy_bounded(File::open(source)?, &destination, remaining)?;
            }
        }
    }
    Ok(())
}

fn zip_path(name: &str) -> Result<PathBuf> {
    let name = name.trim_end_matches('/');
    let mut path = PathBuf::new();
    for (depth, part) in name.split('/').enumerate() {
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        let device = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|number| {
                matches!(
                    number,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
        ensure!(
            depth < 64
                && !device
                && !part.is_empty()
                && !part.ends_with([' ', '.'])
                && !part
                    .chars()
                    .any(|ch| ch.is_control() || "\\:<>\"|?*".contains(ch)),
            "Invalid path in OneDrive ZIP: {name:?}"
        );
        path.push(part);
    }
    Ok(path)
}

fn stage_zip(source: File, root: &Path, remaining: &mut u64, recycled: &mut bool) -> Result<()> {
    let mut archive = ZipArchive::new(source)
        .context("Cannot read this OneDrive ZIP. It may be damaged or incomplete.")?;
    ensure!(
        archive.len() <= INPUT_ENTRIES,
        "OneDrive ZIP has too many entries"
    );
    let mut files = HashSet::new();
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .context("Cannot open this ZIP entry. Check for encryption or damage.")?;
        let path = zip_path(entry.name())?;
        if path.iter().any(recycle_bin) {
            *recycled = true;
            continue;
        }
        if !path.file_name().is_some_and(notebook_file) || entry.is_dir() {
            continue;
        }
        ensure!(
            !entry.is_symlink(),
            "OneDrive ZIP includes a notebook symlink"
        );
        ensure!(
            files.insert(path.to_string_lossy().to_lowercase()),
            "Duplicate notebook file in ZIP"
        );
        ensure!(
            entry.size() <= *remaining,
            "OneNote input exceeds the 4 GiB unpacked limit"
        );
        let destination = root.join(path);
        fs::create_dir_all(destination.parent().context("ZIP entry has no parent")?)?;
        copy_bounded(entry, &destination, remaining)?;
    }
    Ok(())
}

fn find_notebooks(directory: &Path, notebooks: &mut Vec<PathBuf>) -> Result<()> {
    let mut entries = fs::read_dir(directory)?.collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    let mut indexes = entries
        .iter()
        .filter(|entry| extension_is(&entry.file_name(), ".onetoc2") && entry.path().is_file());
    if let Some(index) = indexes.next() {
        notebooks.push(index.path());
        return Ok(()); // TOCs below it describe section groups, not separate notebooks.
    }
    for entry in entries {
        if entry.file_type()?.is_dir() {
            find_notebooks(&entry.path(), notebooks)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_paths_stay_inside_staging() {
        assert_eq!(
            zip_path("Notebook/セクション.one").unwrap(),
            PathBuf::from("Notebook").join("セクション.one")
        );
        for path in [
            "../outside.one",
            "/absolute.one",
            "C:/outside.one",
            "a\\outside.one",
            "a//b.one",
            "a/NUL.one",
            "a/COM¹.one",
            "a/remap.one:stream",
        ] {
            assert!(zip_path(path).is_err(), "accepted {path}");
        }
    }

    #[test]
    fn section_group_indexes_do_not_create_separate_notebooks() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("wrapper").join("notebook");
        let section = root.join("group");
        fs::create_dir_all(&section).unwrap();
        let root_index = root.join(".onetoc2");
        File::create(&root_index).unwrap();
        File::create(section.join("Open Notebook.onetoc2")).unwrap();
        let mut notebooks = Vec::new();
        find_notebooks(directory.path(), &mut notebooks).unwrap();
        assert_eq!(notebooks, [root_index]);
    }
}
