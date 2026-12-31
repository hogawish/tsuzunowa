fn main() {
    // The one of Tauri does not name a version of Windows, and without that no
    // layered window can be in another one. See `label.rs`.
    println!("cargo:rerun-if-changed=app.manifest");
    let windows = tauri_build::WindowsAttributes::new().app_manifest(include_str!("app.manifest"));
    let attributes = tauri_build::Attributes::new().windows_attributes(windows);
    tauri_build::try_build(attributes).expect("the build could not be prepared");
}
