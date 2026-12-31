//! What a server said of its workspaces when it was open last, for the list.
//! It is text of others, so there is a limit to all of it.
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::files::{self, text};

const MOST: usize = 200;
const MOST_LETTERS: usize = 120;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    /// The person in it, which is what its address has.
    pub user_id: String,
    pub id: String,
    pub name: String,
    /// Only since the app was started. Nobody asks a server for it.
    #[serde(default, skip_deserializing)]
    pub unread: u32,
    #[serde(default, skip_deserializing)]
    pub has_unread: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Said {
    #[serde(default)]
    pub is_signed_in: bool,
    pub workspaces: Vec<Workspace>,
    /// Whether the person may create one there.
    pub can_create: bool,
    /// The person whose workspace is on the screen.
    #[serde(default, skip_deserializing)]
    pub open: Option<String>,
}

pub struct Known {
    path: PathBuf,
    said: Mutex<HashMap<String, Said>>,
}

fn is_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric())
}

/// Nothing that could change the direction of the text around it, or be a line
/// of its own.
fn plain(name: &str) -> String {
    let odd = |c: &char| {
        c.is_control()
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    name.chars()
        .filter(|c| !odd(c))
        .take(MOST_LETTERS)
        .collect::<String>()
        .trim()
        .to_string()
}

pub fn read(message: &Value) -> Said {
    let given = message["workspaces"].as_array();
    let workspaces = given.into_iter().flatten().take(MOST).filter_map(|item| {
        let id = |name: &str| item[name].as_str().filter(|id| is_id(id)).map(String::from);
        Some(Workspace {
            user_id: id("userId")?,
            id: id("id")?,
            name: plain(item["name"].as_str()?),
            unread: item["unread"].as_u64().unwrap_or(0).min(9999) as u32,
            has_unread: item["hasUnread"] == true,
        })
    });
    Said {
        is_signed_in: given.is_some(),
        workspaces: workspaces.collect(),
        can_create: message["canCreate"] == true,
        open: message["open"]
            .as_str()
            .filter(|id| is_id(id))
            .map(String::from),
    }
}

impl Known {
    pub fn new(path: PathBuf) -> Self {
        let said = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            said: Mutex::new(said),
        }
    }

    pub fn of(&self, server: &str) -> Option<Said> {
        self.said.lock().ok()?.get(server).cloned()
    }

    /// `None` forgets a server.
    pub fn set(&self, server: &str, said: Option<Said>) -> Result<(), String> {
        let mut all = self.said.lock().map_err(text)?;
        if all.get(server) == said.as_ref() {
            return Ok(());
        }
        let names = |said: Option<&Said>| {
            said.map(|said| {
                let names = said.workspaces.iter();
                let names = names.map(|w| (w.user_id.clone(), w.id.clone(), w.name.clone()));
                (
                    names.collect::<Vec<_>>(),
                    said.can_create,
                    said.is_signed_in,
                )
            })
        };
        let is_same = names(all.get(server)) == names(said.as_ref());
        match said {
            Some(said) => all.insert(server.into(), said),
            None => all.remove(server),
        };
        // What is unread changes all the time, and is not kept.
        if is_same {
            return Ok(());
        }
        let bytes = serde_json::to_vec(&*all).map_err(text)?;
        if let Some(folder) = self.path.parent() {
            fs::create_dir_all(folder).map_err(text)?;
        }
        files::replace(&self.path, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn takes_only_what_can_be_shown() {
        let many: Vec<_> = (0..1000)
            .map(|at| json!({ "userId": format!("u{at}"), "id": "w", "name": "a" }))
            .collect();
        assert_eq!(read(&json!({ "workspaces": many })).workspaces.len(), MOST);
        let said = read(&json!({
            "canCreate": "yes",
            "workspaces": [
                { "userId": "../x", "id": "w", "name": "a" },
                { "userId": "u", "id": "w", "name": 1 },
                { "userId": "u", "id": "w", "name": " a\n\u{202e}b<i>".to_string() + &"c".repeat(500),
                  "unread": 5, "hasUnread": true },
            ],
        }));
        assert!(!said.can_create);
        let [one] = said.workspaces.as_slice() else {
            panic!("{said:?}");
        };
        assert!(one.name.starts_with("ab<i>ccc"));
        assert!(one.name.len() <= MOST_LETTERS);
        assert_eq!((one.unread, one.has_unread), (5, true));
        assert_eq!(read(&json!({ "workspaces": null })), Said::default());
        assert!(read(&json!({ "workspaces": [] })).is_signed_in);
        assert_eq!(read(&json!(null)), Said::default());
    }

    #[test]
    fn keeps_the_names_but_not_what_is_unread() {
        let folder = std::env::temp_dir().join(format!("tsuzunowa-known-{}", std::process::id()));
        let path = folder.join("workspaces.json");
        let known = Known::new(path.clone());
        let said = read(&json!({ "canCreate": true, "workspaces": [
            { "userId": "u", "id": "w", "name": "a", "unread": 2, "hasUnread": true },
        ] }));
        known.set("s", Some(said)).unwrap();
        let found = Known::new(path.clone()).of("s").unwrap();
        assert!(found.can_create && found.is_signed_in);
        assert_eq!(
            (found.workspaces[0].unread, found.workspaces[0].has_unread),
            (0, false)
        );
        known.set("s", None).unwrap();
        assert_eq!(Known::new(path).of("s"), None);
        fs::remove_dir_all(folder).unwrap();
    }
}
