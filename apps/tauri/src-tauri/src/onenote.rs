//! One native picker and converter per web view. No caller-supplied paths.
use crate::{
    dialog::{self, Ask},
    server::moves::{Answer, read_part},
};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::Read,
    os::windows::process::CommandExt,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use windows::Win32::Foundation::HWND;

#[derive(Default)]
pub struct Session(Arc<Mutex<Option<Job>>>);

struct Job {
    dir: tempfile::TempDir,
    child: Option<Child>,
    state: Result<Value, String>,
    touched: Instant,
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // TempDir removes the result, log and the child's staging area.
    }
}
fn error(e: impl ToString) -> String {
    e.to_string()
}
impl Job {
    fn new() -> Result<Self, String> {
        Ok(Self {
            dir: tempfile::Builder::new()
                .prefix("onenote-")
                .rand_bytes(24)
                .tempdir()
                .map_err(error)?,
            child: None,
            state: Ok(json!("choosing")),
            touched: Instant::now(),
        })
    }
    fn id(&self) -> String {
        self.dir
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned()
    }
    fn start(&mut self, input: &Path) -> Result<Value, String> {
        let exe = std::env::current_exe()
            .map_err(error)?
            .with_file_name("tsuzunowa-onenote-import.exe");
        #[cfg(test)]
        let exe = exe
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("tsuzunowa-onenote-import.exe");
        let dir = self.dir.path();
        let log = File::create(dir.join("errors")).map_err(error)?;
        self.child = Some(
            Command::new(exe)
                .args([input, &dir.join("result.zip")])
                .current_dir(dir)
                .env("TEMP", dir)
                .env("TMP", dir)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(log)
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|_| "Could not start the OneNote converter.")?,
        );
        Ok(json!("converting"))
    }
    fn status(&mut self) -> Result<Value, String> {
        if let Some(child) = self.child.as_mut()
            && let Some(status) = child.try_wait().map_err(error)?
        {
            self.child = None;
            if !status.success() {
                let mut bytes = Vec::new();
                File::open(self.dir.path().join("errors"))
                    .map_err(error)?
                    .take(16384)
                    .read_to_end(&mut bytes)
                    .map_err(error)?;
                let log = String::from_utf8_lossy(&bytes);
                return Err(log
                    .lines()
                    .find_map(|s| s.strip_prefix("Error: "))
                    .unwrap_or(
                        "Cannot open this notebook. It may be damaged, encrypted or unsupported.",
                    )
                    .to_string());
            }
            let len = self
                .dir
                .path()
                .join("result.zip")
                .metadata()
                .map_err(error)?
                .len();
            if len > 576 * 1024 * 1024 {
                return Err("Converted ZIP exceeds 576 MB.".into());
            }
            self.state = Ok(json!(len));
        }
        self.state.clone()
    }
}

impl Session {
    pub fn answer(&self, owner: HWND, request: &Value) -> Result<Answer, String> {
        let mut guard = self.0.lock().map_err(error)?;
        let op = request["op"].as_str().unwrap_or_default();
        if matches!(op, "oneZip" | "oneFolder") {
            if guard.is_some() {
                return Err("A OneNote import is already open.".into());
            }
            let job = Job::new()?;
            let id = job.id();
            *guard = Some(job);
            let folder = op == "oneFolder";
            let weak = Arc::downgrade(&self.0);
            let token = id.clone();
            let owner = owner.0 as usize;
            std::thread::spawn(move || {
                let result = dialog::show(
                    HWND(owner as _),
                    if folder { Ask::Folder } else { Ask::OneNote },
                );
                if let Some(session) = weak.upgrade()
                    && let Ok(mut guard) = session.lock()
                    && let Some(job) = guard.as_mut().filter(|j| j.id() == token)
                {
                    job.state = match result {
                        Ok(Some(path)) if path.is_dir() == folder => job.start(&path),
                        Ok(None) => Ok(Value::Null),
                        _ => Err("Choose a OneNote ZIP or folder.".into()),
                    };
                }
                // A page may be reloaded before it can send oneClose.
                loop {
                    std::thread::sleep(Duration::from_secs(10));
                    let Some(session) = weak.upgrade() else { break };
                    let Ok(mut guard) = session.lock() else { break };
                    let Some(job) = guard.as_ref().filter(|j| j.id() == token) else {
                        break;
                    };
                    if job.touched.elapsed() > Duration::from_secs(90) {
                        *guard = None;
                        break;
                    }
                }
            });
            return Ok(Answer::Value(json!(id)));
        }
        let job = guard
            .as_mut()
            .filter(|j| request["id"] == j.id())
            .ok_or("This conversion has ended.")?;
        job.touched = Instant::now();
        let answer = match op {
            "oneStatus" => job.status().map(Answer::Value),
            "oneRead" if job.state.as_ref().is_ok_and(Value::is_number) => {
                read_part(&job.dir.path().join("result.zip"), request).map(Answer::Bytes)
            }
            "oneClose" => {
                *guard = None;
                return Ok(Answer::Value(Value::Null));
            }
            _ => Err("Unknown OneNote request.".into()),
        };
        if answer.is_err() {
            *guard = None;
        }
        answer
    }
}

#[tauri::command(async)]
pub fn onenote(
    window: tauri::WebviewWindow,
    session: tauri::State<Session>,
    request: Value,
) -> Result<tauri::ipc::Response, String> {
    match session.answer(window.hwnd().map_err(error)?, &request)? {
        Answer::Bytes(bytes) => Ok(tauri::ipc::Response::new(bytes)),
        Answer::Value(value) => Ok(tauri::ipc::Response::new(value.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn broken_zip_reports_failure_and_releases_private_directory() {
        let session = Session::default();
        let mut job = Job::new().unwrap();
        let dir = job.dir.path().to_owned();
        let id = job.id();
        let original = tempfile::tempdir().unwrap();
        let path = original.path().join("source.zip");
        std::fs::write(&path, b"broken").unwrap();
        job.state = job.start(&path);
        *session.0.lock().unwrap() = Some(job);
        for _ in 0..200 {
            if let Err(message) =
                session.answer(HWND::default(), &json!({"op":"oneStatus","id":id}))
            {
                assert!(message.contains("OneDrive ZIP"), "{message}");
                assert!(!dir.exists());
                assert_eq!(std::fs::read(path).unwrap(), b"broken");
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("conversion did not finish");
    }
    #[test]
    fn cancelling_reaps_child_and_removes_staging_and_result() {
        let session = Session::default();
        let mut job = Job::new().unwrap();
        let path = job.dir.path().to_owned();
        let id = job.id();
        std::fs::create_dir(path.join("staged")).unwrap();
        File::create(path.join("result.zip")).unwrap();
        job.child = Some(
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "onenote::tests::waiting", "--ignored"])
                .stdout(Stdio::null())
                .creation_flags(0x08000000)
                .spawn()
                .unwrap(),
        );
        *session.0.lock().unwrap() = Some(job);
        assert!(
            session
                .answer(HWND::default(), &json!({"op":"oneRead","id":"other"}))
                .is_err()
        );
        session
            .answer(HWND::default(), &json!({"op":"oneClose","id":id}))
            .unwrap();
        assert!(!path.exists());
    }
    #[test]
    #[ignore = "child process for the cancellation test"]
    fn waiting() {
        std::thread::sleep(Duration::from_secs(20));
    }
}
