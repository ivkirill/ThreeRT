"""Stage the ThreeRT Metal renderer and its V8 backend in a fresh Cargo crate."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parents[1]
FORK = "https://github.com/ivkirill/rusty_v8.git"
REV = "52ef4331ae7560c97b1934c4bdf0ad44ecda706d"


def check_sources(repo):
    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()

    if git("rev-parse", "HEAD") != REV:
        raise SystemExit(f"Expected {FORK} at {REV}")
    for line in git("ls-files", "--stage").splitlines():
        if line.startswith("160000 "):
            meta, name = line.split("\t", 1)
            if git("-C", name, "rev-parse", "HEAD") != meta.split()[1]:
                raise SystemExit(f"Missing or mismatched submodule {name}")


def check_icu(data):
    # Check the package format and major version before handing it to V8.
    # The input must still come from a trusted source.
    blob = data.read_bytes()
    if (blob[2:4] != bytes.fromhex("da27") or blob[8:10] != b"\0\0"
            or blob[12:16] != b"CmnD" or b"icudt77l/icuver.res\0" not in blob):
        raise SystemExit("Expected little-endian ICU 77 common data")


def adapt_gpu(path):
    # The V8 backend owns each uploaded byte snapshot. It has no Canvas2D host.
    js = path.read_text()
    replacements = [
        ("Value(std::ptr::null())", "Value::default()"),
        ("args::view(c, data).map(|b| &*b).or_else(|| data.bytes(c).map(|b| &*b))",
         "args::view(c, data)"),
        ("data: bytes, premultiplied: false", "data: &bytes, premultiplied: false"),
        ("""        1 => canvas2d::with_bitmap(u(c, a, 1), |bm| {
            upload(image::Source { width: bm.width, height: bm.height, stride: bm.stride, data: bm.data, premultiplied: true })
        }),""", '        1 => return Err("Canvas2D is unavailable".into()),'),
    ]
    for old, new in replacements:
        if js.count(old) != 1:
            raise SystemExit(f"Unexpected WebGPU source near {old}")
        js = js.replace(old, new)
    borrowed = "let bytes: &[u8] = match args::view"
    if js.count(borrowed) != 2:
        raise SystemExit("Unexpected WebGPU upload paths")
    path.write_text(js.replace(borrowed, "let bytes = match args::view"))


def stage(out, repo, icu, *, target=None):
    """Prepare a shared runtime and adapter. The caller supplies the host crate."""
    if target not in (None, "ios", "linux-x64", "linux-arm64"):
        raise ValueError(f"Unknown V8 target {target}")

    shutil.copytree(ENGINE / "webgpu/src", out / "gpu", ignore=shutil.ignore_patterns("bin"))
    shutil.copytree(ENGINE / "runtime/crates/rt/src", out / "rt")
    shutil.copyfile(HERE / "src/args.rs", out / "gpu/args.rs")
    adapt_gpu(out / "gpu/js.rs")
    (out / "jsc").mkdir()
    shutil.copyfile(HERE / "src/lib.rs", out / "jsc/lib.rs")
    shutil.copytree(HERE / "tests", out / "jsc/tests")
    shutil.copyfile(icu, out / "jsc/icudtl.dat")
    v8 = json.dumps(str(repo.resolve()) if target == "ios" else os.path.relpath(repo, out / "jsc"))
    dependency = f'v8 = {{ version = "=146.9.0", features = ["v8_enable_pointer_compression"], path = {v8} }}'
    if target == "ios":
        dependency = (f'v8 = {{ version = "=146.9.0", path = {v8}, default-features = false, '
                      'features = ["use_custom_libcxx", "v8_enable_pointer_compression"] }')
    elif target in ("linux-x64", "linux-arm64"):
        features = '["v8_enable_pointer_compression"]' if target == "linux-x64" else '[]'
        dependency = f'v8 = {{ version = "=146.9.0", features = {features} }}'
    for name, dep in [
        ("rt", 'jsc = { path = "../jsc" }'),
        ("jsc", dependency),
    ]:
        (out / name / "Cargo.toml").write_text(f"""[package]
name = "{name}"
version = "0.1.0"
edition = "2024"
license = "MIT"
[lib]
path = "lib.rs"
[dependencies]
{dep}
""")
    shutil.copyfile(HERE / "Cargo.toml.in", out / "Cargo.toml")
    if target is not None:
        return dependency
    (out / ".cargo").mkdir()
    (out / ".cargo/config.toml").write_text("""[env]
V8_FROM_SOURCE = { value = "1", force = true }
GN_ARGS = { value = "symbol_level=0 v8_enable_temporal_support=false", force = true }
""")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rusty_v8", type=Path)
    parser.add_argument("icu77", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    check_icu(args.icu77)
    check_sources(args.rusty_v8)
    out = args.output.resolve()
    if out.exists():
        raise SystemExit(f"Expected a fresh output directory, got {out}")
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        stage(Path(tmp), args.rusty_v8.resolve(), args.icu77)
        Path(tmp).rename(out)
