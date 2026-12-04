#!/bin/bash
# Native transport regression using an already hash-verified, sealed source.
# No image creation, formatting, workspace changes or host installation.
set -euo pipefail
hash=$1
[[ $hash =~ ^[a-f0-9]{64}$ ]] || exit 64
source=/lab/sources/private-result-$hash
evidence=/lab/evidence/private-host-tools-$hash
scratch=/lab/scratch/private-host-tools-$hash
test "$(btrfs property get -ts "$source" ro)" = "ro=true"
printf '%s  %s\n' "$hash" "/lab/inbox/private-result-$hash.tar" | sha256sum --check
mkdir -m 0755 "$evidence" "$scratch" "$scratch/runs"
bpftool -j prog show > "$evidence/programs-before.json"
bpftool -j link show > "$evidence/links-before.json"
cat > "$scratch/config.mjs" <<'CONFIG'
export default {
  cacheDir: `${process.env.TMPDIR}/vite`,
  test: { include: ["tests/lab/host-inference.lab.ts"], fileParallelism: false, testTimeout: 60000 },
};
CONFIG
cgroup=/sys/fs/cgroup/private-host-tools-${hash:0:12}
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
bpftool -j prog show > "$evidence/programs-after.json"
bpftool -j link show > "$evidence/links-after.json"
find "$cgroup" -mindepth 1 -maxdepth 1 -type d > "$evidence/groups-left.txt"
if test ! -s "$evidence/groups-left.txt"; then rmdir "$cgroup"; fi
cp -a "$scratch/runs" "$evidence/runs"
tar -czf "$evidence.tar.gz" -C "$evidence" .
sha256sum "$evidence.tar.gz"
test "$code" = 0
