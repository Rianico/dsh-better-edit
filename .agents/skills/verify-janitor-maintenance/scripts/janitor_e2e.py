#!/usr/bin/env python3
"""Throwaway-store helper for the janitor-maintenance live recipe.

Locates the e2e-live throwaway workspace's central store strictly by its
`.wsPath` sidecar (realpath of the workspace), never by guessing a hash
name. Subcommands: `locate`, `status`, `seed`, `wait-stamp`, `wait-notice`,
`cleanup-store`. Read-only commands open sqlite with `mode=ro`; only `seed`
writes (one marked `file_undo` row) and only `cleanup-store --yes` removes a
runtime store directory (and only the `.wsPath`-matched throwaway one).

Printed output is one JSON object per invocation (poll loops print only the
final object), so evidence capture is `... status > before.json`.
"""

import argparse
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
SEEDED_SESSION_ID = "janitor-e2e-seed"
SEEDED_UPDATED_AT = 0
META_KEY = "janitor_last_run_ms"
NOTICE_RE = re.compile(r"dsh-better-edit: janitor pass deleted expiredUndo=1; compaction=")


def fail(message: str) -> int:
    print(json.dumps({"ok": False, "error": message}))
    return 1


def port_of(arg: int | None) -> int:
    if arg is not None:
        return arg
    return int(os.environ.get("DSH_E2E_PORT") or 18761)


def listeners_on(port: int) -> list[int]:
    # LISTEN only: client sockets (e.g. browser CLOSED fds) are not listeners.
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


def dsh_home(arg: str | None) -> Path:
    if arg:
        return Path(arg).expanduser()
    env = os.environ.get("DSH_HOME")
    if env:
        return Path(env).expanduser()
    return Path.home() / ".dsh"


def locate_runtime_dir(home: Path, workspace: str) -> Path | None:
    """The single runtime dir whose .wsPath sidecar is this workspace's realpath."""
    target = os.path.realpath(workspace)
    runtime_root = home / "plugins" / "dsh-better-edit" / "runtime"
    if not runtime_root.is_dir():
        return None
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


def locate_db(runtime_dir: Path) -> Path:
    candidates = [
        p
        for p in runtime_dir.glob("hash-store*.sqlite")
        if ".corrupt-" not in p.name and p.is_file()
    ]

    def version(p: Path) -> int:
        m = re.match(r"hash-store(?:-v(\d+))?\.sqlite$", p.name)
        return int(m.group(1)) if m and m.group(1) else 0

    if not candidates:
        raise LookupError(f"no hash-store*.sqlite under {runtime_dir}")
    return sorted(candidates, key=lambda p: (version(p), p.name))[-1]


def connect_ro(db: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)


def read_state(db: Path, server_log: Path) -> dict:
    conn = connect_ro(db)
    try:
        total = conn.execute("SELECT COUNT(*) FROM file_undo").fetchone()[0]
        seeded = conn.execute(
            "SELECT COUNT(*) FROM file_undo WHERE session_id = ?", (SEEDED_SESSION_ID,)
        ).fetchone()[0]
        seeded_rows = conn.execute(
            "SELECT path, session_id, updated_at FROM file_undo WHERE session_id = ?",
            (SEEDED_SESSION_ID,),
        ).fetchall()
        stamp_row = conn.execute(
            "SELECT value FROM meta WHERE key = ?", (META_KEY,)
        ).fetchone()
        # Default undo_ttl_s is 604800 (7 days); any OTHER row already past it
        # would also be swept, so the `expiredUndo=1` notice assertion needs
        # this to be 0 before seeding (see SKILL.md Gotchas).
        cutoff = int(time.time() * 1000) - 604800 * 1000
        other_expired = conn.execute(
            "SELECT COUNT(*) FROM file_undo WHERE updated_at < ? AND session_id IS NOT ?",
            (cutoff, SEEDED_SESSION_ID),
        ).fetchone()[0]
    finally:
        conn.close()
    notices = []
    if server_log.is_file():
        for line in server_log.read_text(encoding="utf-8", errors="replace").splitlines():
            if NOTICE_RE.search(line):
                notices.append(line.strip())
    return {
        "file_undo_total": total,
        "seeded_count": seeded,
        "seeded_rows": [
            {"path": r[0], "session_id": r[1], "updated_at": r[2]} for r in seeded_rows
        ],
        "janitor_last_run_ms": stamp_row[0] if stamp_row else None,
        "other_expired_undo_count": other_expired,
        "notice_count": len(notices),
        "notice_lines": notices,
    }


def resolve(args) -> tuple[Path | None, Path | None, str | None]:
    """Return (runtime_dir, db, error)."""
    try:
        runtime_dir = locate_runtime_dir(dsh_home(args.dsh_home), args.workspace)
        if runtime_dir is None:
            return None, None, (
                f"no runtime root under {dsh_home(args.dsh_home)} yet — "
                "complete a browser read first so the store exists"
            )
        return runtime_dir, locate_db(runtime_dir), None
    except LookupError as exc:
        return None, None, str(exc)


def status_payload(args, runtime_dir: Path, db: Path) -> dict:
    payload = {
        "ok": True,
        "workspace": args.workspace,
        "runtime_dir": str(runtime_dir),
        "db": str(db),
        "server_log": str(args.server_log),
    }
    payload.update(read_state(db, Path(args.server_log)))
    return payload


def cmd_locate(args) -> int:
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    print(json.dumps({"ok": True, "runtime_dir": str(runtime_dir), "db": str(db)}))
    return 0


def cmd_status(args) -> int:
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    print(json.dumps(status_payload(args, runtime_dir, db)))
    return 0


def cmd_seed(args) -> int:
    runtime_dir, db, error = resolve(args)
    if error:
        return fail(error)
    before = read_state(db, Path(args.server_log))
    seeded_path = str(Path(os.path.realpath(args.workspace)) / "notes.txt")
    conn = sqlite3.connect(str(db), timeout=15)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(file_undo)")}
        required = {"path", "session_id", "content", "bom", "ending", "hashes",
                    "result_content", "updated_at"}
        missing = required - columns
        if missing:
            return fail(f"file_undo missing columns {sorted(missing)}; has {sorted(columns)}")
        values = {
            "path": seeded_path,
            "session_id": SEEDED_SESSION_ID,
            "content": "janitor-e2e-seed\n",
            "bom": "",
            "ending": "\n",
            "hashes": "[]",
            "result_content": "janitor-e2e-seed\n",
            "effective_ending": "\n",
            "pre_image_mixed": 0,
            "migrated_from": None,
            "migrated_from_bom": None,
            "snapshot_hash": None,
            "transaction_id": None,
            "updated_at": SEEDED_UPDATED_AT,
        }
        cols = [c for c in values if c in columns]
        conn.execute(
            f"INSERT INTO file_undo ({', '.join(cols)}) "
            f"VALUES ({', '.join('?' for _ in cols)}) "
            "ON CONFLICT(session_id, path) DO UPDATE SET "
            + ", ".join(f"{c}=excluded.{c}" for c in cols if c not in ("path", "session_id")),
            [values[c] for c in cols],
        )
        conn.commit()
    finally:
        conn.close()
    after = read_state(db, Path(args.server_log))
    seed_ok = after["seeded_count"] == 1
    print(json.dumps({
        "ok": seed_ok,
        **({} if seed_ok else {"error": "seed did not land (seeded_count != 1)"}),
        "action": f"upserted 1 file_undo row session_id={SEEDED_SESSION_ID} "
                  f"path={seeded_path} updated_at=0 in {db}",
        "before_seeded_count": before["seeded_count"],
        "after_seeded_count": after["seeded_count"],
        "before_file_undo_total": before["file_undo_total"],
        "after_file_undo_total": after["file_undo_total"],
        "janitor_last_run_ms": after["janitor_last_run_ms"],
    }))
    return 0 if seed_ok else 1


def poll_until(args, predicate, timeout: float) -> dict | None:
    deadline = time.monotonic() + timeout
    last = None
    while True:
        runtime_dir, db, error = resolve(args)
        if error:
            last = {"ok": False, "error": error}
        else:
            last = status_payload(args, runtime_dir, db)
            if predicate(last):
                return last
        if time.monotonic() >= deadline:
            return None if last is None or last.get("ok") else last
        time.sleep(0.5)


def cmd_wait_stamp(args) -> int:
    result = poll_until(args, lambda s: s.get("janitor_last_run_ms") is not None, args.timeout)
    if result is None:
        return fail(f"timed out after {args.timeout}s waiting for {META_KEY} stamp")
    print(json.dumps(result))
    return 0 if result.get("ok") else 1


def cmd_wait_notice(args) -> int:
    def done(s: dict) -> bool:
        if not s.get("ok"):
            return False
        if s["seeded_count"] != 0 or s["notice_count"] < 1:
            return False
        if args.since_stamp is not None and s["janitor_last_run_ms"] == args.since_stamp:
            return False
        return True

    result = poll_until(args, done, args.timeout)
    if result is None:
        runtime_dir, db, error = resolve(args)
        last = status_payload(args, runtime_dir, db) if not error else {"ok": False, "error": error}
        print(json.dumps({**last, "ok": False,
                          "error": f"timed out after {args.timeout}s waiting for "
                                   "seeded_count=0 + changed stamp + >=1 notice"}))
        return 1
    print(json.dumps(result))
    return 0 if result.get("ok") else 1


def cmd_cleanup_store(args) -> int:
    evidence = Path(args.evidence_dir)
    if not (evidence.is_dir() and any(evidence.iterdir())):
        return fail(f"evidence dir {evidence} missing/empty — copy proof artifacts there first")
    if not args.yes:
        return fail("refusing without --yes: pass --yes after evidence is copied")
    port = port_of(args.port)
    listeners = listeners_on(port)
    if listeners:
        return fail(f"refusing to remove a store while pid(s) {listeners} listen on port {port} — run `scripts/e2e-live.sh down` first")
    runtime_dir, _db, error = resolve(args)
    if error:
        return fail(error)
    # Final guard: the dir being removed must still carry our sidecar.
    sidecar = (runtime_dir / ".wsPath").read_text(encoding="utf-8").strip()
    if sidecar != os.path.realpath(args.workspace):
        return fail(f"refusing: {runtime_dir}/.wsPath={sidecar!r} != {args.workspace!r}")
    shutil.rmtree(runtime_dir)
    print(json.dumps({
        "ok": True,
        "action": f"removed throwaway runtime store dir {runtime_dir}",
        "evidence_dir_preserved": str(evidence),
    }))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", default="/tmp/dsh-e2e-live-ws")
    parser.add_argument("--dsh-home", default=None,
                        help="default: $DSH_HOME or ~/.dsh")
    parser.add_argument("--server-log", default=str(REPO_ROOT / ".tmp/e2e-live/server.log"))
    parser.add_argument("--port", type=int, default=None,
                        help="rig port for the cleanup-store listener guard; default: $DSH_E2E_PORT or 18761")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("locate")
    sub.add_parser("status")
    sub.add_parser("seed")
    p = sub.add_parser("wait-stamp")
    p.add_argument("--timeout", type=float, default=30)
    p = sub.add_parser("wait-notice")
    p.add_argument("--timeout", type=float, default=60)
    p.add_argument("--since-stamp", default=None,
                   help="require the stamp to differ from this pre-seed value")
    p = sub.add_parser("cleanup-store")
    p.add_argument("--evidence-dir", required=True)
    p.add_argument("--yes", action="store_true")
    args = parser.parse_args()
    return {
        "locate": cmd_locate,
        "status": cmd_status,
        "seed": cmd_seed,
        "wait-stamp": cmd_wait_stamp,
        "wait-notice": cmd_wait_notice,
        "cleanup-store": cmd_cleanup_store,
    }[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
