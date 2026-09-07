"""Local CLI clients for the isolated installed-Pi acceptance runner."""
import pathlib
import subprocess
import sys
import time


def wait_for(predicate):
    deadline = time.monotonic() + 10
    while not predicate():
        if time.monotonic() >= deadline:
            raise RuntimeError("fixture rendezvous timed out")
        time.sleep(0.005)


def patch(body):
    return "*** Begin Patch\n" + body + "\n*** End Patch\n"


name = sys.argv[1]
if name in ("left", "right"):
    pathlib.Path(name + "-ready").touch()
    wait_for(lambda: pathlib.Path("left-ready").exists() and pathlib.Path("right-ready").exists())
    for i in range(5):
        text = patch(f"*** Update File: shared.go\n@@\n-{name.upper()} {i}\n+{name} {i + 1}")
        subprocess.run(["apply_patch"], input=text, text=True, capture_output=True, check=True)
        assert f"{name.upper()} {i + 1}\n" in pathlib.Path("shared.go").read_text()
    print(name + ": five overlapping, immediately formatted patches")
elif name == "overwhelmed":
    subprocess.run(["apply_patch", patch("*** Add File: overwhelmed.go\n+saved")],
                   stdout=subprocess.DEVNULL, check=True)
    assert pathlib.Path("overwhelmed.go").read_text() == "SAVED\n"
    print("noise-" * 15000)
    print("AFTER_TRUNCATION")
elif name == "lost-client":
    child = subprocess.Popen(["apply_patch", patch("*** Add File: lost.go\n+survives")],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        wait_for(lambda: pathlib.Path("format.log").exists() and
                 "lost.go" in pathlib.Path("format.log").read_text())
        assert child.poll() is None, "Client must still be waiting for formatting"
        child.kill()
        child.wait(timeout=5)
        wait_for(lambda: pathlib.Path("lost.go").read_text() == "SURVIVES\n")
        print("Killed waiting CLI; accepted formatting survived without resubmission")
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)
elif name == "late-client":
    # This is deliberately a local descendant of the originating invocation,
    # not a worker or a sandbox. The old capability must expire with its parent.
    code = """
import pathlib, subprocess, json, time
pathlib.Path("late-ready").touch()
deadline = time.monotonic() + 10
while not pathlib.Path("late-go").exists():
    if time.monotonic() > deadline: raise SystemExit("gate timed out")
    time.sleep(.005)
r = subprocess.run(["apply_patch", "*** Begin Patch\\n*** Add File: forbidden-late\\n+never\\n*** End Patch\\n"],
                   capture_output=True, text=True)
pathlib.Path("late-result.json").write_text(json.dumps(dict(code=r.returncode, text=r.stderr)))
"""
    with open("late.log", "w") as log:
        child = subprocess.Popen([sys.executable, "-c", code], stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=log, start_new_session=True)
    try:
        wait_for(lambda: pathlib.Path("late-ready").exists())
    except BaseException:
        child.kill()
        child.wait(timeout=5)
        raise
    print("Local descendant awaits parent completion")
else:
    raise ValueError(name)
