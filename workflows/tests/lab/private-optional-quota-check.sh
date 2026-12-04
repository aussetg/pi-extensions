#!/bin/bash
# Run only as guest root. Never formats a disk or changes the source image.
# Quoted shell fragments are expanded by their child Bash.
# shellcheck disable=SC2016
set -euo pipefail
umask 022
hash=$1
[[ $(id -u) == 0 && -d /lab/evidence/provisioning && $hash =~ ^[a-f0-9]{64}$ ]] || exit 64
source=/lab/sources/workflows-optional-quota-${hash:0:16}
evidence=/lab/evidence/workflows-optional-quota-${hash:0:16}
scratch=/lab/scratch/workflows-optional-quota-${hash:0:16}
original=/lab/scratch/host-inference-473fc6fd51cbf36c4a7202f806206efe0a53f8f0638b2990f029e0b90a072670/capture.raw
printf '%s  %s\n' "$hash" /lab/inbox/workflows-optional-quota-source.tar | sha256sum --check
test -z "$(losetup -j "$original")"
mkdir -m 0755 "$scratch"
run() {
  local name=$1; shift
  set +e
  # The isolated systemd integration needs a user-owned delegated cgroup,
  # not runuser's root-owned PAM session scope.
  setpriv --reuid=1000 --regid=1000 --clear-groups /usr/bin/env -i \
    HOME=/home/lab PATH=/usr/bin LANG=C.UTF-8 XDG_RUNTIME_DIR=/run/user/1000 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus \
    /usr/bin/systemd-run --user --wait --pipe --collect --property=Delegate=yes \
    --unit="optional-quota-${hash:0:12}-$name" /usr/bin/env -i \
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
release_parent=/lab/optional-quota-release-${hash:0:12}
release=$release_parent/$release_hash
mkdir -m 0755 "$release_parent"
btrfs subvolume create "$release"
cp -a --reflink=auto "$source/dist/." "$release/"
chown -R root:root "$release"
chmod 0755 "$release"
node "$source/test-native/tests/lab/private-launch-seal.js" "$release" "$source" "$evidence" > "$evidence/release-seal.txt" 2>&1
btrfs property set -ts "$release" ro true
cc -O2 -DWORKFLOW_PRIVATE_SCRATCH_MAXIMUM_REFERENCED=4194304 \
  "$source/native/workflow-private-quota.c" -lcrypto -o "$scratch/private-quota-low"
chown -R root:root "$source"
btrfs property set -ts "$source" ro true
sha256sum "$original" > "$evidence/original-before.sha256"
loop=
capture=/lab/storage-capture-${hash:0:12}
mkdir -m 0755 "$capture"
cleanup() {
  if mountpoint -q "$capture"; then umount "$capture"; fi
  if test -n "$loop"; then losetup -d "$loop"; loop=; fi
}
trap cleanup EXIT
for mode in qgroup unlimited; do
  image="$scratch/$mode.raw"
  test ! -e "$image"
  cp --reflink=always "$original" "$image"
  loop=$(losetup --find --show "$image")
  mount -o noatime "$loop" "$capture"
  if test "$mode" = unlimited; then btrfs quota disable "$capture"; fi
  findmnt "$capture" > "$evidence/$mode-mount.txt"
  mkdir -m 0755 "$capture/optional" "$capture/lifecycle" "$scratch/$mode"
  cat > "$scratch/$mode/config.mjs" <<'CONFIG'
export default {
  cacheDir: `${process.env.TMPDIR}/vite`,
  test: { include: ["tests/lab/private-launcher.lab.ts", "tests/lab/private-optional-quota.lab.ts"],
    fileParallelism: false, testTimeout: 120000 },
};
CONFIG
  selection='native |lifecycle: (complete|writer|scoped|optimization|package-audit|recovery-path|readonly-scratch-sealed)$'
  if test "$mode" = qgroup; then selection+='|lifecycle: writer-quota-drift$'; fi
  cgroup=/sys/fs/cgroup/optional-quota-${hash:0:12}-$mode
  set +e
  env -i HOME=/nonexistent PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 TMPDIR="$scratch/$mode" \
    PI_SEMANTIC_LAB_ROOT="$capture/lifecycle" PI_SEMANTIC_RUNTIME="$source" \
    PI_PRIVATE_RELEASE="$release" PI_PRIVATE_ATTESTATION="$evidence/release-attestation.json" \
    PI_SEMANTIC_CGROUP="$cgroup" PI_PRIVATE_QUOTA_MODE="$mode" PI_QUOTA_LAB_ROOT="$capture/optional" \
    PI_STORAGE_LOW_QUOTA="$scratch/private-quota-low" \
    /bin/bash -c 'cd "$1"; exec timeout 600s ./node_modules/.bin/vitest run --config "$2" -t "$3"' \
    _ "$source" "$scratch/$mode/config.mjs" "$selection" > "$evidence/$mode.txt" 2>&1
  code=$?
  set -e
  printf '%s\n' "$code" > "$evidence/$mode.exit"
  cat "$evidence/$mode.txt"
  if test -d "$cgroup"; then
    find "$cgroup" -mindepth 1 -type d > "$evidence/$mode-groups-left.txt"
    test ! -s "$evidence/$mode-groups-left.txt"
    rmdir "$cgroup"
  fi
  # The fresh images retain exact failed/successful evidence; no run is deleted.
  sync
  cleanup
  test "$code" = 0
done
sha256sum "$original" > "$evidence/original-after.sha256"
cmp "$evidence/original-before.sha256" "$evidence/original-after.sha256"
bpftool -j prog show > "$evidence/programs-after.json"
bpftool -j link show > "$evidence/links-after.json"
printf '{"productionAdmission":false,"quotaEnabled":true,"quotaDisabled":true,"sourceHash":"%s"}\n' "$hash" > "$evidence/result.json"
tar -czf "$evidence.tar.gz" -C "$evidence" .
sha256sum "$evidence.tar.gz"
