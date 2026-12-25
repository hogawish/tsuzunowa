use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use crate::failure::{Failure, Outcome};

/// The places the page may touch: the data folder of the app, and the files a
/// person chose in a dialog. The page shows content that others may have
/// written, so a path it sends is not taken at its word.
pub struct Places {
    root: PathBuf,
    chosen: Mutex<HashSet<PathBuf>>,
    /// What a test answers the next dialog with.
    #[cfg(debug_assertions)]
    pub answer: Mutex<Option<PathBuf>>,
}

impl Places {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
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
        let places = Places::new(root.clone());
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
    }
}
