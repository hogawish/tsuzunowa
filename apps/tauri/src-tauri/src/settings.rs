//! What belongs to this device and not to a workspace: where the window was,
//! and the colors that tell the two kinds of workspaces apart.
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};

use crate::failure::{Failure, Outcome};
use crate::files;

/// Red, green and blue.
pub type Color = [u8; 3];

pub struct Look {
    /// The background in a light and in a dark theme.
    pub device: [Color; 2],
    pub server: [Color; 2],
}

/// Each was checked for text that is white, or black in a dark theme. None is
/// orange, which marks a server for trials. The first one is the default.
const COLORS: [(&str, &str, Look); 4] = [
    (
        "teal-gray",
        "Teal and gray",
        Look {
            device: [[0x0f, 0x76, 0x6e], [0x2d, 0xd4, 0xbf]],
            server: [[0x47, 0x55, 0x69], [0x94, 0xa3, 0xb8]],
        },
    ),
    (
        "blue-brown",
        "Blue and brown",
        Look {
            device: [[0x1d, 0x4e, 0xd8], [0x60, 0xa5, 0xfa]],
            server: [[0x92, 0x40, 0x0e], [0xd6, 0xa9, 0x86]],
        },
    ),
    (
        "purple-green",
        "Purple and green",
        Look {
            device: [[0x6d, 0x28, 0xd9], [0xa7, 0x8b, 0xfa]],
            server: [[0x15, 0x80, 0x3d], [0x4a, 0xde, 0x80]],
        },
    ),
    (
        "black-gray",
        "Black and gray",
        Look {
            device: [[0x18, 0x18, 0x1b], [0xf4, 0xf4, 0xf5]],
            server: [[0x71, 0x71, 0x7a], [0xa1, 0xa1, 0xaa]],
        },
    ),
];

#[derive(Clone, Default, Deserialize, Serialize)]
struct Kept {
    /// The server that was open last. Without one it was this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    colors: Option<String>,
}

pub struct Settings {
    path: PathBuf,
    kept: Mutex<Kept>,
}

impl Settings {
    /// One that cannot be read is as good as none.
    pub fn new(folder: &Path) -> Self {
        let path = folder.join("window.json");
        let kept = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            kept: Mutex::new(kept),
        }
    }

    fn change(&self, change: impl FnOnce(&mut Kept)) -> Outcome<()> {
        let mut kept = self.kept.lock().unwrap();
        change(&mut kept);
        let bytes = serde_json::to_vec(&*kept).map_err(|error| Failure::new("io", error))?;
        files::write(&self.path, b"", true)?;
        files::replace(&self.path, &bytes)
    }

    pub fn server(&self) -> Option<String> {
        self.kept.lock().unwrap().server.clone()
    }

    pub fn set_server(&self, server: Option<&str>) {
        if self.server().as_deref() == server {
            return;
        }
        let kept = self.change(|kept| kept.server = server.map(String::from));
        if let Err(error) = kept {
            eprintln!("The place could not be kept: {}", error.message);
        }
    }

    fn chosen(&self) -> &'static (&'static str, &'static str, Look) {
        let kept = self.kept.lock().unwrap();
        COLORS
            .iter()
            .find(|(id, ..)| kept.colors.as_deref() == Some(id))
            .unwrap_or(&COLORS[0])
    }

    pub fn look(&self) -> &'static Look {
        &self.chosen().2
    }

    pub fn set_colors(&self, chosen: &str) -> Outcome<()> {
        if !COLORS.iter().any(|(id, ..)| *id == chosen) {
            return Err(Failure::new("refused", "There are no such colors."));
        }
        self.change(|kept| kept.colors = Some(chosen.into()))
    }

    /// For the pages of this app.
    pub fn colors(&self) -> Json {
        let hex = |colors: &[Color; 2]| colors.map(|[r, g, b]| format!("#{r:02x}{g:02x}{b:02x}"));
        let all = COLORS.iter().map(|(id, name, look)| {
            json!({
                "id": id,
                "name": name,
                "device": hex(&look.device),
                "server": hex(&look.server),
            })
        });
        json!({ "chosen": self.chosen().0, "all": all.collect::<Vec<_>>() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_what_was_chosen() {
        let folder =
            std::env::temp_dir().join(format!("tsuzunowa-settings-{}", std::process::id()));
        let settings = Settings::new(&folder);
        assert_eq!(settings.colors()["chosen"], "teal-gray");
        assert!(settings.set_colors("orange").is_err());
        settings.set_colors("black-gray").unwrap();
        settings.set_server(Some("a1"));
        let next = Settings::new(&folder);
        assert_eq!(next.colors()["chosen"], "black-gray");
        assert_eq!(next.server().as_deref(), Some("a1"));
        next.set_server(None);
        assert_eq!(Settings::new(&folder).server(), None);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn can_be_read_in_every_color() {
        let light = |color: Color| {
            let part = |c: u8| {
                let c = f64::from(c) / 255.0;
                if c <= 0.04045 {
                    c / 12.92
                } else {
                    ((c + 0.055) / 1.055).powf(2.4)
                }
            };
            0.2126 * part(color[0]) + 0.7152 * part(color[1]) + 0.0722 * part(color[2])
        };
        for (name, _, look) in COLORS {
            for [on_light, on_dark] in [look.device, look.server] {
                assert!(1.05 / (light(on_light) + 0.05) >= 4.5, "{name}");
                assert!((light(on_dark) + 0.05) / 0.05 >= 4.5, "{name}");
            }
        }
    }
}
