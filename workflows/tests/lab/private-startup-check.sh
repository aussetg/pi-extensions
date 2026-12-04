#!/bin/bash
# Guest root only; all workspace experiments use a fresh CoW image copy.
# Quoted fragments belong to the child shell.
# shellcheck disable=SC2016
set -euo pipefail
umask 022
hash=$1
[[ $(id -u) == 0 && -d /lab/evidence/provisioning && $hash =~ ^[a-f0-9]{64}$ ]] || exit 64
source=/lab/sources/workflows-startup-${hash:0:16}
evidence=/lab/evidence/workflows-startup-${hash:0:16}
scratch=/lab/scratch/workflows-startup-${hash:0:16}
original=/lab/scratch/host-inference-473fc6fd51cbf36c4a7202f806206efe0a53f8f0638b2990f029e0b90a072670/capture.raw
printf '%s  %s\n' "$hash" /lab/inbox/workflows-startup-source.tar | sha256sum --check
test -z "$(losetup -j "$original")"
mkdir -m 0755 "$scratch"
run() {
  local name=$1; shift
  set +e
  setpriv --reuid=1000 --regid=1000 --clear-groups env -i \
    HOME=/home/lab PATH=/usr/bin LANG=C.UTF-8 XDG_RUNTIME_DIR=/run/user/1000 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
    systemd-run --user --wait --pipe --collect --property=Delegate=yes \
    --unit="startup-${hash:0:12}-$name" env -i \
    HOME=/home/lab PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 \
    PI_WORKFLOW_SMOKE_PI=/lab/fixtures/pi-1.3.0-workflow-smoke/pi \
    /bin/bash -c 'cd "$1"; shift; exec "$@"' _ "$source" "$@" > "$evidence/$name.txt" 2>&1
  local code=$?
  set -e
  printf '%s\n' "$code" > "$evidence/$name.exit"
  cat "$evidence/$name.txt"
  test "$code" = 0
}
run check timeout 600s npm run check
run fixture-build /bin/bash -c './node_modules/.bin/esbuild $(find src -name "*.ts") tests/lab/{private-launch-materialize,private-launch-provider,private-launch-seal,private-launch-recovery-child,private-result-reader,sdk-model}.ts --outbase=. --outdir=test-native --platform=node --format=esm && cp src/runtime/*.js test-native/src/runtime/ && cp workflow-api.d.ts test-native/ && mkdir -p test-native/dist/native && cp dist/native/workflow-btrfs-helper test-native/dist/native/'
release_hash=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).releaseHash.slice(7))' "$source/dist/release.json")
release_parent=/lab/startup-release-${hash:0:12}
release=$release_parent/$release_hash
mkdir -m 0755 "$release_parent"
btrfs subvolume create "$release"
cp -a --reflink=auto "$source/dist/." "$release/"
chown -R root:root "$release"
chmod 0755 "$release"
node "$source/test-native/tests/lab/private-launch-seal.js" "$release" "$source" "$evidence" > "$evidence/release-seal.txt" 2>&1
btrfs property set -ts "$release" ro true
chown -R root:root "$source"
btrfs property set -ts "$source" ro true
image="$scratch/capture.raw"
cp --reflink=always "$original" "$image"
sha256sum "$original" > "$evidence/original-before.sha256"
capture=/lab/startup-capture-${hash:0:12}
mkdir -m 0755 "$capture"
loop=$(losetup --find --show "$image")
cleanup() {
  if mountpoint -q "$capture"; then umount "$capture"; fi
  losetup -d "$loop"
}
trap cleanup EXIT
mount -o noatime "$loop" "$capture"
btrfs quota disable "$capture"
findmnt "$capture" > "$evidence/mount.txt"
mkdir -m 0755 "$capture/cases" "$capture/lifecycle"
cat > "$scratch/config.mjs" <<'CONFIG'
export default {
  cacheDir: `${process.env.TMPDIR}/vite`,
  test: { include: ["tests/lab/private-startup.lab.ts", "tests/lab/private-launcher.lab.ts"],
    fileParallelism: false, testTimeout: 180000 },
};
CONFIG
# Host pins the laboratory's live vCPUs to one cache cluster before timing.
touch "$evidence/timing-ready"
for ((attempt=0; attempt<120; attempt++)); do
  if test -f "$evidence/timing-go"; then break; fi
  sleep 1
done
test -f "$evidence/timing-go"
baseline=/lab/optional-quota-release-2459025b9619/a983f044c706fb69fffc57c165c709806b7937966efe2331e0101e83a6adaf2b
python3 - "$baseline" <<'PY'
import hashlib,json,pathlib,sys
r=pathlib.Path(sys.argv[1]);m=json.loads((r/'release.json').read_text())
record=next(f for f in m['files'] if f['path']=='native/workflow-btrfs-helper')
assert 'sha256:'+hashlib.sha256((r/record['path']).read_bytes()).hexdigest()==record['sha256']
PY
set +e
env -i HOME=/nonexistent PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 TMPDIR="$scratch" \
  PI_SEMANTIC_RUNTIME="$source" PI_PRIVATE_RELEASE="$release" \
  PI_PRIVATE_ATTESTATION="$evidence/release-attestation.json" \
  PI_STARTUP_LAB_ROOT="$capture/cases" PI_STARTUP_BASELINE_HELPER="$baseline/native/workflow-btrfs-helper" \
  PI_SEMANTIC_LAB_ROOT="$capture/lifecycle" PI_SEMANTIC_CGROUP="/sys/fs/cgroup/startup-${hash:0:12}" \
  PI_PRIVATE_QUOTA_MODE=unlimited \
  /bin/bash -c 'cd "$1"; exec timeout 360s taskset -c 0-7 ./node_modules/.bin/vitest run --config "$2" -t "$3"' \
  _ "$source" "$scratch/config.mjs" \
  'large imports|systemd stop interrupts|lifecycle: (complete|writer)$' > "$evidence/native.txt" 2>&1
code=$?
set -e
printf '%s\n' "$code" > "$evidence/native.exit"
cat "$evidence/native.txt"
if test -d "/sys/fs/cgroup/startup-${hash:0:12}"; then rmdir "/sys/fs/cgroup/startup-${hash:0:12}"; fi
for artifact in import/timing.json stop/stop.json import/sync-trace.txt; do
  if test -f "$capture/cases/$artifact"; then
    name=${artifact##*/}
    if test "$name" = timing.json; then name=import-timing.json; fi
    cp "$capture/cases/$artifact" "$evidence/$name"
  fi
done
sync
cleanup
trap - EXIT
sha256sum "$original" > "$evidence/original-after.sha256"
cmp "$evidence/original-before.sha256" "$evidence/original-after.sha256"
bpftool -j prog show > "$evidence/programs-after.json"
bpftool -j link show > "$evidence/links-after.json"
tar -czf "$evidence.tar.gz" -C "$evidence" .
sha256sum "$evidence.tar.gz"
test "$code" = 0
