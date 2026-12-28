#!/usr/bin/env python3
"""Throwaway-store recovery helper for the store-recovery live recipe.

Locates the e2e-live throwaway workspace's central store strictly by its
`.wsPath` sidecar (realpath of the workspace), never by guessing a hash
name and never touching any other store or profile. Subcommands:

  locate          print the matched runtime dir + store DB
  status          pre/post snapshot: dir listing, hashes, headers, log flags
  stop            SIGTERM then SIGKILL only the tracked pid (and a listener
                  it owns) from `.tmp/e2e-live/pid`; verify the port is free
  corrupt         refuse while anything listens; record pre-state, keep
                  natural sidecars (or create a garbage -wal fixture),
                  then overwrite the matched DB with non-SQLite bytes
  restart         relaunch the SAME throwaway profile on the SAME port with
                  a fresh server log / url / pid, exactly as
                  `scripts/e2e-live.sh up` launches it (cwd /tmp)
  check           post-recovery verdict: quarantine group(s) beside a fresh
                  DB, rebuild line in the server log, no activation failure
  cleanup-store   after evidence is copied and the rig is down, remove ONLY
                  the `.wsPath`-matched runtime store dir

Printed output is one JSON object per invocation, so evidence capture is
`... status > before.json`. With `--evidence-dir`, stop/corrupt/restart/
check also write a snapshot JSON there. Stdlib only.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_WORKSPACE = "/tmp/dsh-e2e-live-ws"
DEFAULT_PROFILE = "dsh-e2e-live"
DEFAULT_PORT = 18761
DEFAULT_DSH_SPEC = "@deepseek-ai/dsh@0.2.1-rc.2"
SQLITE_HEADER = b"SQLite format 3\x00"
CORRUPT_BYTES = (
    b"DSH-BETTER-EDIT CORRUPT-STORE E2E FIXTURE -- not a database\n"
    + b"corrupt-store-recovery\x00\xff" * 256
)
SIDECAR_SUFFIXES = ("-wal", "-shm", "-journal")
# Fixture sidecar is a garbage -shm, not -wal: observed live (and with
# node:sqlite directly) that SQLite deletes a -wal when the failed-open
# handle closes (openDb's catch closes before quarantineStore runs), so a
# -wal fixture never reaches quarantine; a lone garbage -shm survives to
# quarantine time and is grouped with the main DB.
FIXTURE_SHM_BYTES = (
    b"DSH-BETTER-EDIT CORRUPT-STORE E2E FIXTURE SHM -- not an SHM\n"
    + b"corrupt-shm-sidecar\x00\xff" * 128
)
URL_RE = re.compile(r"http://127\.0\.0\.1:\d+/\?token=[A-Za-z0-9_-]+")
REBUILD_RE = re.compile(r"Hash store failed to open, rebuilding:")
ACTIVATION_FAIL_RE = re.compile(r"did not activate|ValidationError")


def fail(message: str) -> int:
    print(json.dumps({"ok": False, "error": message}))
    return 1


def dsh_home(arg: str | None) -> Path:
    if arg:
        return Path(arg).expanduser()
    env = os.environ.get("DSH_HOME")
    if env:
        return Path(env).expanduser()
    return Path.home() / ".dsh"


def state_dir(arg: str | None) -> Path:
    if arg:
        return Path(arg).expanduser()
    env = os.environ.get("DSH_E2E_STATE")
    if env:
        return Path(env).expanduser()
    return REPO_ROOT / ".tmp" / "e2e-live"


def profile_of(arg: str | None) -> str:
    return arg or os.environ.get("DSH_E2E_PROFILE") or DEFAULT_PROFILE


def port_of(arg: int | None) -> int:
    if arg is not None:
        return arg
    return int(os.environ.get("DSH_E2E_PORT") or DEFAULT_PORT)


def spec_of(arg: str | None) -> str:
    return arg or os.environ.get("DSH_E2E_DSH") or DEFAULT_DSH_SPEC


def locate_runtime_dir(home: Path, workspace: str) -> Path:
    """The single runtime dir whose .wsPath sidecar is this workspace's realpath."""
    target = os.path.realpath(workspace)
    runtime_root = home / "plugins" / "dsh-better-edit" / "runtime"
    if not runtime_root.is_dir():
        raise LookupError(
            f"no runtime root under {runtime_root} yet — "
            "complete a browser read first so the store exists"
        )
    matches = []
    for sidecar in sorted(runtime_root.glob("*/.wsPath")):
        try:
            if sidecar.read_text(encoding="utf-8").strip() == target:
                matches.append(sidecar.parent)
        except OSError:
            continue
    if len(matches) != 1:
        raise LookupError(
            f"expected exactly 1 runtime dir with .wsPath={target!r} under "
            f"{runtime_root}, found {len(matches)}: {[str(m) for m in matches]}"
        )
    return matches[0]


def db_version(name: str) -> int:
    m = re.match(r"hash-store(?:-v(\d+))?\.sqlite$", name)
    return int(m.group(1)) if m and m.group(1) else 0


def fresh_db_candidates(runtime_dir: Path) -> list[Path]:
    return [
        p
        for p in runtime_dir.glob("hash-store*.sqlite")
        if ".corrupt-" not in p.name and p.is_file()
    ]


def locate_db(runtime_dir: Path) -> Path:
    candidates = fresh_db_candidates(runtime_dir)
    if not candidates:
        raise LookupError(f"no hash-store*.sqlite under {runtime_dir}")
    return sorted(candidates, key=lambda p: (db_version(p.name), p.name))[-1]


def sha256_of(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def file_info(path: Path) -> dict:
    head = b""
    try:
        with path.open("rb") as fh:
            head = fh.read(16)
    except OSError:
        pass
    return {
        "name": path.name,
        "size": path.stat().st_size if path.exists() else None,
        "sha256": sha256_of(path),
        "header_hex": head.hex(),
        "is_sqlite_header": head == SQLITE_HEADER,
    }


def dir_listing(runtime_dir: Path) -> list[dict]:
    return [file_info(p) for p in sorted(runtime_dir.iterdir()) if p.is_file()]


def quarantine_groups(runtime_dir: Path) -> dict[str, list[str]]:
    """Map each `.corrupt-<suffix>` group tail to the quarantined file names."""
    groups: dict[str, list[str]] = {}
    for p in sorted(runtime_dir.iterdir()):
        if ".corrupt-" not in p.name:
            continue
        tail = ".corrupt-" + p.name.split(".corrupt-", 1)[1]
        groups.setdefault(tail, []).append(p.name)
    return groups


def quick_check(db: Path) -> str:
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
        try:
            row = conn.execute("PRAGMA quick_check").fetchone()
            return str(row[0]) if row else "<no row>"
        finally:
            conn.close()
    except Exception as exc:  # corrupt/absent DBs land here; report, don't raise
        return f"error: {exc}"


def log_flags(server_log: Path) -> dict:
    text = server_log.read_text(encoding="utf-8", errors="replace") if server_log.is_file() else ""
    rebuild_lines = [ln.strip() for ln in text.splitlines() if REBUILD_RE.search(ln)]
    fail_lines = [ln.strip() for ln in text.splitlines() if ACTIVATION_FAIL_RE.search(ln)]
    return {
        "rebuild_line_count": len(rebuild_lines),
        "rebuild_lines": rebuild_lines[:3],
        "activation_failure_count": len(fail_lines),
        "activation_failure_lines": fail_lines[:3],
    }


def resolve(args) -> tuple[Path | None, Path | None, str | None]:
    try:
        runtime_dir = locate_runtime_dir(dsh_home(args.dsh_home), args.workspace)
        return runtime_dir, locate_db(runtime_dir), None
    except LookupError as exc:
        return None, None, str(exc)


def save_snapshot(evidence_dir: str | None, name: str, payload: dict) -> None:
    if not evidence_dir:
        return
    dest = Path(evidence_dir)
    dest.mkdir(parents=True, exist_ok=True)
    (dest / name).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


# ---------------------------------------------------------------- port / pid

def listeners_on(port: int) -> list[int]:
    # LISTEN only: plain `lsof -ti tcp:<port>` also returns browser/client
    # pids holding connections TO the port, which are not ours to kill.
    out = subprocess.run(
        ["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"],
        capture_output=True,
        text=True,
        check=False,
    )
    pids = []
    for tok in out.stdout.split():
        try:
            pids.append(int(tok))
        except ValueError:
            continue
    return pids


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except (ProcessLookupError, PermissionError):
        return False
    return True


def tracked_pid(state: Path) -> int | None:
    pid_file = state / "pid"
    if not pid_file.is_file():
        return None
    try:
        return int(pid_file.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def is_owned_by(listener: int, tracked: int) -> bool:
    """True when `listener` is `tracked` or a descendant of it."""
    p = listener
    seen = set()
    while p and p != 0 and p not in seen:
        if p == tracked:
            return True
        seen.add(p)
        out = subprocess.run(
            ["ps", "-o", "ppid=", "-p", str(p)], capture_output=True, text=True, check=False
        )
        try:
            p = int(out.stdout.strip() or 0)
        except ValueError:
            return False
    return False


# ---------------------------------------------------------------- commands

def cmd_locate(args) -> int:
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    print(json.dumps({"ok": True, "runtime_dir": str(runtime_dir), "db": str(db)}))
    return 0


def status_payload(args, runtime_dir: Path, db: Path) -> dict:
    state = state_dir(args.state)
    port = port_of(args.port)
    tracked = tracked_pid(state)
    listen_pids = listeners_on(port)
    payload = {
        "ok": True,
        "workspace": args.workspace,
        "runtime_dir": str(runtime_dir),
        "db": str(db),
        "port": port,
        "tracked_pid": tracked,
        "tracked_pid_alive": tracked is not None and pid_alive(tracked),
        "listen_pids": listen_pids,
        "listener_owned_by_tracked": bool(
            tracked is not None
            and any(is_owned_by(pid, tracked) for pid in listen_pids)
        ),
        "listeners": listen_pids,
        "listing": dir_listing(runtime_dir),
        "quarantine_groups": quarantine_groups(runtime_dir),
        "db_quick_check": quick_check(db),
    }
    payload.update(log_flags(state / "server.log"))
    return payload


def cmd_status(args) -> int:
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    payload = status_payload(args, runtime_dir, db)
    print(json.dumps(payload))
    save_snapshot(args.evidence_dir, "status.json", payload)
    return 0


def cmd_stop(args) -> int:
    state = state_dir(args.state)
    port = port_of(args.port)
    tracked = tracked_pid(state)
    listeners = listeners_on(port)
    targets: list[int] = []
    if tracked is not None and pid_alive(tracked):
        targets.append(tracked)
    for pid in listeners:
        if tracked is None:
            return fail(
                f"port {port} is held by pid {pid} but no tracked pid exists in "
                f"{state / 'pid'} — refusing to kill an untracked listener"
            )
        if not is_owned_by(pid, tracked):
            return fail(
                f"port {port} listener pid {pid} is not owned by tracked pid "
                f"{tracked} — refusing to kill a foreign process"
            )
        if pid not in targets:
            targets.append(pid)
    # Children first so the listener dies with its parent chain accounted for.
    ordered = sorted(targets, reverse=True)
    for pid in ordered:
        try:
            os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if not listeners_on(port) and not any(pid_alive(p) for p in ordered):
            break
        time.sleep(0.25)
    for pid in ordered:
        if pid_alive(pid):
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and listeners_on(port):
        time.sleep(0.25)
    remaining = listeners_on(port)
    payload = {
        "ok": not remaining,
        **({} if not remaining else {"error": f"port {port} still held by {remaining} after stop"}),
        "action": "SIGTERM (then SIGKILL) to tracked/owned pids only; "
        "profile and workspace untouched",
        "killed_pids": ordered,
        "port": port,
        "remaining_listeners": remaining,
        "profile_dir": str(dsh_home(args.dsh_home) / "profiles" / profile_of(args.profile)),
        "profile_preserved": (
            dsh_home(args.dsh_home) / "profiles" / profile_of(args.profile)
        ).exists(),
        "workspace_preserved": Path(args.workspace).exists(),
    }
    print(json.dumps(payload))
    save_snapshot(args.evidence_dir, "stop.json", payload)
    return 0 if payload["ok"] else 1


def cmd_corrupt(args) -> int:
    state = state_dir(args.state)
    port = port_of(args.port)
    listeners = listeners_on(port)
    if listeners:
        return fail(f"refusing to corrupt while pid(s) {listeners} listen on port {port} — run `stop` first")
    tracked = tracked_pid(state)
    if tracked is not None and pid_alive(tracked):
        return fail(f"refusing to corrupt while tracked pid {tracked} is alive — run `stop` first")
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    assert runtime_dir is not None and db is not None
    natural_sidecars = [
        file_info(Path(str(db) + suffix))
        for suffix in SIDECAR_SUFFIXES
        if Path(str(db) + suffix).exists()
    ]
    pre = {
        "ok": True,
        "runtime_dir": str(runtime_dir),
        "db": str(db),
        "pre_listing": dir_listing(runtime_dir),
        "pre_db": file_info(db),
        "natural_sidecars_present": natural_sidecars,
        "sidecar_fixture": {
            "mode": "natural" if natural_sidecars else "fixture-created",
            "natural_sidecars": natural_sidecars,
            "fixture_sidecar": None,
            "sidecars_beside_corrupt_db": natural_sidecars,
            "note": (
                "natural sidecar(s) kept beside the corrupt DB"
                if natural_sidecars
                else "no natural sidecar present; a garbage -shm fixture sidecar is created beside the corrupt DB"
            ),
        },
    }
    save_snapshot(args.evidence_dir, "pre-corrupt.json", pre)
    if not pre["pre_db"]["is_sqlite_header"]:
        return fail(f"refusing: {db} does not start with a SQLite header before corruption: {pre['pre_db']}")
    fixture_sidecar = None
    if not natural_sidecars:
        shm = Path(str(db) + "-shm")
        shm.write_bytes(FIXTURE_SHM_BYTES)
        fixture_sidecar = file_info(shm)
    with db.open("wb") as fh:
        fh.write(CORRUPT_BYTES)
    sidecars_beside = [
        file_info(Path(str(db) + suffix))
        for suffix in SIDECAR_SUFFIXES
        if Path(str(db) + suffix).exists()
    ]
    still_sqlite = file_info(db)["is_sqlite_header"]
    post = {
        **pre,
        "ok": not still_sqlite,
        **({} if not still_sqlite else {"error": "DB still has a SQLite header after corruption"}),
        "action": f"overwrote {db} ({len(CORRUPT_BYTES)} non-SQLite bytes); "
        "kept/created sidecar sibling(s) beside it (see sidecar_fixture) so "
        "the next open quarantines the whole sibling group",
        "sidecar_fixture": {
            "mode": "natural" if natural_sidecars else "fixture-created",
            "natural_sidecars": natural_sidecars,
            "fixture_sidecar": fixture_sidecar,
            "sidecars_beside_corrupt_db": sidecars_beside,
            "note": (
                "natural sidecar(s) kept beside the corrupt DB"
                if natural_sidecars
                else "garbage -shm fixture created beside the corrupt DB (no natural sidecar was present); a -wal fixture is deleted by SQLite on failed-open close before quarantine (observed live)"
            ),
        },
        "post_db": file_info(db),
        "post_listing": dir_listing(runtime_dir),
    }
    print(json.dumps({k: post[k] for k in ("ok", "runtime_dir", "db", "action",
                                           "sidecar_fixture", "post_db")}))
    save_snapshot(args.evidence_dir, "post-corrupt.json", post)
    return 0 if post["ok"] else 1


def cmd_restart(args) -> int:
    state = state_dir(args.state)
    port = port_of(args.port)
    profile = profile_of(args.profile)
    home = dsh_home(args.dsh_home)
    profile_dir = home / "profiles" / profile
    if not profile_dir.is_dir():
        return fail(f"throwaway profile {profile_dir} is gone — run `scripts/e2e-live.sh up` again instead")
    listeners = listeners_on(port)
    if listeners:
        return fail(f"refusing to restart: port {port} is held by {listeners}")
    state.mkdir(parents=True, exist_ok=True)
    log_path = state / "server.log"
    if args.evidence_dir and log_path.is_file():
        evidence = Path(args.evidence_dir)
        evidence.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(log_path, evidence / "server-before-restart.log")
    # Mirror `scripts/e2e-live.sh up`: cwd /tmp, npx child, pid + url state files.
    with log_path.open("wb") as log_fh:
        proc = subprocess.Popen(
            ["npx", "--yes", spec_of(args.dsh_spec), "--profile", profile,
             "--no-open", "--port", str(port)],
            cwd="/tmp",
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    (state / "pid").write_text(f"{proc.pid}\n", encoding="utf-8")
    url = None
    deadline = time.monotonic() + args.timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            tail = log_path.read_text(encoding="utf-8", errors="replace")[-2000:]
            return fail(f"restarted server exited early (code {proc.returncode}); log tail: {tail!r}")
        text = log_path.read_text(encoding="utf-8", errors="replace")
        match = URL_RE.search(text)
        if match:
            url = match.group(0)
            break
        time.sleep(1)
    if not url:
        return fail(f"restarted server printed no URL within {args.timeout}s — see {log_path}")
    flags = log_flags(log_path)
    if flags["activation_failure_count"]:
        return fail(f"restarted server log reports activation failure: {flags['activation_failure_lines']}")
    (state / "url").write_text(url + "\n", encoding="utf-8")
    payload = {
        "ok": True,
        "action": f"relaunched profile {profile!r} on port {port} (cwd /tmp, same npx spec as e2e-live.sh up)",
        "pid": proc.pid,
        "url": url,
        "server_log": str(log_path),
        "profile_dir": str(profile_dir),
        "pre_restart_log_preserved": bool(args.evidence_dir),
    }
    print(json.dumps(payload))
    save_snapshot(args.evidence_dir, "restart.json", payload)
    return 0


def cmd_check(args) -> int:
    state = state_dir(args.state)
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    assert runtime_dir is not None and db is not None
    groups = quarantine_groups(runtime_dir)
    fresh = file_info(db)
    flags = log_flags(state / "server.log")
    # Fixture identity from corrupt evidence, when available: the sidecar(s)
    # that sat beside the corrupt DB. Stale = a file still at an original
    # sidecar name with the recorded fixture/natural sha256; a fresh DB's
    # own new WAL (different bytes) at that name is not stale.
    fixture_info = None
    fixture_hashes: dict[str, str] = {}
    if args.evidence_dir:
        post_path = Path(args.evidence_dir) / "post-corrupt.json"
        if post_path.is_file():
            try:
                fixture_info = json.loads(post_path.read_text(encoding="utf-8")).get("sidecar_fixture")
            except (OSError, ValueError):
                fixture_info = None
    if fixture_info:
        recorded = list(fixture_info.get("sidecars_beside_corrupt_db") or [])
        if fixture_info.get("fixture_sidecar"):
            recorded.append(fixture_info["fixture_sidecar"])
        for rec in recorded:
            if rec.get("name") and rec.get("sha256"):
                fixture_hashes[rec["name"]] = rec["sha256"]
    # Prefer the newest group that both holds the main DB and a sidecar:
    # earlier quarantine groups from prior cycles/runs may still sit in
    # this persistent runtime dir (and a -wal-only group has no sidecar).
    main_group_tail = None
    quarantined_sidecars: list[str] = []
    main_groups = [
        (tail, names) for tail, names in sorted(groups.items())
        if any(n.startswith(db.name + ".corrupt-") for n in names)
    ]
    chosen = None
    for tail, names in main_groups:
        sibs = [n for n in names if any(n == db.name + suffix + tail for suffix in SIDECAR_SUFFIXES)]
        if sibs:
            chosen = (tail, sibs)
    if chosen is None and main_groups:
        chosen = (main_groups[-1][0], [])
    if chosen is not None:
        main_group_tail, quarantined_sidecars = chosen
    stale_sidecars = []
    fresh_sidecars_at_original_names = []
    for suffix in SIDECAR_SUFFIXES:
        original = Path(str(db) + suffix)
        if not original.exists():
            continue
        info = file_info(original)
        expected_sha = fixture_hashes.get(info["name"])
        if expected_sha is not None and info["sha256"] == expected_sha:
            stale_sidecars.append(info)
        else:
            fresh_sidecars_at_original_names.append(info)
    payload = {
        "ok": True,
        "workspace": args.workspace,
        "runtime_dir": str(runtime_dir),
        "fresh_db": str(db),
        "fresh_db_info": fresh,
        "fresh_db_quick_check": quick_check(db),
        "quarantine_groups": groups,
        "quarantined_main_present": any(
            name.startswith(db.name + ".corrupt-")
            for names in groups.values() for name in names
        ),
        "quarantine_group_tail": main_group_tail,
        "quarantined_sidecars": quarantined_sidecars,
        "quarantined_sidecar_present": bool(quarantined_sidecars),
        "sidecar_fixture": fixture_info,
        "stale_sidecars_at_original_names": stale_sidecars,
        "fresh_sidecars_at_original_names": fresh_sidecars_at_original_names,
        **flags,
    }
    # The open-path log line fires when DatabaseSync open itself throws
    # NOTADB; the isHealthy() path quarantines silently. Either way the
    # quarantine group + fresh healthy DB are the invariant; the log line
    # is reported, not required.
    problems = []
    if not payload["quarantined_main_present"]:
        problems.append("no quarantined main DB (hash-store-v*.sqlite.corrupt-<suffix>) beside the store")
    if not payload["quarantined_sidecar_present"]:
        problems.append("no sidecar quarantined in the same .corrupt-<suffix> group as the main DB")
    if stale_sidecars:
        problems.append(f"stale fixture sidecar(s) remain at original name(s): {[s['name'] for s in stale_sidecars]}")
    if not fresh["is_sqlite_header"] or not fresh["size"]:
        problems.append("fresh DB missing, empty, or lacks a SQLite header")
    if payload["fresh_db_quick_check"] != "ok":
        problems.append(f"fresh DB quick_check is {payload['fresh_db_quick_check']!r}, expected 'ok'")
    if flags["activation_failure_count"]:
        problems.append(f"activation failure in log: {flags['activation_failure_lines']}")
    payload["ok"] = not problems
    payload["problems"] = problems
    print(json.dumps(payload))
    save_snapshot(args.evidence_dir, "post-recovery.json", payload)
    return 0 if payload["ok"] else 1


def cmd_cleanup_store(args) -> int:
    evidence = Path(args.evidence_dir) if args.evidence_dir else None
    if evidence is None or not (evidence.is_dir() and any(evidence.iterdir())):
        return fail(f"evidence dir {evidence} missing/empty — copy proof artifacts there first")
    if not args.yes:
        return fail("refusing without --yes: pass --yes after evidence is copied and the rig is down")
    port = port_of(args.port)
    listeners = listeners_on(port)
    if listeners:
        return fail(f"refusing to remove a store while pid(s) {listeners} listen on port {port} — run `scripts/e2e-live.sh down` first")
    try:
        runtime_dir = locate_runtime_dir(dsh_home(args.dsh_home), args.workspace)
    except LookupError as exc:
        return fail(str(exc))
    shutil.rmtree(runtime_dir)
    payload = {
        "ok": not runtime_dir.exists(),
        "action": f"removed only the .wsPath-matched runtime store dir {runtime_dir}",
        "removed": str(runtime_dir),
        "still_exists": runtime_dir.exists(),
    }
    if payload["still_exists"]:
        payload["error"] = f"{runtime_dir} still exists after removal"
    print(json.dumps(payload))
    return 0 if payload["ok"] else 1


def add_common(p: argparse.ArgumentParser) -> None:
    p.add_argument("--workspace", default=os.environ.get("DSH_E2E_WORKSPACE") or DEFAULT_WORKSPACE)
    p.add_argument("--dsh-home", default=None)
    p.add_argument("--state", default=None)
    p.add_argument("--port", type=int, default=None)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("locate")
    add_common(p)
    p.set_defaults(fn=cmd_locate)

    p = sub.add_parser("status")
    add_common(p)
    p.add_argument("--evidence-dir", default=None)
    p.set_defaults(fn=cmd_status)

    p = sub.add_parser("stop")
    add_common(p)
    p.add_argument("--profile", default=None)
    p.add_argument("--evidence-dir", default=None)
    p.set_defaults(fn=cmd_stop)

    p = sub.add_parser("corrupt")
    add_common(p)
    p.add_argument("--evidence-dir", default=None)
    p.set_defaults(fn=cmd_corrupt)

    p = sub.add_parser("restart")
    add_common(p)
    p.add_argument("--profile", default=None)
    p.add_argument("--dsh-spec", default=None)
    p.add_argument("--evidence-dir", default=None)
    p.add_argument("--timeout", type=float, default=60)
    p.set_defaults(fn=cmd_restart)

    p = sub.add_parser("check")
    add_common(p)
    p.add_argument("--evidence-dir", default=None)
    p.set_defaults(fn=cmd_check)

    p = sub.add_parser("cleanup-store")
    add_common(p)
    p.add_argument("--evidence-dir", required=True)
    p.add_argument("--yes", action="store_true")
    p.set_defaults(fn=cmd_cleanup_store)

    args = parser.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
