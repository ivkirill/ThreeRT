#!/bin/bash
set -euo pipefail
kit=$(cd "$(dirname "$0")" && pwd)
source_tree=$(cd "$1/third_party/icu/source" && pwd)
mkdir "$2"
cd "$2"
out=$PWD
cp -cR "$source_tree" "$out/source"
# genrb adds %%DEPENDENCY before resource filtering. Drop the references
# from the build copy before genrb records them for the dictionary-free profile.
python3 - <<'PY'
import re
from pathlib import Path
p = Path("source/data/brkitr/root.txt")
s, n = re.subn(r"(?ms)^    dictionaries\{.*?^    \}\n", "", p.read_text())
if n != 1 or ".dict" in s:
    raise SystemExit("Unexpected dictionary references in ICU segmentation rules")
p.write_text(s)
PY
mkdir build
cd build
export ICU_DATA_FILTER_FILE="$kit/icu-filter.json"
export CFLAGS="-O1" CXXFLAGS="-O1"
"$out/source/runConfigureICU" MacOSX --disable-tests --disable-samples --disable-extras --disable-shared --enable-static --with-data-packaging=archive >configure.log 2>&1 || { tail -14 configure.log; exit 1; }
nice -n 10 make -j3 >make.log 2>&1 || { tail -15 make.log |cut -c1-144; exit 1; }
bin/icupkg -l data/out/icudt77l.dat > "$out/resources.txt"
for lang in ru en de es pt it; do
    for prefix in "" curr/ zone/; do
        grep -Fxq "$prefix$lang.res" "$out/resources.txt" || {
            echo "Missing ICU resource $prefix$lang.res" >&2
            exit 1
        }
    done
done
for resource in coll/ru.res es_419.res es_MX.res pt_PT.res pt_BR.res; do
    grep -Fxq "$resource" "$out/resources.txt" || {
        echo "Missing ICU resource $resource" >&2
        exit 1
    }
done
cp data/out/icudt77l.dat "$out/icudt77l.dat"
shasum -a 256 "$out/icudt77l.dat"
