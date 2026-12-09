"""The integration check script decides whether plaintext leaked, so its own logic is tested."""
import importlib.util
import json
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "integration_check.py"
spec = importlib.util.spec_from_file_location("integration_check", SCRIPT)
assert spec and spec.loader
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

MARKER = b"NSPLAINTEXT"


def test_scan_rows_finds_the_marker_in_bytes_text_and_memoryviews() -> None:
    rows = [
        (b"\x00\x01" + MARKER + b" secret", "fine"),
        (None, "a NSPLAINTEXT hello"),
        (memoryview(b"xx" + MARKER), 7),
        (b"\x00\x01\x02", "clean"),
    ]
    scanned, hits = check.scan_rows("message_versions", ["ciphertext", "note"], rows)
    assert scanned == 7  # the None value is not counted
    assert sorted(hits) == [
        "message_versions.ciphertext",
        "message_versions.ciphertext",
        "message_versions.note",
    ]


def test_scan_rows_reports_nothing_for_clean_data() -> None:
    scanned, hits = check.scan_rows("t", ["a", "b"], [(b"\x00" * 64, "hello"), (1, 2)])
    assert scanned == 4 and hits == []


def test_sqlite_scan_catches_a_planted_value_and_passes_a_clean_database(tmp_path: Path) -> None:
    dirty = tmp_path / "dirty.db"
    connection = sqlite3.connect(dirty)
    connection.execute("create table message_versions (ciphertext blob, note text)")
    connection.execute("insert into message_versions values (?, ?)", (b"\x00" + MARKER, "ok"))
    connection.commit()
    connection.close()
    scanned, hits = check.scan_database(dirty)
    assert scanned == 2 and hits == ["message_versions.ciphertext"]

    clean = tmp_path / "clean.db"
    connection = sqlite3.connect(clean)
    connection.execute("create table message_versions (ciphertext blob, note text)")
    connection.execute("insert into message_versions values (?, ?)", (b"\x00\x01\x02", "ok"))
    connection.commit()
    connection.close()
    assert check.scan_database(clean) == (2, [])


def test_find_errors_matches_errors_and_tracebacks_but_not_warnings() -> None:
    text = "\n".join(
        [
            "2026-12-09 10:00:00 INFO nullspace: starting",
            "2026-12-09 10:00:01 WARNING nullspace.ws: slow client",
            "2026-12-09 10:00:02 ERROR nullspace.ws: boom",
            "Traceback (most recent call last):",
        ]
    )
    assert len(check.find_errors(text)) == 2


def test_report_fails_on_any_problem_and_passes_only_when_everything_is_clean() -> None:
    assert check.report(10, [], "all quiet", True, "") == 0
    assert check.report(10, ["messages.x"], "all quiet", True, "") == 1
    assert check.report(10, [], "leaked NSPLAINTEXT here", True, "") == 1
    assert check.report(10, [], "2026-12-09 10:00:02 ERROR nullspace: boom", True, "") == 1
    assert check.report(10, [], "all quiet", False, "") == 1
    assert check.report(None, [], "all quiet", True, "") == 0  # no database given: skipped


def test_arguments_compose_logs_needs_an_external_server() -> None:
    assert check.parse_args([]).base_url is None
    ok = check.parse_args(["--base-url", "http://localhost:8000", "--compose-logs"])
    assert ok.compose_logs and ok.base_url == "http://localhost:8000"
    with pytest.raises(SystemExit):
        check.parse_args(["--compose-logs"])


class _Health(BaseHTTPRequestHandler):
    bodies: list[dict] = []

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        body = self.bodies.pop(0) if len(self.bodies) > 1 else self.bodies[0]
        payload = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args: object) -> None:
        return


def _serve(bodies: list[dict]) -> tuple[HTTPServer, str]:
    handler = type("Handler", (_Health,), {"bodies": bodies})
    server = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_port}"


def test_wait_for_health_requires_a_working_database() -> None:
    # first the database is down, then it comes up: the wait must not return early
    down = {"status": "ok", "db": "unavailable: OSError"}
    server, url = _serve([down, {"status": "ok", "db": "ok"}])
    try:
        check.wait_for_health(url, None, timeout=10)
    finally:
        server.shutdown()


def test_wait_for_health_gives_up_when_the_database_never_comes_up() -> None:
    server, url = _serve([{"status": "ok", "db": "unavailable: OSError"}])
    try:
        with pytest.raises(RuntimeError, match="did not become healthy"):
            check.wait_for_health(url, None, timeout=1.5)
    finally:
        server.shutdown()
