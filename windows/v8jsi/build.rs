fn main() {
    println!("cargo:rerun-if-env-changed=V8JSI_ROOT");
    let base = std::path::PathBuf::from(
        std::env::var_os("V8JSI_ROOT")
            .expect("Extract ReactNative.V8Jsi.Windows 0.79.99 and set V8JSI_ROOT"),
    );
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => panic!("Only Windows ARM64 and x64 are supported"),
    };
    let lib = base
        .join("lib/win32/Release")
        .join(arch)
        .join("v8jsi.dll.lib");
    let inc = base.join("build/native/include/node-api");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    println!("cargo:rerun-if-changed={}", lib.display());
    println!("cargo:rerun-if-changed={}", inc.display());
    std::fs::copy(lib, out.join("libv8jsi.a")).expect("V8 JSI import library");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=dylib=v8jsi");
    bindgen::Builder::default()
        .header(inc.join("js_runtime_api.h").to_str().unwrap())
        .allowlist_function("(jsr|napi)_.*")
        .generate()
        .unwrap()
        .write_to_file(out.join("ffi.rs"))
        .unwrap();
}
