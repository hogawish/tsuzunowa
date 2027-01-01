use serde_json::Value;
use std::{fs::File, process::Command};
use zip::ZipArchive;

// Use a local OneNote notebook with a Plain page containing a regular paragraph
// and a Nested page containing a parent paragraph and two indented paragraphs.
// Set ONENOTE_OUTLINE_FIXTURE to its Save a Copy folder, then run
// cargo test --locked --test outline -- --ignored
#[test]
#[ignore = "uses a locally created OneNote copy with author metadata"]
fn reports_only_the_nested_page_once() {
    let input = std::env::var_os("ONENOTE_OUTLINE_FIXTURE").expect("Set ONENOTE_OUTLINE_FIXTURE");
    let output = tempfile::tempdir().unwrap();
    let archive = output.path().join("transfer.zip");
    let status = Command::new(env!("CARGO_BIN_EXE_tsuzunowa-onenote-import"))
        .arg(input)
        .arg(&archive)
        .status()
        .unwrap();
    assert!(status.success());
    let mut zip = ZipArchive::new(File::open(archive).unwrap()).unwrap();
    let manifest: Value = serde_json::from_reader(zip.by_name("tsuzunowa.json").unwrap()).unwrap();
    let nodes = manifest["nodes"].as_array().unwrap();
    let plain = nodes.iter().find(|node| node["name"] == "Plain").unwrap();
    let nested = nodes.iter().find(|node| node["name"] == "Nested").unwrap();
    assert_eq!(plain["body"].as_array().unwrap().len(), 1);
    assert_eq!(nested["body"].as_array().unwrap().len(), 3);
    assert_eq!(
        manifest["notes"],
        serde_json::json!([{
            "nodeId": nested["id"],
            "code": "source-layout-flattened",
            "detail": "Outline indentation",
        }])
    );
}
