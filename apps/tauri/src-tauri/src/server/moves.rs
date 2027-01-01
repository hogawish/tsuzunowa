//! Pages on their way from a library on this device to a server. The app for
//! libraries put them in a folder. See docs/tsuzunowa-handoff.md.
use std::fs;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use windows::Win32::System::SystemInformation::GetSystemTime;

use super::files::{self, text};
use super::servers::{Receives, is_id};

const MOST_BYTES: u64 = 8 * 1024 * 1024;
const MOST_PROGRESS: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
struct FileFacts {
    size: u64,
    sha256: String,
}

/// What `move.json` holds.
#[derive(Deserialize)]
struct PageFacts {
    format: String,
    version: u32,
    id: String,
    name: String,
    file: FileFacts,
}

/// What `workspace.json` holds. It is there before anything is moved.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceFacts {
    format: String,
    version: u32,
    id: String,
    name: String,
    source: String,
    nodes: u64,
    files: u64,
    file_bytes: u64,
}

pub struct Move {
    pub id: String,
    pub name: String,
    /// Not there while a workspace has not been written yet.
    file: Option<FileFacts>,
    workspace: Option<WorkspaceFacts>,
}

impl Move {
    pub fn is_workspace(&self) -> bool {
        self.workspace.is_some()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum End {
    Received,
    Cancelled,
}

impl End {
    fn name(self) -> &'static str {
        match self {
            End::Received => "received",
            End::Cancelled => "cancelled",
        }
    }
}

pub enum Answer {
    Value(Value),
    Bytes(Vec<u8>),
}

pub struct Moves {
    pub folder: PathBuf,
}

impl Moves {
    fn place(&self, id: &str) -> Result<PathBuf, String> {
        if !is_id(id) {
            return Err("There is no such move.".into());
        }
        Ok(self.folder.join(id))
    }

    fn facts<T: DeserializeOwned>(&self, id: &str, name: &str) -> Result<Option<T>, String> {
        let bytes = match fs::read(self.place(id)?.join(name)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(text(error)),
        };
        let facts: Value = serde_json::from_slice(&bytes).map_err(text)?;
        if facts["version"] != 1 {
            return Err("Update Tsuzunowa to go on with this move.".into());
        }
        serde_json::from_value(facts).map(Some).map_err(text)
    }

    pub fn read(&self, id: &str) -> Result<Move, String> {
        let pages: Option<PageFacts> = self.facts(id, "move.json")?;
        let workspace: Option<WorkspaceFacts> = self.facts(id, "workspace.json")?;
        let is_right = |format: &str, expected: &str, version: u32, own: &str| {
            format == expected && version == 1 && own == id
        };
        if pages
            .as_ref()
            .is_some_and(|m| !is_right(&m.format, "tsuzunowa-move", m.version, &m.id))
            || workspace
                .as_ref()
                .is_some_and(|w| !is_right(&w.format, "tsuzunowa-move-workspace", w.version, &w.id))
        {
            return Err("There is no such move.".into());
        }
        let name = match (&workspace, &pages) {
            (Some(found), _) => found.name.clone(),
            (None, Some(found)) => found.name.clone(),
            (None, None) => return Err("This is no longer waiting to be moved.".into()),
        };
        Ok(Move {
            id: id.into(),
            name,
            file: pages.map(|found| found.file),
            workspace,
        })
    }

    fn has(&self, id: &str, name: &str) -> bool {
        self.place(id).is_ok_and(|place| place.join(name).exists())
    }

    /// Whether some of it may be on the server.
    pub fn is_begun(&self, id: &str) -> bool {
        self.has(id, "progress.json")
    }

    /// Whether a person may still pick another server. Pages are written for
    /// the one that was picked, and a workspace not before it is begun.
    pub fn is_open_to_all(&self, found: &Move) -> bool {
        found.is_workspace() && !self.is_begun(&found.id)
    }

    pub fn end(&self, id: &str) -> Result<Option<End>, String> {
        let bytes = match fs::read(self.place(id)?.join("result.json")) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(text(error)),
        };
        let result: Value = serde_json::from_slice(&bytes).map_err(text)?;
        match result["result"].as_str() {
            Some("received") => Ok(Some(End::Received)),
            Some("cancelled") => Ok(Some(End::Cancelled)),
            _ => Err("The result of this move cannot be read.".into()),
        }
    }

    /// The server a person chose for it.
    pub fn target(&self, id: &str) -> Result<Option<String>, String> {
        let bytes = match fs::read(self.place(id)?.join("target.json")) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(text(error)),
        };
        let target: Value = serde_json::from_slice(&bytes).map_err(text)?;
        let origin = target["origin"].as_str();
        Ok(Some(origin.ok_or("The server cannot be read.")?.into()))
    }

    /// Once chosen, it stays, unless nothing depends on it yet.
    pub fn choose(&self, id: &str, origin: &str) -> Result<(), String> {
        let found = self.read(id)?;
        if self.end(id)?.is_some() {
            return Err("This is no longer waiting to be moved.".into());
        }
        let bytes = json!({ "origin": origin }).to_string();
        let path = self.place(id)?.join("target.json");
        if self.is_open_to_all(&found) {
            return files::replace(&path, bytes.as_bytes());
        }
        files::write_once(&path, bytes.as_bytes()).map(|_| ())
    }

    fn ids(&self) -> Vec<String> {
        let entries = fs::read_dir(&self.folder).into_iter().flatten().flatten();
        entries
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|id| is_id(id))
            .collect()
    }

    /// Pages for which no server was chosen yet. A workspace is not among them:
    /// a person who asks for nothing has left it as it is.
    pub fn without_target(&self) -> Vec<Move> {
        let waits = |id: &String| self.end(id) == Ok(None) && self.target(id) == Ok(None);
        let ids = self.ids().into_iter().filter(waits);
        ids.filter_map(|id| self.read(&id).ok())
            .filter(|found| !found.is_workspace())
            .collect()
    }

    /// Whether a server has something left to do after the end: to remove what
    /// was cancelled, or to open a workspace that is there as a whole.
    fn is_left(&self, id: &str, end: End) -> bool {
        match end {
            End::Cancelled => self.is_begun(id),
            End::Received => self.has(id, "workspace.json") && !self.has(id, "opened.json"),
        }
    }

    /// The server that has something left to do for one that has ended.
    pub fn left_at(&self, id: &str) -> Result<Option<String>, String> {
        match self.end(id)? {
            Some(end) if self.is_left(id, end) => self.target(id),
            _ => Ok(None),
        }
    }

    /// Those a server still has to do something for.
    pub fn for_server(&self, origin: &str) -> Vec<Move> {
        let is_open = |id: &String| {
            self.target(id).ok().flatten().as_deref() == Some(origin)
                && match self.end(id) {
                    Ok(None) => true,
                    Ok(Some(end)) => self.is_left(id, end),
                    Err(_) => false,
                }
        };
        let ids = self.ids().into_iter().filter(is_open);
        ids.filter_map(|id| self.read(&id).ok()).collect()
    }

    fn write_end(&self, id: &str, end: End, mut more: Map<String, Value>) -> Result<End, String> {
        for (name, value) in [
            ("format", json!("tsuzunowa-move-result")),
            ("version", json!(1)),
            ("id", json!(id)),
            ("result", json!(end.name())),
            ("at", json!(now())),
        ] {
            more.insert(name.into(), value);
        }
        let bytes = serde_json::to_vec(&more).map_err(text)?;
        if files::write_once(&self.place(id)?.join("result.json"), &bytes)? {
            return Ok(end);
        }
        self.end(id)?.ok_or_else(|| "There is no result.".into())
    }

    /// Gives back what the server cannot take, unless some of it may be there.
    pub fn refuse(&self, id: &str, reason: Receives) -> Result<bool, String> {
        self.read(id)?;
        if self.is_begun(id) {
            return Ok(false);
        }
        let mut more = Map::new();
        more.insert("reason".into(), json!(reason));
        Ok(self.end(id)?.is_none() && self.write_end(id, End::Cancelled, more)? == End::Cancelled)
    }

    pub fn cancel(&self, id: &str) -> Result<End, String> {
        self.read(id)?;
        self.write_end(id, End::Cancelled, Map::new())
    }

    fn finish(&self, id: &str, origin: &str, received: &Value) -> Result<End, String> {
        let sha256 = &received["sha256"];
        if !self
            .read(id)?
            .file
            .is_some_and(|file| *sha256 == file.sha256)
        {
            return Err("Another file was received.".into());
        }
        let workspace = &received["workspaceId"];
        let nodes = received["nodes"].as_object();
        if !workspace.as_str().is_some_and(is_node_id)
            || !nodes.is_some_and(|nodes| {
                nodes
                    .iter()
                    .all(|(from, to)| is_node_id(from) && to.as_str().is_some_and(is_node_id))
            })
        {
            return Err("It is not said where the pages are.".into());
        }
        let mut more = Map::new();
        more.insert("sha256".into(), sha256.clone());
        more.insert("origin".into(), json!(origin));
        more.insert("workspaceId".into(), workspace.clone());
        more.insert("nodes".into(), received["nodes"].clone());
        self.write_end(id, End::Received, more)
    }

    fn write_progress(&self, id: &str, progress: &str) -> Result<(), String> {
        let ended = || match self.end(id)? {
            Some(_) => Err("This move has ended.".to_string()),
            None => Ok(()),
        };
        if progress.len() > MOST_PROGRESS {
            return Err("This is too much to keep.".into());
        }
        ended()?;
        files::replace(&self.place(id)?.join("progress.json"), progress.as_bytes())?;
        // The app for libraries writes that it was cancelled, and then deletes
        // the folder if there is no progress. So whoever is second notices.
        ended()?;
        self.read(id).map(|_| ())
    }

    /// Tells the library to make a workspace read-only and to write its file.
    fn prepare(&self, id: &str) -> Result<(), String> {
        if !self.read(id)?.is_workspace() {
            return Err("This is not a workspace.".into());
        }
        if self.end(id)?.is_some() {
            return Err("This move has ended.".into());
        }
        if !self.is_begun(id) {
            return Err("It is not noted where it goes.".into());
        }
        self.mark(id, "start.json")
    }

    /// The workspace of the server can be used, and nothing is left to do.
    fn opened(&self, id: &str) -> Result<(), String> {
        if !self.read(id)?.is_workspace() || self.end(id)? != Some(End::Received) {
            return Err("This workspace has not arrived.".into());
        }
        self.mark(id, "opened.json")
    }

    fn mark(&self, id: &str, name: &str) -> Result<(), String> {
        let bytes = json!({ "at": now() }).to_string();
        files::write_once(&self.place(id)?.join(name), bytes.as_bytes()).map(|_| ())
    }

    fn describe(&self, found: &Move) -> Option<Value> {
        let workspace = found.workspace.as_ref()?;
        let state = match (self.end(&found.id).ok()?, &found.file) {
            (Some(end), _) => end.name(),
            (None, Some(_)) => "ready",
            (None, None) if self.has(&found.id, "start.json") => "preparing",
            (None, None) => "asking",
        };
        let file = found.file.as_ref().filter(|_| state == "ready");
        Some(json!({
            "id": found.id,
            "name": found.name,
            "source": workspace.source,
            "nodes": workspace.nodes,
            "files": workspace.files,
            "fileBytes": workspace.file_bytes,
            "state": state,
            "file": file.map(|file| json!({ "size": file.size, "sha256": file.sha256 })),
        }))
    }

    /// Does what the page of a server asks for. It reaches only moves to it.
    pub fn answer(&self, origin: &str, asked: &Value) -> Result<Answer, String> {
        let op = asked["op"].as_str().unwrap_or_default();
        if op == "list" {
            let moves = self.for_server(origin).into_iter();
            // A page that knows nothing of workspaces must not take one for pages.
            let moves = moves.filter(|found| !found.is_workspace());
            let moves = moves.filter_map(|found| {
                let file = found.file?;
                Some(json!({
                    "id": found.id,
                    "name": found.name,
                    "size": file.size,
                    "sha256": file.sha256,
                }))
            });
            return Ok(Answer::Value(moves.collect()));
        }
        if op == "listWorkspaces" {
            let moves = self.for_server(origin);
            let found = moves.iter().filter_map(|found| self.describe(found));
            return Ok(Answer::Value(found.collect()));
        }
        let id = asked["id"].as_str().unwrap_or_default();
        // The library deletes the folder of one it cancelled.
        if op == "isCancelled" && !self.place(id)?.exists() {
            return Ok(Answer::Value(json!(true)));
        }
        if self.target(id)?.as_deref() != Some(origin) {
            return Err("There is no such move.".into());
        }
        let place = self.place(id)?;
        let value = match op {
            "readFile" => return read_part(&place.join("pages.zip"), asked).map(Answer::Bytes),
            "readProgress" => match fs::read_to_string(place.join("progress.json")) {
                Ok(progress) => json!(progress),
                Err(error) if error.kind() == ErrorKind::NotFound => Value::Null,
                Err(error) => return Err(text(error)),
            },
            "writeProgress" => {
                self.write_progress(id, asked["text"].as_str().ok_or("There is no text.")?)?;
                Value::Null
            }
            "isCancelled" => json!(self.end(id)? == Some(End::Cancelled)),
            "finish" => json!(self.finish(id, origin, &asked["received"])?.name()),
            "cancel" => json!(self.cancel(id)?.name()),
            "prepare" => {
                self.prepare(id)?;
                Value::Null
            }
            "opened" => {
                self.opened(id)?;
                Value::Null
            }
            "clean" => {
                if self.end(id)? != Some(End::Cancelled) {
                    return Err("This move was not cancelled.".into());
                }
                fs::remove_dir_all(place).map_err(text)?;
                Value::Null
            }
            _ => return Err("There is no such request.".into()),
        };
        Ok(Answer::Value(value))
    }
}

/// What the library takes for one. It puts them into links.
fn is_node_id(id: &str) -> bool {
    let is_plain = |c: u8| c.is_ascii_alphanumeric() || c == b'-' || c == b'_';
    (1..=64).contains(&id.len()) && id.bytes().all(is_plain)
}

pub(crate) fn read_part(path: &Path, asked: &Value) -> Result<Vec<u8>, String> {
    let offset = asked["offset"].as_u64().ok_or("There is no offset.")?;
    let length = asked["length"].as_u64().ok_or("There is no length.")?;
    if length > MOST_BYTES {
        return Err("This is too much at once.".into());
    }
    let mut file = fs::File::open(path).map_err(text)?;
    file.seek(SeekFrom::Start(offset)).map_err(text)?;
    let mut bytes = Vec::new();
    file.take(length).read_to_end(&mut bytes).map_err(text)?;
    Ok(bytes)
}

fn now() -> String {
    let t = unsafe { GetSystemTime() };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: &str = "https://a.example.com";

    fn trial(name: &str) -> Moves {
        let folder =
            std::env::temp_dir().join(format!("tsuzunowa-moves-{name}-{}", std::process::id()));
        let place = folder.join("one");
        fs::create_dir_all(&place).unwrap();
        fs::write(place.join("pages.zip"), b"0123456789").unwrap();
        let facts = json!({
            "format": "tsuzunowa-move", "version": 1, "id": "one", "name": "Plan",
            "file": { "size": 10, "sha256": "aa" },
        });
        fs::write(place.join("move.json"), facts.to_string()).unwrap();
        Moves { folder }
    }

    fn ask(moves: &Moves, asked: Value) -> Result<Value, String> {
        moves.answer(HERE, &asked).map(|answer| match answer {
            Answer::Value(value) => value,
            Answer::Bytes(bytes) => json!(String::from_utf8(bytes).unwrap()),
        })
    }

    #[test]
    fn gives_a_move_to_its_server_only() {
        let moves = trial("server");
        assert_eq!(moves.without_target().len(), 1);
        assert!(
            ask(
                &moves,
                json!({ "op": "readFile", "id": "one", "offset": 0, "length": 1 })
            )
            .is_err()
        );
        moves.choose("one", HERE).unwrap();
        moves.choose("one", "https://b.example.com").unwrap();
        assert_eq!(moves.target("one").unwrap().unwrap(), HERE);
        assert!(moves.without_target().is_empty());
        assert_eq!(
            ask(&moves, json!({ "op": "list" })).unwrap()[0]["name"],
            "Plan"
        );
        let part = json!({ "op": "readFile", "id": "one", "offset": 8, "length": 5 });
        assert_eq!(ask(&moves, part.clone()).unwrap(), "89");
        assert!(moves.answer("https://b.example.com", &part).is_err());
        assert!(moves.for_server("https://b.example.com").is_empty());
        for id in ["", "../one", "ONE", "two"] {
            assert!(ask(&moves, json!({ "op": "cancel", "id": id })).is_err());
        }
        fs::remove_dir_all(moves.folder).unwrap();
    }

    #[test]
    fn keeps_the_first_result() {
        let moves = trial("finish");
        moves.choose("one", HERE).unwrap();
        let finish = |sha: &str, to: &str| {
            json!({ "op": "finish", "id": "one", "received":
                { "sha256": sha, "workspaceId": "w1", "nodes": { "n1": to } } })
        };
        assert!(ask(&moves, finish("bb", "m1")).is_err());
        assert!(ask(&moves, finish("aa", "../m")).is_err());
        assert!(ask(&moves, json!({ "op": "clean", "id": "one" })).is_err());
        assert_eq!(ask(&moves, finish("aa", "m1")).unwrap(), "received");
        assert_eq!(
            ask(&moves, json!({ "op": "cancel", "id": "one" })).unwrap(),
            "received"
        );
        assert!(ask(&moves, json!({ "op": "clean", "id": "one" })).is_err());
        assert!(
            ask(&moves, json!({ "op": "list" }))
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty()
        );
        let result = fs::read(moves.folder.join("one/result.json")).unwrap();
        let result: Value = serde_json::from_slice(&result).unwrap();
        assert_eq!(result["origin"], HERE);
        assert_eq!(result["nodes"]["n1"], "m1");
        assert_eq!(result["at"].as_str().unwrap().len(), 24);
        fs::remove_dir_all(moves.folder).unwrap();
    }

    #[test]
    fn cleans_up_what_was_cancelled() {
        let moves = trial("cancel");
        moves.choose("one", HERE).unwrap();
        let write = json!({ "op": "writeProgress", "id": "one", "text": "{}" });
        ask(&moves, write.clone()).unwrap();
        assert_eq!(
            ask(&moves, json!({ "op": "readProgress", "id": "one" })).unwrap(),
            "{}"
        );
        assert_eq!(
            ask(&moves, json!({ "op": "isCancelled", "id": "one" })).unwrap(),
            false
        );
        assert_eq!(moves.cancel("one").unwrap(), End::Cancelled);
        assert_eq!(
            ask(&moves, json!({ "op": "isCancelled", "id": "one" })).unwrap(),
            true
        );
        assert!(ask(&moves, write.clone()).is_err());
        // The library deletes the file, and the server still has to clean up.
        fs::remove_file(moves.folder.join("one/pages.zip")).unwrap();
        assert_eq!(moves.for_server(HERE).len(), 1);
        ask(&moves, json!({ "op": "clean", "id": "one" })).unwrap();
        assert!(!moves.folder.join("one").exists());

        assert_eq!(
            ask(&moves, json!({ "op": "isCancelled", "id": "one" })).unwrap(),
            true
        );

        // Nothing makes the folder again.
        assert!(ask(&moves, write).is_err());
        assert!(moves.choose("one", HERE).is_err());
        assert!(!moves.folder.join("one").exists());
        fs::remove_dir_all(moves.folder).unwrap();
    }

    #[test]
    fn gives_back_what_a_server_cannot_take() {
        let moves = trial("refuse");
        moves.choose("one", HERE).unwrap();
        let progress = moves.folder.join("one/progress.json");
        fs::write(&progress, "{}").unwrap();
        assert!(!moves.refuse("one", Receives::Outdated).unwrap());
        assert_eq!(moves.end("one"), Ok(None));
        fs::remove_file(progress).unwrap();
        assert!(moves.refuse("one", Receives::Outdated).unwrap());
        assert_eq!(moves.left_at("one"), Ok(None));
        fs::write(moves.folder.join("one/progress.json"), "{}").unwrap();
        assert_eq!(moves.left_at("one"), Ok(Some(HERE.into())));
        let result = fs::read_to_string(moves.folder.join("one/result.json")).unwrap();
        let result: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(result["result"], "cancelled");
        assert_eq!(result["reason"], "outdated");
        assert!(!moves.refuse("one", Receives::OnDemand).unwrap());
        fs::remove_dir_all(moves.folder).unwrap();
    }

    #[test]
    fn moves_a_workspace_in_the_order_that_was_agreed() {
        let moves = trial("workspace");
        let place = moves.folder.join("one");
        let written = fs::read(place.join("move.json")).unwrap();
        fs::remove_file(place.join("move.json")).unwrap();
        let facts = json!({
            "format": "tsuzunowa-move-workspace", "version": 1, "id": "one",
            "source": "lib", "name": "Notes", "nodes": 4, "files": 2, "fileBytes": 9,
        });
        fs::write(place.join("workspace.json"), facts.to_string()).unwrap();
        let state = || ask(&moves, json!({ "op": "listWorkspaces" })).unwrap()[0].clone();
        let say = |op: &str| ask(&moves, json!({ "op": op, "id": "one" }));

        // Nobody is asked about it again, and another server can be picked.
        assert!(moves.without_target().is_empty());
        moves.choose("one", "https://b.example.com").unwrap();
        moves.choose("one", HERE).unwrap();
        assert_eq!(state()["state"], "asking");
        assert_eq!(state()["source"], "lib");
        assert_eq!(state()["fileBytes"], 9);
        assert_eq!(ask(&moves, json!({ "op": "list" })).unwrap(), json!([]));

        assert!(say("prepare").is_err());
        let write = json!({ "op": "writeProgress", "id": "one", "text": "{}" });
        ask(&moves, write).unwrap();
        moves.choose("one", "https://b.example.com").unwrap();
        assert_eq!(moves.target("one").unwrap().unwrap(), HERE);
        say("prepare").unwrap();
        say("prepare").unwrap();
        assert_eq!(state()["state"], "preparing");
        assert_eq!(state()["file"], Value::Null);
        let finish = json!({ "op": "finish", "id": "one", "received":
            { "sha256": "aa", "workspaceId": "w1", "nodes": { "n1": "m1" } } });
        assert!(ask(&moves, finish.clone()).is_err());

        fs::write(place.join("move.json"), written).unwrap();
        assert_eq!(state()["state"], "ready");
        assert_eq!(state()["file"]["size"], 10);
        assert!(say("opened").is_err());
        assert_eq!(ask(&moves, finish).unwrap(), "received");
        assert_eq!(state()["state"], "received");
        assert_eq!(moves.left_at("one"), Ok(Some(HERE.into())));
        assert!(say("prepare").is_err());
        say("opened").unwrap();
        assert!(moves.for_server(HERE).is_empty());
        assert_eq!(moves.left_at("one"), Ok(None));
        fs::remove_dir_all(moves.folder).unwrap();
    }

    #[test]
    fn leaves_a_newer_format_alone() {
        let moves = trial("version");
        let path = moves.folder.join("one/move.json");
        fs::write(path, r#"{ "version": 2 }"#).unwrap();
        assert!(moves.choose("one", HERE).unwrap_err().contains("Update"));
        assert!(moves.cancel("one").is_err());
        assert!(moves.without_target().is_empty());
        fs::remove_dir_all(moves.folder).unwrap();
    }
}
