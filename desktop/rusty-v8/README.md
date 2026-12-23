# ThreeRT Metal with rusty_v8

This experimental backend runs one trusted, bundled WebGPU page per isolate on macOS ARM64. It builds the Rust adapter and the C++ V8 engine from [ivkirill/rusty_v8](https://github.com/ivkirill/rusty_v8/tree/threert/146.9.0) at 52ef4331ae7560c97b1934c4bdf0ad44ecda706d. The V8 submodule is 36c7885aff81050e371d2e3f68c5923f065c193e. The pinned Chromium ICU submodule is a86a32e67b8d1384b33f8fa48c83a6079b86f8cd.

## Build

Run the following from the ThreeRT checkout with a fresh output directory. Set RUSTUP_TOOLCHAIN to a compatible stable toolchain such as 1.100.0. Use Python 3, Git, an Apple SDK and libclang 19 or newer. The first build also downloads the toolchains selected by V8. Cargo must run inside the staged directory so it reads the local configuration.

```sh
set -eu
kit="$PWD/desktop/rusty-v8"
mkdir -p out
dir=$(mktemp -d "$PWD/out/v8.XXXXXXXX")
git clone --branch threert/146.9.0 --single-branch https://github.com/ivkirill/rusty_v8.git "$dir/rusty_v8"
git -C "$dir/rusty_v8" switch --detach 52ef4331ae7560c97b1934c4bdf0ad44ecda706d
git -C "$dir/rusty_v8" submodule update --init --depth 1 --jobs 5
if [ "$(xcode-select -p)" = /Library/Developer/CommandLineTools ]; then
    git -C "$dir/rusty_v8/build" apply "$kit/clt.patch"
fi
export LIBCLANG_PATH="$(dirname "$(xcrun -f clang)")/../lib"
bash "$kit/compact.sh" "$dir/rusty_v8" "$dir/icu"
python3 "$kit/prepare.py" "$dir/rusty_v8" "$dir/icu/icudt77l.dat" "$dir/renderer"
cd "$dir/renderer"
cargo build --release --lib -j 7
cargo test --locked --release -p jsc --test adapter
```

The optional CLT patch lets Chromium discover the installed command-line SDK. Apply it only to the build submodule inside the temporary checkout. To use the full locale set, pass the trusted icudtl.dat from deno_core_icudata 0.77.0 instead of the compact package. The compact profile includes Russian, English, German, Spanish, Portuguese and Italian. It keeps regional formatting for en-US, en-GB, ru-RU, de-DE, de-AT, de-CH, es-ES, es-419, es-MX, pt-BR, pt-PT, it-IT and it-CH. The profile controls Intl data. The host supplies translated text. Dictionary-based segmentation for other languages is excluded. Use a separate Cargo target directory for each ICU package to keep builds isolated. Ship the applicable V8, ICU and third-party notices with binaries.

The generated package uses the engine's WebGPU and runtime sources with a portable argument decoder. Its Cargo configuration forces a source build, strips native debug symbols and disables Temporal. Pointer compression is a Cargo feature to keep the C++ and Rust representations consistent. V8 still includes WebAssembly, Maglev, TurboFan and Intl. The default engine build and JavaScriptCore backend are separate.

## Host contract

Use the generated package as the renderer and share its jsc and rt path dependencies. Build the host within this package or supply the same source-build environment explicitly. The host owns the Metal surface, event loop, page reset and playback state. It creates a Context, calls ctx() on the owner thread, then wraps each call into the VM and each rt task drain in Context::scope. Treat local values as valid only inside their current scope or callback. Each synchronous callback enters a new slot table. A value from a different turn fails an assertion. Release page resources and callbacks before dropping the isolate. A GC request is deferred to the end of the scope.

The adapter holds a fixed nonshared backing store and copies upload data on first read. Detached, resizable and shared inputs are rejected. The adapter does not provide Canvas2D bitmap import, a DOM, Blitz UI, networking or Node.js. It assumes trusted scripts and a single active page on its owner thread. The raw pointer to the current scope relies on the synchronous callback contract.

## Portable hosts

The Python staging API accepts a keyword argument `target`. For `linux-x64`
and `linux-arm64` it uses the matching 146.9.0 release crate with pointer
compression only on x64. Linux hosts can retire a lost GPU between pages.
For `ios` it selects the pinned fork with V8 Lite and initializes V8 with
`--jitless`. Supply matching iOS device or simulator archives and bindings
as described in the fork. These targets return the Cargo dependency line for
the application and leave Cargo configuration and the host manifest to the caller.
