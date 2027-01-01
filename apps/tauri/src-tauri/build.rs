fn main() {
    // Build the CLI from the same locked sources. Tauri removes the target
    // suffix when copying external binaries next to the app.
    let target = std::env::var("TARGET").unwrap();
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("converter");
    let source = "../../../scripts/onenote-import";
    for path in ["src", "Cargo.toml", "Cargo.lock"] {
        println!("cargo:rerun-if-changed={source}/{path}");
    }
    let mut build = std::process::Command::new(std::env::var_os("CARGO").unwrap());
    build.arg("build");
    let profile = std::env::var("PROFILE").unwrap();
    if profile == "release" {
        build.arg("--release");
    }
    let status = build
        .args([
            "--locked",
            "--manifest-path",
            &format!("{source}/Cargo.toml"),
            "--target",
            &target,
            "--target-dir",
        ])
        .arg(&out)
        .status()
        .expect("start OneNote converter build");
    assert!(status.success(), "OneNote converter build failed");
    std::fs::create_dir_all("binaries").unwrap();
    std::fs::copy(
        out.join(&target)
            .join(profile)
            .join("tsuzunowa-onenote-import.exe"),
        format!("binaries/tsuzunowa-onenote-import-{target}.exe"),
    )
    .unwrap();
    // The one of Tauri does not name a version of Windows, and without that no
    // layered window can be in another one. See `label.rs`.
    println!("cargo:rerun-if-changed=app.manifest");
    let windows = tauri_build::WindowsAttributes::new().app_manifest(include_str!("app.manifest"));
    let attributes = tauri_build::Attributes::new().windows_attributes(windows);
    tauri_build::try_build(attributes).expect("the build could not be prepared");
}
