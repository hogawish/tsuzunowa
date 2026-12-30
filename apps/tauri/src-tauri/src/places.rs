use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use crate::failure::{Failure, Outcome};

/// The places the page may touch: the data folder of the app, the files a
/// person chose in a dialog, and the folders they chose for copies. The page shows content that others may have
/// written, so a path it sends is not taken at its word.
pub struct Places {
    root: PathBuf,
    chosen: Mutex<HashSet<PathBuf>>,
    /// The folders for copies, as a list. They stay chosen when the app is
    /// closed, so the list is kept where the page cannot write.
    folders: PathBuf,
    /// What a test answers the next dialog with.
    #[cfg(debug_assertions)]
    pub answer: Mutex<Option<PathBuf>>,
}

impl Places {
    pub fn new(root: PathBuf, settings: &Path) -> Self {
        Self {
            root,
            folders: settings.join("copy-folders.json"),
            chosen: Mutex::default(),
            #[cfg(debug_assertions)]
            answer: Mutex::default(),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn libraries(&self) -> PathBuf {
        self.root.join("libraries")
    }

    /// Something inside the data folder, and never the folder itself.
    pub fn inside(&self, path: &str) -> Outcome<PathBuf> {
        let path = PathBuf::from(path);
        let rest = path.strip_prefix(&self.root).map_err(|_| refused(&path))?;
        let mut parts = rest.components().peekable();
        // A colon would name another stream of a file.
        let plain = |part: Component| matches!(part, Component::Normal(name) if !name.to_string_lossy().contains(':'));
        if parts.peek().is_none() || !parts.all(plain) {
            return Err(refused(&path));
        }
        Ok(path)
    }

    pub fn choose(&self, path: PathBuf) {
        self.chosen.lock().unwrap().insert(path);
    }

    fn read_folders(&self) -> Vec<PathBuf> {
        std::fs::read(&self.folders)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn choose_folder(&self, path: PathBuf) -> Outcome<()> {
        let mut folders = self.read_folders();
        if !folders.contains(&path) {
            folders.push(path);
            let bytes = serde_json::to_vec(&folders).map_err(|e| Failure::new("io", e))?;
            if let Some(parent) = self.folders.parent() {
                std::fs::create_dir_all(parent)?;
            }
            crate::files::replace(&self.folders, &bytes)?;
        }
        Ok(())
    }

    /// A folder for copies, which a person must have chosen at some time.
    pub fn folder(&self, path: &str) -> Outcome<PathBuf> {
        let path = PathBuf::from(path);
        if self.read_folders().contains(&path) {
            Ok(path)
        } else {
            Err(refused(&path))
        }
    }

    /// A file outside the data folder, which a person must have chosen.
    pub fn chosen(&self, path: &str) -> Outcome<PathBuf> {
        let path = PathBuf::from(path);
        if self.chosen.lock().unwrap().contains(&path) {
            Ok(path)
        } else {
            Err(refused(&path))
        }
    }
}

fn refused(path: &Path) -> Failure {
    Failure::new(
        "refused",
        format!("{} is out of reach of the page.", path.display()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_page_inside_the_data_folder() {
        let root = std::env::temp_dir().join("data");
        let settings =
            std::env::temp_dir().join(format!("tsuzunowa-places-{}", std::process::id()));
        let places = Places::new(root.clone(), &settings);
        let ask = |rest: &str| places.inside(&format!("{}{rest}", root.display()));
        assert!(ask("\\libraries\\a\\library.db").is_ok());
        assert!(ask("/libraries/a/files/b.png").is_ok());
        for path in [
            "",
            "\\",
            "\\..\\other",
            "\\a\\..\\..\\b",
            "2\\a",
            "\\a.txt:b",
        ] {
            assert!(ask(path).is_err(), "{path}");
        }
        assert!(places.inside("C:\\Windows\\notepad.exe").is_err());
        assert!(places.inside("libraries\\a").is_err());

        let file = root.with_file_name("chosen.zip");
        assert!(places.chosen(file.to_str().unwrap()).is_err());
        places.choose(file.clone());
        assert!(places.chosen(file.to_str().unwrap()).is_ok());

        let folder = root.with_file_name("copies");
        let name = folder.to_str().unwrap();
        assert!(places.folder(name).is_err());
        places.choose_folder(folder.clone()).unwrap();
        // Still chosen the next time the app starts, and nothing around it is.
        let next = Places::new(root.clone(), &settings);
        assert!(next.folder(name).is_ok());
        assert!(
            next.folder(root.parent().unwrap().to_str().unwrap())
                .is_err()
        );
        assert!(next.folder(&format!("{name}\\a")).is_err());
        std::fs::remove_dir_all(settings).unwrap();
    }
}
