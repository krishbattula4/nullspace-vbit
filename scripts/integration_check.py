"""Run the client engine against the real backend, then scan the database for plaintext.

Usage, from the repository root, with the backend virtualenv active and Node 22 or newer:

    python scripts/integration_check.py

It uses a temporary SQLite database and a free local port, so it never touches your data.
"""
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
FRONTEND = ROOT / "frontend"
MARKER = b"NSPLAINTEXT"


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_for_health(url: str, server: subprocess.Popen) -> None:
    deadline = time.time() + 30
    while time.time() < deadline:
        if server.poll() is not None:
            raise RuntimeError("the backend exited during startup")
        try:
            with urllib.request.urlopen(f"{url}/health", timeout=2) as response:
                if response.status == 200:
                    return
        except OSError:
            time.sleep(0.2)
    raise RuntimeError("the backend did not become healthy in 30 seconds")


def scan_database(path: Path) -> tuple[int, list[str]]:
    """Return (values scanned, places where the plaintext marker was found)."""
    scanned = 0
    hits: list[str] = []
    connection = sqlite3.connect(path)
    try:
        query = "select name from sqlite_master where type='table'"
        tables = [r[0] for r in connection.execute(query)]
        for table in tables:
            cursor = connection.execute(f'select * from "{table}"')
            columns = [d[0] for d in cursor.description]
            for row in cursor:
                for column, value in zip(columns, row, strict=True):
                    if value is None:
                        continue
                    scanned += 1
                    raw = value if isinstance(value, bytes) else str(value).encode()
                    if MARKER in raw:
                        hits.append(f"{table}.{column}")
        rows = connection.execute("select count(*) from message_versions").fetchone()[0]
        print(f"message_versions rows in the database: {rows}")
    finally:
        connection.close()
    return scanned, hits


def main() -> int:
    npx = shutil.which("npx")
    if npx is None:
        print("npx was not found. Install Node 22 or newer.")
        return 2

    workdir = Path(tempfile.mkdtemp(prefix="nullspace-it-"))
    database = workdir / "integration.db"
    log_path = workdir / "backend.log"
    env = {
        **os.environ,
        "APP_ENV": "test",
        "DATABASE_URL": f"sqlite+aiosqlite:///{database.as_posix()}",
        "JWT_SECRET": "integration-secret-used-only-by-this-script",
        "BCRYPT_ROUNDS": "4",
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
            tests = subprocess.run(
                [npx, "vitest", "run", "-c", "vitest.integration.config.ts"],
                cwd=FRONTEND, env={**env, "VITE_ITEST_API": url},
            )
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()

    logs = log_path.read_bytes()
    scanned, hits = scan_database(database)
    print(f"database values scanned: {scanned}, plaintext hits: {len(hits)}")
    if hits:
        print("PLAINTEXT FOUND IN:", ", ".join(sorted(set(hits))))
    log_leak = MARKER in logs
    print(f"plaintext in server log: {'YES' if log_leak else 'no'}")
    lines = logs.decode("utf-8", "replace").splitlines()
    errors = [line for line in lines if " ERROR " in line or "Traceback" in line]
    print(f"server errors logged: {len(errors)}")
    for line in errors[:10]:
        print("   ", line)

    ok = tests.returncode == 0 and not hits and not log_leak and not errors
    if ok:
        shutil.rmtree(workdir, ignore_errors=True)
    else:
        print(f"kept for inspection: {workdir}")
    print("INTEGRATION CHECK PASSED" if ok else "INTEGRATION CHECK FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
