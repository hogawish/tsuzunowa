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
// to crates/parser/tests/samples from https://github.com/msiemens/onenote.rs
// at 11026f2 (MPL-2.0). No sample binaries are distributed here.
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
}

#[test]
#[ignore = "requires ONENOTE_SAMPLES"]
fn reads_self_references_and_two_indexes() {
    for (name, count) in [
        ("aaa", 8),
        ("audio-test", 3),
        ("Notebook with subsections and subpages", 11),
        ("Second", 9),
        ("Simple notebook", 3),
    ] {
        let (err, m) = run(&samples().join("joplin").join(name), true);
        let nodes = m["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), count, "{name}");
        let notes = m["notes"].to_string();
        // Only one of them has more than one section or group in a folder.
        for text in [&notes, &err] {
            assert_eq!(text.contains("filename order"), name == "Second", "{text}");
        }
        let missing = m["notes"].as_array().unwrap().iter();
        let missing = missing.filter(|note| note["code"] == "source-part-missing");
        assert_eq!(missing.count(), usize::from(name == "Second"), "{notes}");
        assert!(!err.contains("Missing from export: Simple notebook"));
        if name == "aaa" {
            assert!(notes.contains("OneNote_RecycleBin") && err.contains("OneNote_RecycleBin"));
        }
        if name == "Second" {
            let parent = nodes
                .iter()
                .find(|n| n["name"] == "Group Section 1-a")
                .unwrap();
            assert!(
                nodes
                    .iter()
                    .any(|n| n["name"] == "Subsection 3" && n["parentId"] == parent["id"])
            );
        }
        if name == "audio-test" {
            assert_eq!(m["files"].as_array().unwrap().len(), 1);
        }
    }
}

#[test]
#[ignore = "requires ONENOTE_SAMPLES"]
fn self_index_zip_sorts_files_excludes_trash_and_reports_damage() {
    let source = samples();
    for broken in [false, true] {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("Renamed.zip");
        let mut zip = ZipWriter::new(File::create(&path).unwrap());
        for (name, source_name) in [
            (".onetoc2", "joplin/Simple notebook/.onetoc2"),
            ("Z.one", "New Section Group/New Section 2.one"),
            ("A.one", "New Section Group/New Section 1.one"),
            (
                "OneNote_RecycleBin/Deleted.one",
                "joplin/Simple notebook/Quick Notes.one",
            ),
            ("Damaged.one", ""),
        ] {
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            if !source_name.is_empty()
                && (!broken || name == ".onetoc2" || name.starts_with("OneNote_RecycleBin"))
            {
                zip.write_all(&fs::read(source.join(source_name)).unwrap())
                    .unwrap();
            }
        }
        drop(zip.finish().unwrap());
        let (err, m) = run(&path, !broken);
        for name in ["OneNote_RecycleBin", "Damaged.one", "filename order"] {
            assert!(err.contains(name), "{err}");
            if !broken {
                assert!(m["notes"].to_string().contains(name));
            }
        }
        if !broken {
            let nodes = m["nodes"].as_array().unwrap();
            assert_eq!(nodes[0]["name"], "Renamed");
            let sections = nodes
                .iter()
                .filter(|n| n["parentId"] == "n0")
                .map(|n| n["name"].as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(sections, ["A", "Z"]);
        }
    }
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
        // A group with an index stays, even when nothing in it can be read.
        let mut nodes = m["nodes"].as_array().unwrap().iter();
        assert_eq!(nodes.any(|n| n["name"] == "Section B"), step < 2);
    }
}
