#!/bin/bash
set -euo pipefail
hash=$1
source=/lab/sources/private-result-$hash
evidence=/lab/evidence/private-result-$hash
scratch=/lab/scratch/private-result-$hash
runs=/lab/private-result-runs-$hash
baseline=/lab/sources/host-inference-473fc6fd51cbf36c4a7202f806206efe0a53f8f0638b2990f029e0b90a072670
archive=/lab/inbox/private-result-$hash.tar
printf '%s  %s\n' "$hash" "$archive" | sha256sum --check
mkdir -m 0755 "$evidence" "$scratch"
btrfs subvolume create "$source"
python3 - "$archive" "$source" <<'PY'
import hashlib,json,pathlib,sys,tarfile
root=pathlib.Path(sys.argv[2])
with tarfile.open(sys.argv[1]) as tar:
    names=set()
    for item in tar:
        name=pathlib.PurePosixPath(item.name)
        assert item.isfile() and not name.is_absolute() and '..' not in name.parts and item.name not in names
        names.add(item.name)
    tar.extractall(root,filter='data')
manifest=json.loads((root/'manifest.json').read_text())
assert names==set(manifest)|{'manifest.json'}
for name,want in manifest.items():
    assert hashlib.sha256((root/name).read_bytes()).hexdigest()==want,name
PY
cmp "$source/package-lock.json" "$baseline/package-lock.json"
cp -a --reflink=auto "$baseline/node_modules" "$source/node_modules"
chown -R lab:lab "$source"
{ date --iso-8601=seconds; uname -a; cat /etc/os-release; cat /proc/1/comm; command -v node cc; findmnt /lab; } > "$evidence/environment.txt"
run() {
  local name=$1; shift
  set +e
  runuser -u lab -- env -i HOME=/home/lab PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 \
    /bin/bash -c 'cd "$1"; shift; exec "$@"' _ "$source" "$@" > "$evidence/$name.txt" 2>&1
  local code=$?
  set -e
  printf '%s\n' "$code" > "$evidence/$name.exit"
  if test "$code" != 0; then cat "$evidence/$name.txt"; return "$code"; fi
}
run typecheck timeout 120s ./node_modules/.bin/tsc --noEmit
run release-build timeout 300s node scripts/build.mjs
run fixture-build timeout 120s /bin/bash -c './node_modules/.bin/esbuild $(find src -name "*.ts") tests/lab/private-result-{seed,reader}.ts tests/lab/{private-launch-materialize,private-launch-provider,private-launch-seal,sdk-model}.ts tests/fixtures/terminal-run.ts --outbase=. --outdir=test-native --platform=node --format=esm && cp src/runtime/*.js test-native/src/runtime/ && cp workflow-api.d.ts test-native/ && mkdir -p test-native/dist/native && cp dist/native/workflow-btrfs-helper test-native/dist/native/'
chown -R root:root "$source"
btrfs property set -ts "$source" ro true
cat > "$scratch/config.mjs" <<'CONFIG'
export default {
  cacheDir: `${process.env.TMPDIR}/vite`,
  test: { include: ["tests/lab/private-result-publication.lab.ts"], fileParallelism: false, testTimeout: 60000 },
};
CONFIG
mkdir -m 0755 "$runs"
set +e
env -i HOME=/nonexistent PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 TMPDIR="$scratch" \
  PI_RESULT_LAB_ROOT="$runs" PI_RESULT_RUNTIME="$source" \
  /bin/bash -c 'cd "$1"; exec timeout 240s ./node_modules/.bin/vitest run --config "$2"' _ "$source" "$scratch/config.mjs" \
  > "$evidence/native.txt" 2>&1
code=$?
set -e
printf '%s\n' "$code" > "$evidence/native.exit"
cat "$evidence/native.txt"
cp -a "$runs" "$evidence/runs"
btrfs property get -ts "$source" ro > "$evidence/source-readonly.txt"
tar -czf "$evidence.tar.gz" -C "$evidence" .
sha256sum "$evidence.tar.gz"
test "$code" = 0
