#!/bin/bash
set -euo pipefail
umask 022 # Public fixture ancestors must be traversable by the lab identity.
hash=$1
test_args=()
configuration=private-launcher.config.mjs
case ${2:-all} in
  all) ;;
  resources) test_args=(-t 'resources|cancel-research|research-host-kill') ;;
  writers) test_args=(-t 'writer') ;;
  structures) test_args=(-t 'structure|worklist') ;;
  scopes) test_args=(-t 'lifecycle: (scoped|structure-fail-fast)') ;;
  commands) test_args=(-t 'lifecycle: commands') ;;
  optimization) test_args=(-t 'lifecycle: (commands|optimization|package-audit)') ;;
  settlement-preflight) test_args=(-t 'lifecycle: (proposal-|writer$|optimization$|scoped$)') ;;
  verification-admission) test_args=(-t 'lifecycle: (writer|proposal-topology|verification-.*)$') ;;
  verification-final) test_args=(-t 'lifecycle: (writer|proposal-topology|verification-.*|cancel-finalizer|cancel-second-finalizer|writer-cancel-finalizer|structure-cancel-finalizer|writer-worklist-finalizer)$') ;;
  settlement) test_args=(-t 'lifecycle: (goal|execute-plan|research|package-audit|writer|proposal-topology|optimization|scoped|verification-failure|verification-cancel|settlement-.*)$') ;;
  settlement-final) test_args=(-t '(lifecycle: (goal|execute-plan|research|package-audit|writer|proposal-topology|optimization|scoped|verification-failure|verification-cancel|settlement-.*)$|native host inference:)') ;;
  *) echo "Unknown private lifecycle selection" >&2; exit 64 ;;
esac
source=/lab/sources/private-result-$hash
evidence=/lab/evidence/private-result-lifecycle-$hash
scratch=/lab/scratch/private-result-lifecycle-$hash
# Read an already detached disposable experiment image, never a VM runtime
# disk. Test only a newly created CoW copy: no formatting or source mutation.
original=/lab/scratch/host-inference-473fc6fd51cbf36c4a7202f806206efe0a53f8f0638b2990f029e0b90a072670/capture.raw
test -f "$original"
test -z "$(losetup -j "$original")"
mkdir -m 0755 "$evidence" "$scratch"
sha256sum "$original" > "$evidence/original-before.sha256"
image="$scratch/capture.raw"
test ! -e "$image"
cp --reflink=always "$original" "$image"
capture=/lab/private-result-capture-${hash:0:12}
mkdir -m 0755 "$capture"
loop=$(losetup --find --show "$image")
cleanup() {
  if mountpoint -q "$capture"; then umount "$capture"; fi
  losetup -d "$loop"
}
trap cleanup EXIT
mount -o noatime "$loop" "$capture"
findmnt "$capture" > "$evidence/mount.txt"
release_hash=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["releaseHash"][7:])' "$source/dist/release.json")
release_parent=/lab/private-result-release-${hash:0:12}
release="$release_parent/$release_hash"
mkdir -m 0755 "$release_parent"
btrfs subvolume create "$release"
cp -a --reflink=auto "$source/dist/." "$release/"
/usr/bin/node "$source/test-native/tests/lab/private-launch-seal.js" "$release" "$source" "$evidence" > "$evidence/release-seal.txt" 2>&1
btrfs property set -ts "$release" ro true
mkdir -m 0755 "$capture/result-launch"
cgroup=/sys/fs/cgroup/private-result-${hash:0:12}
test ! -e "$cgroup"
cp "$source/tests/lab/$configuration" "$scratch/launcher.config.mjs"
set +e
env -i HOME=/nonexistent PATH=/usr/bin LANG=C.UTF-8 PI_OFFLINE=1 TMPDIR="$scratch" \
  PI_SEMANTIC_LAB_ROOT="$capture/result-launch" PI_SEMANTIC_RUNTIME="$source" \
  PI_PRIVATE_RELEASE="$release" PI_PRIVATE_ATTESTATION="$evidence/release-attestation.json" PI_SEMANTIC_CGROUP="$cgroup" \
  /bin/bash -c 'cd "$1"; exec timeout 2400s ./node_modules/.bin/vitest run --config "$2" "${@:3}"' _ "$source" "$scratch/launcher.config.mjs" "${test_args[@]}" \
  > "$evidence/launcher.txt" 2>&1
code=$?
set -e
printf '%s\n' "$code" > "$evidence/launcher.exit"
if test -d "$cgroup"; then
  find "$cgroup" -mindepth 1 -maxdepth 1 -type d > "$evidence/groups-left.txt"
  if test ! -s "$evidence/groups-left.txt"; then rmdir "$cgroup"; fi
fi
# Bounded opaque capture after drain. No privileged SQLite/evidence parsing.
python3 - "$capture/result-launch" "$evidence" <<'PY'
import pathlib,sys,os,stat,tarfile,io,json
root,evidence=map(pathlib.Path,sys.argv[1:])
linked=[]
with tarfile.open(evidence/'capture-files.tar','w') as archive:
 for p in root.rglob('*'):
  if p.is_symlink() or not p.is_file():continue
  fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
  try:
   s=os.fstat(fd)
   assert stat.S_ISREG(s.st_mode) and s.st_size<8*1024**2
   data=os.read(fd,s.st_size+1);assert len(data)==s.st_size
  finally:os.close(fd)
  item=tarfile.TarInfo(str(p.relative_to(root)));item.size=len(data);item.mode=0o600
  # Interrupted atomic publication can retain both its temporary and final
  # hard-link names. Capture inert bytes for each name, never archive links or
  # interpret a partially published record as accepted evidence.
  if s.st_nlink!=1:linked.append({'path':item.name,'links':s.st_nlink,'inode':s.st_ino})
  archive.addfile(item,io.BytesIO(data))
(evidence/'partial-linked-files.json').write_text(json.dumps(linked))
PY
cleanup
trap - EXIT
sha256sum "$original" > "$evidence/original-after.sha256"
cmp "$evidence/original-before.sha256" "$evidence/original-after.sha256"
tar -czf "$evidence.tar.gz" -C "$evidence" .
sha256sum "$evidence.tar.gz"
cat "$evidence/launcher.txt"
test "$code" = 0
