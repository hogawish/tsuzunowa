//! The servers a person added.
use std::fs;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::Url;

use super::files::{self, text};

/// Whether a server takes pages from a library, as far as it was seen here.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Receives {
    Yes,
    /// Its web app does not know about it.
    Outdated,
    /// It shows pages without keeping them on this device.
    OnDemand,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Server {
    pub id: String,
    pub origin: String,
    /// Not there until a person was signed in to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receives: Option<Receives>,
    /// Whether it takes a whole workspace as well.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub workspaces: bool,
}

impl Server {
    /// Why no page can be moved to it. A new one gets the chance to show it.
    pub fn refuses(&self) -> Option<Receives> {
        self.receives.filter(|receives| *receives != Receives::Yes)
    }

    /// The same for a whole workspace.
    pub fn refuses_workspace(&self) -> Option<Receives> {
        let is_older = self.receives == Some(Receives::Yes) && !self.workspaces;
        self.refuses().or(is_older.then_some(Receives::Outdated))
    }
}

/// The list is read, changed and written by more than one thread.
static CHANGING: Mutex<()> = Mutex::new(());

#[derive(Default, Deserialize, Serialize)]
struct List {
    servers: Vec<Server>,
    /// What a web view kept for these is deleted at the next start. It cannot
    /// be while the web view is still closing.
    #[serde(default)]
    removed: Vec<String>,
}

pub struct Servers {
    /// Holds the list, which the app for libraries reads as well.
    pub folder: PathBuf,
    /// Holds what the web views keep, in a folder for each server.
    pub data: PathBuf,
}

impl Servers {
    fn read(&self) -> Result<List, String> {
        match fs::read(self.folder.join("servers.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| format!("The list of servers cannot be read: {error}")),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(List::default()),
            Err(error) => Err(text(error)),
        }
    }

    fn write(&self, list: &List) -> Result<(), String> {
        fs::create_dir_all(&self.folder).map_err(text)?;
        let bytes = serde_json::to_vec_pretty(list).map_err(text)?;
        files::replace(&self.folder.join("servers.json"), &bytes)
    }

    pub fn all(&self) -> Result<Vec<Server>, String> {
        Ok(self.read()?.servers)
    }

    pub fn find(&self, id: &str) -> Result<Server, String> {
        let found = self.all()?.into_iter().find(|server| server.id == id);
        found.ok_or_else(|| "This server is not in the list.".into())
    }

    pub fn add(&self, address: &str) -> Result<Server, String> {
        let origin = origin(address)?;
        let _changing = CHANGING.lock().map_err(text)?;
        let mut list = self.read()?;
        if let Some(server) = list.servers.iter().find(|server| server.origin == origin) {
            return Ok(server.clone());
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(text)?;
        let server = Server {
            id: format!("{:x}", now.as_nanos()),
            origin,
            receives: None,
            workspaces: false,
        };
        list.servers.push(server.clone());
        self.write(&list)?;
        Ok(server)
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let _changing = CHANGING.lock().map_err(text)?;
        let server = self.find(id)?;
        let mut list = self.read()?;
        list.servers.retain(|other| other.id != id);
        list.removed.push(server.id);
        self.write(&list)
    }

    /// The app for libraries looks at this before it makes a page read-only.
    pub fn set_receives(
        &self,
        id: &str,
        receives: Option<Receives>,
        workspaces: bool,
    ) -> Result<(), String> {
        let _changing = CHANGING.lock().map_err(text)?;
        let mut list = self.read()?;
        let Some(server) = list.servers.iter_mut().find(|server| server.id == id) else {
            return Ok(());
        };
        if server.receives == receives && server.workspaces == workspaces {
            return Ok(());
        }
        server.receives = receives;
        server.workspaces = workspaces;
        self.write(&list)
    }

    /// Call it before any web view is open.
    pub fn delete_removed(&self) -> Result<(), String> {
        let mut list = self.read()?;
        let before = list.removed.len();
        list.removed.retain(|id| {
            let folder = self.data.join(id);
            // Only ids this app made. Anything else could name another folder.
            is_id(id) && folder.exists() && fs::remove_dir_all(folder).is_err()
        });
        if list.removed.len() == before {
            return Ok(());
        }
        self.write(&list)
    }
}

/// Lowercase letters and digits, so that it can be the name of a folder.
pub fn is_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

fn origin(address: &str) -> Result<String, String> {
    let address = address.trim();
    let whole = if address.contains("://") {
        address.to_string()
    } else {
        format!("https://{address}")
    };
    let url: Url = whole.parse().map_err(|_| "This is not an address.")?;
    let host = url.host_str().ok_or("This is not an address.")?;
    let is_here = host == "localhost"
        || host.ends_with(".localhost")
        || host == Ipv4Addr::LOCALHOST.to_string()
        || host == format!("[{}]", Ipv6Addr::LOCALHOST);
    if host == "tauri.localhost" || host == "ipc.localhost" {
        return Err("This is the address of the app itself.".into());
    }
    match url.scheme() {
        "https" => {}
        // Without encryption the web app cannot keep anything on this device,
        // except when the server runs on it.
        "http" if is_here => {}
        _ => return Err("The address has to start with https://.".into()),
    }
    Ok(url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trial(name: &str) -> Servers {
        let folder =
            std::env::temp_dir().join(format!("tsuzunowa-servers-{name}-{}", std::process::id()));
        Servers {
            data: folder.join("data"),
            folder,
        }
    }

    #[test]
    fn takes_only_addresses_that_work() {
        for (given, expected) in [
            ("notes.example.com", "https://notes.example.com"),
            (
                " https://Notes.example.com:8443/a/b?c ",
                "https://notes.example.com:8443",
            ),
            ("http://localhost:4000", "http://localhost:4000"),
            (
                "https://me:secret@notes.example.com",
                "https://notes.example.com",
            ),
        ] {
            assert_eq!(origin(given).unwrap(), expected);
        }
        for given in [
            "",
            "http://notes.example.com",
            "file:///C:/a",
            "javascript://a",
            "a b",
            "https://tauri.localhost",
        ] {
            assert!(origin(given).is_err(), "{given}");
        }
    }

    #[test]
    fn keeps_the_list_and_deletes_what_was_removed() {
        let servers = trial("list");
        let first = servers.add("a.example.com").unwrap();
        assert_eq!(servers.add("https://a.example.com/x").unwrap(), first);
        let second = servers.add("b.example.com").unwrap();
        for id in [&first.id, &second.id] {
            fs::create_dir_all(servers.data.join(id).join("x")).unwrap();
        }
        // Lists of an earlier version say nothing about it.
        let text = fs::read_to_string(servers.folder.join("servers.json")).unwrap();
        assert!(!text.contains("receives"));
        servers
            .set_receives(&first.id, Some(Receives::OnDemand), false)
            .unwrap();
        let text = fs::read_to_string(servers.folder.join("servers.json")).unwrap();
        assert!(text.contains(r#""receives": "on-demand""#));
        assert!(servers.find(&first.id).unwrap().refuses().is_some());
        servers
            .set_receives(&first.id, Some(Receives::Yes), false)
            .unwrap();
        let older = servers.find(&first.id).unwrap();
        assert!(older.refuses().is_none());
        assert_eq!(older.refuses_workspace(), Some(Receives::Outdated));
        servers
            .set_receives(&first.id, Some(Receives::Yes), true)
            .unwrap();
        let current = servers.find(&first.id).unwrap();
        assert_eq!(current.refuses_workspace(), None);
        assert_eq!(second.refuses_workspace(), None);
        servers.set_receives("gone", None, false).unwrap();
        servers.remove(&first.id).unwrap();
        assert!(servers.remove(&first.id).is_err());
        assert_eq!(servers.all().unwrap(), std::slice::from_ref(&second));
        servers.delete_removed().unwrap();
        assert!(!servers.data.join(&first.id).exists());
        assert!(servers.data.join(&second.id).exists());

        // A list that cannot be read is left alone.
        let path = servers.folder.join("servers.json");
        fs::write(&path, "{").unwrap();
        assert!(servers.add("c.example.com").is_err());
        assert!(servers.delete_removed().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{");
        fs::remove_dir_all(servers.folder).unwrap();
    }
}
