fn main() {
    // the build date Settings → Updates shows (set by `npm run release`)
    println!("cargo:rerun-if-env-changed=NV_BUILD_DATE");
    tauri_build::build()
}
