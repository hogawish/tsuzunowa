use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::types::{Value as Sql, ValueRef};
use rusqlite::{Connection, OpenFlags, params_from_iter};
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};

use crate::failure::{Failure, Outcome};

/// The databases the page has open. Each is one connection, so statements that
/// arrive one after another belong to the same transaction.
#[derive(Default)]
pub struct Databases {
    state: Mutex<Open>,
}

#[derive(Default)]
struct Open {
    last: u32,
    connections: HashMap<u32, Arc<Mutex<Connection>>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    /// Empty for a statement that does not return rows.
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Json>>,
    pub changes: u64,
    pub last_insert_rowid: i64,
}

impl Databases {
    /// `None` opens a database in memory.
    pub fn open(&self, path: Option<&Path>, readonly: bool) -> Outcome<u32> {
        let connection = match path {
            None => Connection::open_in_memory()?,
            Some(path) if readonly => {
                Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
            }
            Some(path) => {
                if let Some(folder) = path.parent() {
                    std::fs::create_dir_all(folder)?;
                }
                Connection::open(path)?
            }
        };
        // Only another copy of the app could hold a lock, and it keeps it.
        connection.busy_timeout(Duration::from_millis(500))?;
        connection.set_prepared_statement_cache_capacity(200);
        if path.is_some() && !readonly {
            connection.pragma_update(None, "journal_mode", "wal")?;
        }

        let mut open = self.state.lock().unwrap();
        open.last += 1;
        let id = open.last;
        open.connections
            .insert(id, Arc::new(Mutex::new(connection)));
        Ok(id)
    }

    pub fn query(&self, id: u32, sql: &str, params: Vec<Param>) -> Outcome<Answer> {
        let connection = self
            .state
            .lock()
            .unwrap()
            .connections
            .get(&id)
            .cloned()
            .ok_or_else(|| Failure::new("closed", "This database is not open."))?;
        let connection = connection.lock().unwrap();

        let params = params_from_iter(params.into_iter().map(|Param(value)| value));
        let mut statement = connection.prepare_cached(sql)?;
        let columns: Vec<String> = statement.column_names().map(String::from).collect();
        let before = connection.total_changes();
        let mut rows = Vec::new();
        if columns.is_empty() {
            statement.execute(params)?;
        } else {
            let mut found = statement.query(params)?;
            while let Some(row) = found.next()? {
                rows.push(
                    (0..columns.len())
                        .map(|column| row.get_ref(column).map(to_json))
                        .collect::<Result<_, _>>()?,
                );
            }
        }
        Ok(Answer {
            columns,
            rows,
            changes: connection.total_changes() - before,
            last_insert_rowid: connection.last_insert_rowid(),
        })
    }

    pub fn close(&self, id: u32) {
        self.state.lock().unwrap().connections.remove(&id);
    }

    /// A page that was reloaded has forgotten what it opened. Closing undoes
    /// the transaction it was in the middle of.
    pub fn close_all(&self) {
        self.state.lock().unwrap().connections.clear();
    }
}

/// Bytes travel as `{ "$bytes": "<base64>" }`; everything else as it is.
fn to_json(value: ValueRef) -> Json {
    match value {
        ValueRef::Null => Json::Null,
        ValueRef::Integer(value) => value.into(),
        ValueRef::Real(value) => value.into(),
        ValueRef::Text(value) => String::from_utf8_lossy(value).into(),
        ValueRef::Blob(value) => json!({ "$bytes": STANDARD.encode(value) }),
    }
}

#[derive(Debug, Deserialize)]
#[serde(try_from = "Json")]
pub struct Param(Sql);

impl TryFrom<Json> for Param {
    type Error = String;

    fn try_from(value: Json) -> Result<Self, String> {
        Ok(Self(match value {
            Json::Null => Sql::Null,
            Json::Bool(value) => Sql::Integer(value.into()),
            Json::String(value) => Sql::Text(value),
            Json::Number(value) => match value.as_i64() {
                Some(value) => Sql::Integer(value),
                None => Sql::Real(value.as_f64().ok_or("This number is out of range.")?),
            },
            Json::Object(value) => match value.get("$bytes") {
                Some(Json::String(text)) if value.len() == 1 => {
                    Sql::Blob(STANDARD.decode(text).map_err(|error| error.to_string())?)
                }
                _ => return Err("An object is not a value for a database.".into()),
            },
            Json::Array(_) => return Err("A list is not a value for a database.".into()),
        }))
    }
}

/// Reads every page of a database that is about to be relied on.
pub fn check(path: &Path) -> Outcome<()> {
    let damaged = |detail: String| Failure::new("damaged", detail);
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| damaged(error.to_string()))?;
    let result: String = connection
        .query_row("pragma integrity_check", [], |row| row.get(0))
        .map_err(|error| damaged(error.to_string()))?;
    if result == "ok" {
        Ok(())
    } else {
        Err(damaged(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(value: Json) -> Vec<Param> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn carries_every_kind_of_value_both_ways() {
        let databases = Databases::default();
        let id = databases.open(None, false).unwrap();
        let run = |sql: &str, values: Json| databases.query(id, sql, params(values)).unwrap();
        run(
            "create table t (id integer primary key, a, b, c, d)",
            json!([]),
        );
        let bytes = json!({ "$bytes": STANDARD.encode([0, 255, 7]) });
        let added = run(
            "insert into t (a, b, c, d) values (?, ?, ?, ?)",
            json!(["あ", 1.5, null, bytes]),
        );
        assert_eq!((added.changes, added.last_insert_rowid), (1, 1));
        let read = run("select * from t where id = ?", json!([1]));
        assert_eq!(read.columns, ["id", "a", "b", "c", "d"]);
        assert_eq!(json!(read.rows), json!([[1, "あ", 1.5, null, bytes]]));
        assert_eq!(run("update t set a = 2 returning a", json!([])).changes, 1);
        assert!(serde_json::from_value::<Vec<Param>>(json!([[1]])).is_err());
        // Search in the page's text depends on this extension.
        run("create virtual table f using fts5(body)", json!([]));
    }

    #[test]
    fn undoes_what_was_open_when_the_page_went_away() {
        let folder = std::env::temp_dir().join(format!("tsuzunowa-db-{}", std::process::id()));
        let path = folder.join("a.db");
        let databases = Databases::default();
        let id = databases.open(Some(&path), false).unwrap();
        for sql in [
            "create table t (a)",
            "insert into t values (1)",
            "begin",
            "insert into t values (2)",
        ] {
            databases.query(id, sql, vec![]).unwrap();
        }
        databases.close_all();
        assert_eq!(
            databases.query(id, "select 1", vec![]).unwrap_err().code,
            "closed"
        );

        let id = databases.open(Some(&path), false).unwrap();
        let rows = databases.query(id, "select a from t", vec![]).unwrap().rows;
        assert_eq!(json!(rows), json!([[1]]));
        databases.close(id);
        check(&path).unwrap();
        std::fs::write(&path, [7; 8192]).unwrap();
        assert_eq!(check(&path).unwrap_err().code, "damaged");
        std::fs::remove_dir_all(folder).unwrap();
    }
}
