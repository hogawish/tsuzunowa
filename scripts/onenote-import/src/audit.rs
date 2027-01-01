use anyhow::{Result, ensure};
use onenote_parser::{
    FileSystem, Parser,
    fs::{FileSource, native_fs::NativeFs},
    section::SectionEntry,
};
use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use typed_path::{TypedPath, TypedPathBuf};

// The parser silently filters missing TOC targets and drops the reports of
// nested groups. Observe the resolved names while retaining its path checks.
#[derive(Default)]
pub struct Audit {
    targets: Mutex<BTreeSet<PathBuf>>,
}
#[derive(Clone, Copy)]
pub struct Observed<'a>(pub &'a Audit);
const FS: NativeFs = NativeFs {};
impl FileSystem for Observed<'_> {
    fn exists(&self, p: TypedPath) -> io::Result<bool> {
        self.0
            .targets
            .lock()
            .unwrap()
            .insert(PathBuf::from(p.to_string_lossy().as_ref()));
        FS.exists(p)
    }
    fn is_directory(&self, p: TypedPath) -> io::Result<bool> {
        FS.is_directory(p)
    }
    fn read_dir(&self, p: TypedPath) -> io::Result<Vec<TypedPathBuf>> {
        FS.read_dir(p)
    }
    fn canonicalize(&self, p: TypedPath) -> io::Result<TypedPathBuf> {
        FS.canonicalize(p)
    }
    fn read_file(&self, p: TypedPath) -> io::Result<Vec<u8>> {
        FS.read_file(p)
    }
    fn open_file(&self, p: TypedPath) -> io::Result<Arc<dyn FileSource>> {
        FS.open_file(p)
    }
    fn is_windows(&self) -> bool {
        FS.is_windows()
    }
    fn make_dir(&self, _: TypedPath) -> io::Result<()> {
        Err(io::ErrorKind::PermissionDenied.into())
    }
    fn write_file(&self, _: TypedPath, _: &[u8]) -> io::Result<()> {
        Err(io::ErrorKind::PermissionDenied.into())
    }
    fn stream_to_file(&self, _: TypedPath, _: &mut dyn io::Read) -> io::Result<()> {
        Err(io::ErrorKind::PermissionDenied.into())
    }
}

fn inventory(dir: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            inventory(&path, files)?
        } else {
            files.push(path);
        }
    }
    Ok(())
}
fn identities(entries: &[SectionEntry], out: &mut Vec<String>, notes: &mut Vec<String>) {
    for entry in entries {
        match entry {
            SectionEntry::SectionGroup(g) => identities(g.entries(), out, notes),
            SectionEntry::Section(s) => {
                out.push(s.file_identity().to_string());
                for w in s.report().warnings() {
                    notes.push(format!("{}.one: {}", s.display_name(), w.message()));
                }
            }
        }
    }
}
impl Audit {
    pub fn check(
        &self,
        root: &Path,
        books: &[onenote_parser::notebook::Notebook],
        indexes: &[PathBuf],
    ) -> Result<Vec<String>> {
        let mut notes = Vec::new();
        let mut imported = Vec::new();
        for book in books {
            identities(book.entries(), &mut imported, &mut notes);
            for w in book.report().warnings() {
                let message = w.message().replace(
                    &format!("{}{}", root.display(), std::path::MAIN_SEPARATOR),
                    "",
                );
                // The files themselves are compared below, and noted once.
                // This only adds the reason.
                if message.starts_with("failed to import section") {
                    eprintln!("{message}");
                } else {
                    notes.push(message);
                }
            }
        }
        let targets = self.targets.lock().unwrap();
        let mut files = Vec::new();
        inventory(root, &mut files)?;
        files.sort();
        let label = |p: &Path| p.strip_prefix(root).unwrap_or(p).display().to_string();
        let mut expected = Vec::new();
        for path in targets.iter() {
            if path.file_name().is_some_and(super::recycle_bin) {
                continue;
            }
            if !path.exists() {
                notes.push(format!("Missing from export: {}", label(path)));
            } else if path.is_dir()
                && !files.iter().any(|p| {
                    p.parent() == Some(path) && super::extension_is(p.as_os_str(), ".onetoc2")
                })
            {
                notes.push(format!("Missing section group index: {}", label(path)));
            }
        }
        for path in &files {
            if super::extension_is(path.as_os_str(), ".one") {
                if targets.contains(path) {
                    expected.push(path);
                } else {
                    notes.push(format!(
                        "Not included by the notebook index: {}",
                        label(path)
                    ));
                }
            } else if !indexes.contains(path) && !path.parent().is_some_and(|p| targets.contains(p))
            {
                notes.push(format!("Unreferenced index: {}", label(path)));
            }
        }
        // The display name can differ from the filename. Match identities
        // when a parse skipped a section, including inside a nested group.
        if expected.len() != imported.len() {
            for path in expected {
                if let Ok(s) = Parser::new()
                    .parse_section(TypedPathBuf::from(path.to_string_lossy().as_ref()).to_path())
                    && let Some(i) = imported
                        .iter()
                        .position(|id| id == &s.file_identity().to_string())
                {
                    imported.swap_remove(i);
                    continue;
                }
                notes.push(format!(
                    "Could not read section (damaged or encrypted): {}",
                    label(path)
                ));
            }
        }
        for note in &notes {
            eprintln!("{note}");
        }
        ensure!(
            books.iter().any(|b| has_section(b.entries())),
            "No readable OneNote sections. Check for missing, damaged, encrypted or unsupported files."
        );
        Ok(notes)
    }
}
fn has_section(entries: &[SectionEntry]) -> bool {
    entries.iter().any(|entry| match entry {
        SectionEntry::Section(_) => true,
        SectionEntry::SectionGroup(g) => has_section(g.entries()),
    })
}
