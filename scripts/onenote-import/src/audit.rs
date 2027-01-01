use anyhow::{Result, ensure};
use onenote_parser::{
    FileSystem, Parser,
    fs::{FileSource, native_fs::NativeFs},
    section::Section,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use typed_path::{TypedPath, TypedPathBuf};

// The parser silently filters missing TOC targets and drops the reports of
// nested groups. Observe the resolved names while retaining its path checks.
#[derive(Default)]
pub struct Audit {
    targets: Mutex<Vec<PathBuf>>,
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
            .push(PathBuf::from(p.to_string_lossy().as_ref()));
        // Probe the TOC only. Each file is opened once from the staged inventory.
        Ok(false)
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

pub enum Entry {
    Group(String, Vec<Entry>),
    Section(Box<Section>),
}

/// What the preview says about a notebook, under the heading of its code.
pub struct Note {
    pub code: &'static str,
    pub detail: String,
}

struct Reader<'a> {
    root: &'a Path,
    notes: Vec<Note>,
    consumed: BTreeSet<PathBuf>,
    sections: usize,
    recycled: bool,
}

fn label(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn index(p: &Path) -> bool {
    super::extension_is(p.as_os_str(), ".onetoc2")
}

fn has_index(dir: &Path) -> io::Result<bool> {
    for item in fs::read_dir(dir)? {
        if index(&item?.path()) {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Reader<'_> {
    fn note(&mut self, code: &'static str, detail: String) {
        eprintln!("{detail}");
        self.notes.push(Note { code, detail });
    }
    fn missing(&mut self, detail: String) {
        self.note("source-part-missing", detail);
    }
    fn relative(&self, path: &Path) -> String {
        if path == self.root {
            return "Notebook".into();
        }
        path.strip_prefix(self.root)
            .unwrap_or(path)
            .display()
            .to_string()
    }
    fn folder(&mut self, dir: &Path, inherited: bool, depth: usize) -> Result<Vec<Entry>> {
        ensure!(depth < 55, "OneNote section groups are nested too deeply");
        let entries = fs::read_dir(dir)?
            .map(|item| item.map(|e| e.path()))
            .collect::<io::Result<BTreeSet<_>>>()?;
        let indexes: Vec<_> = entries.iter().filter(|p| index(p) && p.is_file()).collect();
        let mut candidates = BTreeMap::new();
        for p in entries.iter().filter(|p| p.is_dir() || !index(p)) {
            candidates.insert(label(p), p);
        }
        let mut direct = inherited || indexes.len() > 1;
        let mut selected = Vec::new();
        let mut seen = BTreeSet::new();
        let mut readable = false;
        for path in &indexes {
            let audit = Audit::default();
            let parser = Parser::new_with_fs(Observed(&audit));
            let Ok(book) = parser
                .parse_notebook(TypedPathBuf::from(path.to_string_lossy().as_ref()).to_path())
            else {
                self.missing(format!(
                    "Could not read index (damaged, encrypted or unsupported): {}",
                    self.relative(path)
                ));
                continue;
            };
            readable = true;
            for warning in book.report().warnings() {
                self.missing(format!("{}: {}", self.relative(path), warning.message()));
            }
            for target in audit.targets.into_inner().unwrap() {
                if !seen.insert(target.clone()) {
                    continue;
                }
                let name = label(&target);
                if super::recycle_bin(name.as_ref()) {
                    self.recycled = true;
                    continue;
                }
                if index(&target)
                    && (name.eq_ignore_ascii_case(&label(path))
                        || label(path) == ".onetoc2"
                        || name.eq_ignore_ascii_case(&format!("{}.onetoc2", label(dir))))
                {
                    direct = true;
                    continue;
                }
                // Never open a path supplied by the TOC. Match a child of this directory.
                let matched = if target.parent() == Some(dir) {
                    candidates.remove(&name).or_else(|| {
                        let key = candidates
                            .keys()
                            .find(|k| k.eq_ignore_ascii_case(&name))?
                            .clone();
                        candidates.remove(&key)
                    })
                } else {
                    None
                };
                if let Some(p) = matched {
                    selected.push(p);
                } else {
                    self.missing(format!("Missing from export: {}", self.relative(&target)));
                }
            }
        }
        if depth == 0 && !readable {
            anyhow::bail!(
                "Could not read notebook index (damaged, encrypted or unsupported): {}",
                self.relative(dir)
            );
        }
        if indexes.is_empty() && !inherited {
            self.missing(format!(
                "Missing section group index: {}",
                self.relative(dir)
            ));
        }
        if direct && !candidates.is_empty() {
            // One entry has no order to lose.
            if selected.len() + candidates.len() > 1 {
                self.note(
                    "source-order-unknown",
                    format!(
                        "{}: OneNote order unavailable for unlisted entries. Used filename order.",
                        self.relative(dir)
                    ),
                );
            }
            for p in candidates.into_values() {
                if p.is_file() {
                    // It is imported, so this is not for the preview.
                    eprintln!(
                        "Not listed in the index; read directly: {}",
                        self.relative(p)
                    );
                }
                selected.push(p);
            }
        }
        let mut result = Vec::new();
        for path in selected {
            if path.is_dir() {
                let children = self.folder(path, direct, depth + 1)?;
                // A group of OneNote can be empty. A folder without an index is none.
                if !children.is_empty() || has_index(path)? {
                    result.push(Entry::Group(label(path), children));
                }
                continue;
            }
            self.consumed.insert(path.clone());
            let file = self.relative(path);
            match Parser::new()
                .parse_section(TypedPathBuf::from(path.to_string_lossy().as_ref()).to_path())
            {
                Ok(section) => {
                    for warning in section.report().warnings() {
                        self.missing(format!("{file}: {}", warning.message()));
                    }
                    self.sections += 1;
                    result.push(Entry::Section(Box::new(section)));
                }
                Err(_) => self.missing(format!(
                    "Could not read section (damaged or encrypted): {file}"
                )),
            }
        }
        Ok(result)
    }
    fn leftovers(&mut self, dir: &Path) -> Result<()> {
        for item in fs::read_dir(dir)? {
            let path = item?.path();
            if path.is_dir() {
                self.leftovers(&path)?;
            } else if !index(&path) && !self.consumed.contains(&path) {
                self.missing(format!(
                    "Not included by the notebook index: {}",
                    self.relative(&path)
                ));
            }
        }
        Ok(())
    }
}

pub fn read(
    root: &Path,
    paths: &[PathBuf],
    recycled: bool,
) -> Result<(Vec<Vec<Entry>>, Vec<Note>)> {
    let mut reader = Reader {
        root,
        notes: vec![],
        consumed: BTreeSet::new(),
        sections: 0,
        recycled,
    };
    let mut books = Vec::new();
    for path in paths {
        books.push(reader.folder(path.parent().unwrap(), false, 0)?);
    }
    reader.leftovers(root)?;
    if reader.recycled {
        reader.note(
            "source-deleted-omitted",
            "OneNote_RecycleBin: deleted sections were skipped.".into(),
        );
    }
    ensure!(
        reader.sections > 0,
        "No readable OneNote sections. Check for missing, damaged, encrypted or unsupported files."
    );
    Ok((books, reader.notes))
}
