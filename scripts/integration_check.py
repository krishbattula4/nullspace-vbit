"""Run the client engine against the real backend, then scan for plaintext.

Two modes, both from the repository root with Node 22 or newer (it has a built-in WebSocket):

1. Local mode (default). Starts the backend on a temporary SQLite database and a free port:

       python scripts/integration_check.py

2. External mode. Tests a server that is already running, for example the Docker setup with
   PostgreSQL that the README describes:

       python scripts/integration_check.py --base-url http://localhost:8000 \\
           --postgres-dsn postgresql://nullspace:nullspace_dev_password@localhost:5432/nullspace \\
           --compose-logs

   It needs the `asyncpg` package for the PostgreSQL scan (it is in backend/requirements.txt).
"""
import argparse
import asyncio
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"
MARKER = b"NSPLAINTEXT"


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_for_health(url: str, server: subprocess.Popen | None, timeout: float = 90.0) -> None:
    """Wait until /health answers 200 AND reports a working database."""
    deadline = time.time() + timeout
    last = "no answer yet"
    while time.time() < deadline:
        if server is not None and server.poll() is not None:
            raise RuntimeError("the backend exited during startup")
        try:
            with urllib.request.urlopen(f"{url}/health", timeout=3) as response:
                body = json.loads(response.read().decode("utf-8"))
                if response.status == 200 and body.get("db") == "ok":
                    return
                last = str(body)
        except (OSError, ValueError) as exc:
            last = str(exc)
        time.sleep(0.5)
    raise RuntimeError(f"the backend did not become healthy in {timeout:.0f} seconds ({last})")


def scan_rows(
    table: str, columns: Sequence[str], rows: Iterable[Sequence[Any]]
) -> tuple[int, list[str]]:
    """Return (values scanned, 'table.column' places where the plaintext marker was found)."""
    scanned = 0
    hits: list[str] = []
    for row in rows:
        for column, value in zip(columns, row, strict=True):
            if value is None:
                continue
            scanned += 1
            binary = isinstance(value, bytes | bytearray | memoryview)
            raw = bytes(value) if binary else str(value).encode()
            if MARKER in raw:
                hits.append(f"{table}.{column}")
    return scanned, hits


def scan_database(path: Path) -> tuple[int, list[str]]:
    """Scan every table of a SQLite database."""
    scanned = 0
    hits: list[str] = []
    connection = sqlite3.connect(path)
    try:
        query = "select name from sqlite_master where type='table'"
        tables = [r[0] for r in connection.execute(query)]
        for table in tables:
            cursor = connection.execute(f'select * from "{table}"')
            columns = [d[0] for d in cursor.description]
            more, found = scan_rows(table, columns, cursor)
            scanned += more
            hits += found
        rows = connection.execute("select count(*) from message_versions").fetchone()[0]
        print(f"message_versions rows in the database: {rows}")
    finally:
        connection.close()
    return scanned, hits


async def _scan_postgres(dsn: str) -> tuple[int, list[str]]:
    import asyncpg  # imported here so local mode does not need it

    scanned = 0
    hits: list[str] = []
    connection = await asyncpg.connect(dsn)
    try:
        tables = [
            r["table_name"]
            for r in await connection.fetch(
                "select table_name from information_schema.tables "
                "where table_schema = 'public' and table_type = 'BASE TABLE'"
            )
        ]
        for table in tables:
            records = await connection.fetch(f'select * from "{table}"')
            if records:
                columns = list(records[0].keys())
                more, found = scan_rows(table, columns, (tuple(r.values()) for r in records))
                scanned += more
                hits += found
        count = await connection.fetchval("select count(*) from message_versions")
        print(f"message_versions rows in the database: {count}")
    finally:
        await connection.close()
    return scanned, hits


def scan_postgres(dsn: str) -> tuple[int, list[str]]:
    return asyncio.run(_scan_postgres(dsn))


def find_errors(log_text: str) -> list[str]:
    return [
        line for line in log_text.splitlines() if " ERROR " in line or "Traceback" in line
    ]


def run_vitest(npx: str, url: str, env: dict[str, str]) -> int:
    command = [npx, "vitest", "run", "-c", "vitest.integration.config.ts"]
    return subprocess.run(command, cwd=FRONTEND, env={**env, "VITE_ITEST_API": url}).returncode


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--base-url", help="test an already running server instead of starting one")
    parser.add_argument("--postgres-dsn", help="scan this PostgreSQL database for plaintext")
    parser.add_argument(
        "--compose-logs",
        action="store_true",
        help="read the backend log from `docker compose logs backend` (external mode)",
    )
    args = parser.parse_args(argv)
    if args.compose_logs and not args.base_url:
        parser.error("--compose-logs only makes sense together with --base-url")
    return args


def report(scanned: int | None, hits: list[str], log_text: str, tests_ok: bool, keep: str) -> int:
    if scanned is None:
        print("database scan: skipped (no database given)")
    else:
        print(f"database values scanned: {scanned}, plaintext hits: {len(hits)}")
    if hits:
        print("PLAINTEXT FOUND IN:", ", ".join(sorted(set(hits))))
    log_leak = MARKER.decode() in log_text
    print(f"plaintext in server log: {'YES' if log_leak else 'no'}")
    errors = find_errors(log_text)
    print(f"server errors logged: {len(errors)}")
    for line in errors[:10]:
        print("   ", line)
    ok = tests_ok and not hits and not log_leak and not errors
    if not ok and keep:
        print(keep)
    print("INTEGRATION CHECK PASSED" if ok else "INTEGRATION CHECK FAILED")
    return 0 if ok else 1


def run_external(args: argparse.Namespace, npx: str) -> int:
    """Test a server that is already running (for example the Docker setup)."""
    wait_for_health(args.base_url, None)
    print(f"server healthy on {args.base_url}")
    tests_ok = run_vitest(npx, args.base_url, dict(os.environ)) == 0

    scanned: int | None = None
    hits: list[str] = []
    if args.postgres_dsn:
        scanned, hits = scan_postgres(args.postgres_dsn)

    log_text = ""
    if args.compose_logs:
        logs = subprocess.run(
            ["docker", "compose", "logs", "--no-color", "--no-log-prefix", "backend"],
            cwd=ROOT, capture_output=True, text=True, check=False,
        )
        log_text = logs.stdout + logs.stderr
    return report(scanned, hits, log_text, tests_ok, "")


def run_local(npx: str) -> int:
    """Start the backend on a temporary SQLite database, test it, then scan the database."""
    workdir = Path(tempfile.mkdtemp(prefix="nullspace-it-"))
    database = workdir / "integration.db"
    log_path = workdir / "backend.log"
    env = {
        **os.environ,
        "APP_ENV": "test",
        "DATABASE_URL": f"sqlite+aiosqlite:///{database.as_posix()}",
        "JWT_SECRET": "integration-secret-used-only-by-this-script",
        "BCRYPT_ROUNDS": "4",
        "RATE_LIMIT_ENABLED": "false",
    }

    migrate = [sys.executable, "-m", "alembic", "upgrade", "head"]
    subprocess.run(migrate, cwd=BACKEND, env=env, check=True, capture_output=True)
    port = free_port()
    url = f"http://127.0.0.1:{port}"
    with log_path.open("w", encoding="utf-8") as log:
        command = [sys.executable, "-m", "uvicorn", "app.main:app"]
        command += ["--host", "127.0.0.1", "--port", str(port)]
        server = subprocess.Popen(
            command, cwd=BACKEND, env=env, stdout=log, stderr=subprocess.STDOUT
        )
        try:
            wait_for_health(url, server)
            print(f"backend running on {url}")
            tests_ok = run_vitest(npx, url, env) == 0
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()

    scanned, hits = scan_database(database)
    log_text = log_path.read_bytes().decode("utf-8", "replace")
    code = report(scanned, hits, log_text, tests_ok, f"kept for inspection: {workdir}")
    if code == 0:
        shutil.rmtree(workdir, ignore_errors=True)
    return code


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    npx = shutil.which("npx")
    if npx is None:
        print("npx was not found. Install Node 22 or newer.")
        return 2
    return run_external(args, npx) if args.base_url else run_local(npx)


if __name__ == "__main__":
    sys.exit(main())
