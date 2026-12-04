#!/bin/bash
set -euo pipefail
hash=$1
source=/lab/sources/host-inference-$hash
evidence=/lab/evidence/host-inference-$hash
scratch=/lab/scratch/host-inference-$hash
baseline=/lab/sources/remediation-r27-r3-b28d10e0655d
archive=/lab/inbox/host-inference-$hash.tar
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
sha256sum /sys/kernel/btf/vmlinux > "$evidence/btf.sha256"
if command -v bpftool > /dev/null; then
  bpftool -j prog show > "$evidence/bpf-programs-before.json"
  bpftool -j link show > "$evidence/bpf-links-before.json"
fi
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
run fixture-build timeout 120s /bin/bash -c './node_modules/.bin/esbuild $(find src -name "*.ts") tests/lab/{private-launch-materialize,private-launch-provider,private-launch-seal,private-result-reader,sdk-model}.ts --outbase=. --outdir=test-native --platform=node --format=esm && cp src/runtime/*.js test-native/src/runtime/ && cp workflow-api.d.ts test-native/ && mkdir -p test-native/dist/native && cp dist/native/workflow-btrfs-helper test-native/dist/native/'
chown -R root:root "$source"
btrfs property set -ts "$source" ro true
cat > "$scratch/config.mjs" <<'CONFIG'
export default {
  cacheDir: `${process.env.TMPDIR}/vite`,
  test: { include: ["tests/lab/host-inference.lab.ts"], fileParallelism: false, testTimeout: 60000 },
};
CONFIG
mkdir -m 0755 "$scratch/runs"
cgroup=/sys/fs/cgroup/host-inference-${hash:0:12}
mkdir "$cgroup"
set +e
env -i HOME=/nonexistent PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 TMPDIR="$scratch" \
  PI_SEMANTIC_LAB_ROOT="$scratch/runs" PI_SEMANTIC_RUNTIME="$source" PI_SEMANTIC_CGROUP="$cgroup" \
  /bin/bash -c 'cd "$1"; exec timeout 200s ./node_modules/.bin/vitest run --config "$2"' _ "$source" "$scratch/config.mjs" \
  > "$evidence/native.txt" 2>&1
code=$?
set -e
printf '%s\n' "$code" > "$evidence/native.exit"
cat "$evidence/native.txt"
if command -v bpftool > /dev/null; then
  bpftool -j prog show > "$evidence/bpf-programs-after.json"
  bpftool -j link show > "$evidence/bpf-links-after.json"
fi
find "$cgroup" -mindepth 1 -maxdepth 1 -type d > "$evidence/groups-left.txt"
if test ! -s "$evidence/groups-left.txt"; then rmdir "$cgroup"; fi
native_code=$code
# A new, exclusively created disposable image: never reuse an earlier epoch.
image="$scratch/capture.raw"
python3 - "$image" <<'PY'
import sys
with open(sys.argv[1],'xb') as f:f.truncate(10*1024**3)
PY
mkfs.btrfs -q "$image"
capture=/lab/host-inference-capture-${hash:0:12}
mkdir -m 0755 "$capture"
loop=$(losetup --find --show "$image")
cleanup_capture() {
  if mountpoint -q "$capture"; then umount "$capture"; fi
  losetup -d "$loop"
}
trap cleanup_capture EXIT
mount -o noatime "$loop" "$capture"
btrfs quota enable "$capture"
release_hash=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["releaseHash"][7:])' "$source/dist/release.json")
release_parent=/lab/host-inference-release-${hash:0:12}
release="$release_parent/$release_hash"
mkdir -m 0755 "$release_parent"
btrfs subvolume create "$release"
cp -a --reflink=auto "$source/dist/." "$release/"
/usr/bin/node "$source/test-native/tests/lab/private-launch-seal.js" "$release" "$source" "$evidence" > "$evidence/release-seal.txt" 2>&1
btrfs property set -ts "$release" ro true
mkdir -m 0755 "$capture/launch"
cp "$source/tests/lab/private-launcher.config.mjs" "$scratch/launcher.config.mjs"
set +e
env -i HOME=/nonexistent PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 TMPDIR="$scratch" \
  PI_SEMANTIC_LAB_ROOT="$capture/launch" PI_SEMANTIC_RUNTIME="$source" \
  PI_PRIVATE_RELEASE="$release" PI_PRIVATE_ATTESTATION="$evidence/release-attestation.json" PI_SEMANTIC_CGROUP="$cgroup" \
  /bin/bash -c 'cd "$1"; exec timeout 230s ./node_modules/.bin/vitest run --config "$2"' _ "$source" "$scratch/launcher.config.mjs" \
  > "$evidence/launcher.txt" 2>&1
code=$?
set -e
printf '%s\n' "$code" > "$evidence/launcher.exit"
cat "$evidence/launcher.txt"
if test -d "$cgroup"; then
  find "$cgroup" -mindepth 1 -maxdepth 1 -type d > "$evidence/launcher-groups-left.txt"
  if test ! -s "$evidence/launcher-groups-left.txt"; then rmdir "$cgroup"; fi
fi
# Opaque bounded evidence copy after the owners drain; never open SQLite.
python3 - "$capture" "$evidence" <<'PY'
import pathlib,sys,os,stat,tarfile,io
root,evidence=map(pathlib.Path,sys.argv[1:])
with tarfile.open(evidence/'capture-files.tar','w') as archive:
 for p in root.rglob('*'):
  if p.is_symlink() or not p.is_file():continue
  fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
  try:
   s=os.fstat(fd)
   assert stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_size<8*1024**2
   data=os.read(fd,s.st_size+1);assert len(data)==s.st_size
  finally:os.close(fd)
  item=tarfile.TarInfo(str(p.relative_to(root)));item.size=len(data);item.mode=0o600
  archive.addfile(item,io.BytesIO(data))
PY
cleanup_capture
trap - EXIT
# Only known test evidence; no host data, user credentials or provider calls.
cp -a "$scratch/runs" "$evidence/runs"
btrfs property get -ts "$source" ro > "$evidence/source-readonly.txt"
sha256sum "$source/dist/native/workflow-host-inference" "$source/dist/src/agents/host-inference-entry.js" \
  > "$evidence/programs.sha256"
tar -czf "$evidence.tar.gz" -C "$evidence" .
sha256sum "$evidence.tar.gz"
test "$native_code" = 0 && test "$code" = 0
