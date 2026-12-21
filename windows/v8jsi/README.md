# Windows V8 adapter for ThreeRT scenes

This experimental Windows backend supplies the JS operations used by the ThreeRT WebGPU city host. The Rust executable owns the window, frame scheduling and GPU device. It creates a V8 runtime for each page and calls the Node-API C functions exported by Microsoft V8 JSI. The packaged application needs v8jsi.dll beside the EXE. It has no Node.js runtime, module loader, React Native app, JavaScript launcher or external scene file.

## Integration

Use the crate as the jsc path dependency for both the Windows host and its rt dependency. The host must use the portable argument decoder and owned byte copies. The JavaScriptCore layout decoder is incompatible with V8. The macOS runtime workspace stays independent.

Extract ReactNative.V8Jsi.Windows 0.79.99 from Microsoft's public React Native feed and set V8JSI_ROOT to the package root. The expected package SHA-256 is `655032a2d0e7571af6bd098772ff25dfa1c2ef7e4f61ac85cc1b87286b826bb2`. Build with Rust, bindgen and LLVM-MinGW for aarch64-pc-windows-gnullvm or x86_64-pc-windows-gnu. Copy the matching Release DLL, LICENSE and NOTICE.txt into the distribution. Tests must run on Windows with the matching DLL.

## Lifetime and limitations

A thread may own one active Context. Use ctx() on the owner thread. Open a scope around each host turn, run the embedded script with eval, dispatch calls and pump foreground tasks before leaving the turn. Local values are valid only in the enclosing scope or callback. Never save them across frames. No other thread may enter the isolate. Background work can enqueue tasks through the thread-safe foreground queue.

On device loss, release page-owned native state and drop the Context before constructing the next page. The host owns playback restoration. The adapter targets trusted bundled scripts only. Its local handle lifetimes are a caller invariant and native API misuse can abort the process. It covers the operations used by the city sample. It has not been validated as a general JavaScriptCore replacement for UI or other hosts.
