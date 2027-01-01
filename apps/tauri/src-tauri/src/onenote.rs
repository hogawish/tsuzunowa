//! One native picker and converter per web view. No caller-supplied paths.
use crate::{
    dialog::{self, Ask},
    server::moves::{Answer, read_part},
};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Read},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::{HANDLE, HWND},
    Storage::FileSystem::{DELETE, FILE_FLAG_DELETE_ON_CLOSE, FILE_GENERIC_READ},
    System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    },
};

/// Counted from the start. Copying 4 GB from a slow network takes the most.
const LONGEST: Duration = Duration::from_secs(30 * 60);
/// A page asks several times a second. One that was loaded anew never does.
const GONE: Duration = Duration::from_secs(5);

static FOLDER: OnceLock<PathBuf> = OnceLock::new();

/// Says where notebooks are converted, and removes what an app that was ended
/// left there.
pub fn start(folder: PathBuf) {
    sweep(&folder);
    let _ = FOLDER.set(folder);
}

fn lock_of(dir: &Path) -> PathBuf {
    dir.with_extension("lock")
}

/// Nobody else can open it, and Windows removes it with the process.
fn lock(path: &Path, is_new: bool) -> io::Result<File> {
    OpenOptions::new()
        .access_mode((FILE_GENERIC_READ | DELETE).0)
        .write(is_new)
        .create_new(is_new)
        .share_mode(0)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE.0)
        .open(path)
}

fn has_any(dir: &Path) -> bool {
    fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_some())
}

fn sweep(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for path in entries.flatten().map(|entry| entry.path()) {
        let is_ours = path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("onenote-"));
        if !is_ours || !path.is_dir() {
            continue;
        }
        // Nothing is put in before the lock is there. An empty one may be new.
        match lock(&lock_of(&path), false) {
            Ok(_held) => {
                let _ = fs::remove_dir_all(&path);
            }
            Err(error) if error.kind() == ErrorKind::NotFound && has_any(&path) => {
                let _ = fs::remove_dir_all(&path);
            }
            Err(_) => {}
        }
    }
}

/// Windows ends the converter with this app, however that ends.
fn bind(child: &Child) -> windows::core::Result<()> {
    static JOB: OnceLock<Option<usize>> = OnceLock::new();
    let job = JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(None, None).ok()?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )
        .ok()?;
        Some(job.0 as usize)
    });
    let job = job.ok_or_else(windows::core::Error::empty)?;
    unsafe { AssignProcessToJobObject(HANDLE(job as _), HANDLE(child.as_raw_handle())) }
}

#[derive(Default)]
pub struct Session(Arc<Mutex<Option<Job>>>);

struct Job {
    dir: tempfile::TempDir,
    _lock: File,
    child: Option<Child>,
    ends: Instant,
    state: Result<Value, String>,
    touched: Instant,
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // TempDir removes the result, log and the child's staging area. The lock
        // goes after it.
    }
}
fn error(e: impl ToString) -> String {
    e.to_string()
}
impl Job {
    fn new() -> Result<Self, String> {
        let folder = FOLDER.get().ok_or("The app is still starting.")?;
        fs::create_dir_all(folder).map_err(error)?;
        let dir = tempfile::Builder::new()
            .prefix("onenote-")
            .rand_bytes(24)
            .tempdir_in(folder)
            .map_err(error)?;
        Ok(Self {
            _lock: lock(&lock_of(dir.path()), true).map_err(error)?,
            dir,
            child: None,
            ends: Instant::now() + LONGEST,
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
        self.ends = Instant::now() + LONGEST;
        bind(self.child.as_ref().unwrap()).map_err(error)?;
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
        if self.child.is_some() && Instant::now() > self.ends {
            return Err(
                "This notebook takes longer than 30 minutes to convert. Copy some of its sections to another notebook and import each."
                    .into(),
            );
        }
        self.state.clone()
    }
}

impl Session {
    pub fn answer(&self, owner: HWND, request: &Value) -> Result<Answer, String> {
        let mut guard = self.0.lock().map_err(error)?;
        let op = request["op"].as_str().unwrap_or_default();
        if matches!(op, "oneZip" | "oneFolder") {
            if guard
                .as_ref()
                .is_some_and(|job| job.touched.elapsed() < GONE)
            {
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
    fn begin() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            let name = format!("tsuzunowa-onenote-test-{}", std::process::id());
            start(std::env::temp_dir().join(name));
        });
    }
    fn wait_in_child() -> Child {
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "onenote::tests::waiting", "--ignored"])
            .stdout(Stdio::null())
            .creation_flags(0x08000000)
            .spawn()
            .unwrap()
    }
    #[test]
    fn a_start_removes_only_what_no_app_uses() {
        begin();
        let job = Job::new().unwrap();
        let used = job.dir.path().to_owned();
        fs::write(used.join("result.zip"), b"used").unwrap();
        let folder = used.parent().unwrap();
        let killed = folder.join("onenote-killed");
        let unplugged = folder.join("onenote-unplugged");
        let other = folder.join("other");
        for dir in [&killed, &unplugged, &other] {
            fs::create_dir_all(dir.join("staged")).unwrap();
        }
        fs::write(lock_of(&unplugged), b"").unwrap();
        sweep(folder);
        assert!(used.join("result.zip").exists());
        assert!(!killed.exists() && !unplugged.exists() && !lock_of(&unplugged).exists());
        assert!(other.exists());
        drop(job);
        assert!(!used.exists() && !lock_of(&used).exists());
        fs::remove_dir_all(other).unwrap();
    }
    #[test]
    fn one_that_takes_too_long_is_ended() {
        begin();
        let session = Session::default();
        let mut job = Job::new().unwrap();
        let (id, dir) = (job.id(), job.dir.path().to_owned());
        job.child = Some(wait_in_child());
        job.ends = Instant::now() - Duration::from_secs(1);
        *session.0.lock().unwrap() = Some(job);
        let asked = json!({"op":"oneStatus","id":id});
        let message = session.answer(HWND::default(), &asked).err().unwrap();
        assert!(message.contains("30 minutes"), "{message}");
        assert!(!dir.exists());
    }
    #[test]
    fn a_result_is_only_for_the_page_that_asked() {
        begin();
        let (first, second) = (Session::default(), Session::default());
        let mut job = Job::new().unwrap();
        fs::write(job.dir.path().join("result.zip"), b"private").unwrap();
        job.state = Ok(json!(7));
        let asked = json!({"op":"oneRead","id":job.id(),"offset":0,"length":7});
        *first.0.lock().unwrap() = Some(job);
        assert!(second.answer(HWND::default(), &asked).is_err());
        assert!(
            matches!(first.answer(HWND::default(), &asked), Ok(Answer::Bytes(b)) if b == b"private")
        );
    }
    #[test]
    fn broken_zip_reports_failure_and_releases_private_directory() {
        begin();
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
        begin();
        let session = Session::default();
        let mut job = Job::new().unwrap();
        let path = job.dir.path().to_owned();
        let id = job.id();
        std::fs::create_dir(path.join("staged")).unwrap();
        File::create(path.join("result.zip")).unwrap();
        job.child = Some(wait_in_child());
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
