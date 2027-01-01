use std::{
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

fn run(input: &Path, ok: bool) -> (String, serde_json::Value) {
    let d = tempfile::tempdir().unwrap();
    let out = d.path().join("result.zip");
    let r = Command::new(env!("CARGO_BIN_EXE_tsuzunowa-onenote-import"))
        .arg(input)
        .arg(&out)
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&r.stderr).into_owned();
    assert_eq!(r.status.success(), ok, "{err}");
    if !ok {
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 0);
        return (err, serde_json::Value::Null);
    }
    let mut zip = ZipArchive::new(File::open(out).unwrap()).unwrap();
    let manifest = serde_json::from_reader(zip.by_name("tsuzunowa.json").unwrap()).unwrap();
    (err, manifest)
}

#[test]
fn broken_and_oversized_zip_leave_no_output() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("broken.zip");
    fs::write(&p, b"broken").unwrap();
    assert!(run(&p, false).0.contains("Cannot read this OneDrive ZIP"));
    File::create(&p)
        .unwrap()
        .set_len(576 * 1024 * 1024 + 1)
        .unwrap();
    assert!(run(&p, false).0.contains("576 MB"));
}

// External public fixtures, never copied into this repository. Set ONENOTE_SAMPLES
// to crates/parser/tests/samples from msiemens/onenote.rs at 11026f2.
fn samples() -> PathBuf {
    std::env::var_os("ONENOTE_SAMPLES").unwrap().into()
}
#[test]
#[ignore = "requires ONENOTE_SAMPLES"]
fn compare_toc_files_and_output() {
    let source = samples().join("New Section Group");
    for damage in ["missing", "empty", "cut", "all", "extra", "toc", "none"] {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("Project.zip");
        let mut zip = ZipWriter::new(File::create(&path).unwrap());
        for name in [
            "Open Notebook.onetoc2",
            "New Section 1.one",
            "New Section 2.one",
            "Extra.one",
        ] {
            if name == "Extra.one" && damage != "extra"
                || name == "New Section 1.one" && damage == "missing"
            {
                continue;
            }
            let mut data = fs::read(source.join(if name == "Extra.one" {
                "New Section 1.one"
            } else {
                name
            }))
            .unwrap();
            if damage == "toc" && name.ends_with("onetoc2")
                || damage == "all" && name.ends_with(".one")
                || damage == "empty" && name == "New Section 1.one"
            {
                data.clear();
            }
            if damage == "cut" && name == "New Section 1.one" {
                data.truncate(200);
            }
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            zip.write_all(&data).unwrap();
        }
        drop(zip.finish().unwrap());
        let ok = !matches!(damage, "all" | "toc");
        let (err, m) = run(&path, ok);
        if ok {
            assert_eq!(m["nodes"][0]["name"], "Project");
            if damage != "none" {
                let name = if damage == "extra" {
                    "Extra.one"
                } else {
                    "New Section 1.one"
                };
                assert!(err.contains(name), "{err}");
                let missing = m["notes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|note| note["code"] == "source-part-missing")
                    .collect::<Vec<_>>();
                assert_eq!(missing.len(), 1, "{missing:?}");
                assert!(missing[0]["detail"].as_str().unwrap().contains(name));
            }
        }
    }
    run(&samples().join("joplin/Simple notebook"), false);
}

#[test]
#[ignore = "requires ONENOTE_SAMPLES"]
fn nested_damage() {
    let source = samples().join("joplin/Notebook created on OneNote App");
    let d = tempfile::tempdir().unwrap();
    let root = d.path().join("Book");
    fn copy(from: &Path, to: &Path) {
        fs::create_dir(to).unwrap();
        for item in fs::read_dir(from).unwrap() {
            let item = item.unwrap();
            let dest = to.join(item.file_name());
            if item.path().is_dir() {
                copy(&item.path(), &dest)
            } else {
                fs::copy(item.path(), dest).unwrap();
            }
        }
    }
    copy(&source, &root);
    let group = root.join("Section A/Section B");
    fs::write(group.join("Section B1.one"), b"").unwrap();
    let index = group.join("Abrir Bloco de Anotações.onetoc2");
    for step in 0..3 {
        if step == 1 {
            fs::write(&index, b"").unwrap();
        }
        if step == 2 {
            fs::remove_file(&index).unwrap();
        }
        let (err, m) = run(&root, true);
        assert!(err.contains("Section B1.one"), "{err}");
        assert!(m["notes"].to_string().contains("Section B1.one"));
    }
}
