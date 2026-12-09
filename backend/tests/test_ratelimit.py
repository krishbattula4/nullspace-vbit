"""Unit tests for the sliding-window RateLimiter and client IP extraction."""
from types import SimpleNamespace

from starlette.requests import Request

from app.core.config import get_settings
from app.core.ratelimit import RateLimiter, get_client_ip


def _make_clock(start: float = 1000.0):
    now = [start]

    def clock() -> float:
        return now[0]

    def advance(delta: float) -> None:
        now[0] += delta

    return clock, advance


def _make_request(client_host: str = "198.51.100.10", xff: str | None = None) -> Request:
    headers: list[tuple[bytes, bytes]] = []
    if xff is not None:
        headers.append((b"x-forwarded-for", xff.encode("latin-1")))
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/",
        "headers": headers,
        "client": (client_host, 12345),
        "scheme": "http",
        "server": ("testserver", 80),
    }
    return Request(scope)


def test_sliding_window_exact_limit_retry_after_and_recovery() -> None:
    """a. Exactly limit hits pass; next fails with accurate retry_after; recovers after window."""
    clock, advance = _make_clock(100.0)
    rl = RateLimiter(clock=clock)

    # First hit at t=100, second at t=110, third at t=120 (limit=3, window=60)
    assert rl.hit("b", "k", 3, 60) == (True, 0)
    advance(10.0)
    assert rl.hit("b", "k", 3, 60) == (True, 0)
    advance(10.0)
    assert rl.hit("b", "k", 3, 60) == (True, 0)

    # At t=125, oldest hit (t=100) leaves window at t=160 -> retry_after = 35
    advance(5.0)
    allowed, retry_after = rl.hit("b", "k", 3, 60)
    assert not allowed
    assert retry_after == 35

    # At t=159.5, oldest leaves in 0.5s -> ceil -> retry_after >= 1
    advance(34.5)
    allowed, retry_after = rl.hit("b", "k", 3, 60)
    assert not allowed
    assert retry_after == 1

    # At t=160.0, oldest hit (t=100) has expired -> 1 slot opens
    advance(0.5)
    assert rl.hit("b", "k", 3, 60) == (True, 0)
    # Now t=110 is oldest -> next hit at t=160 is refused with retry_after = 10
    allowed, retry_after = rl.hit("b", "k", 3, 60)
    assert not allowed
    assert retry_after == 10


def test_buckets_keys_isolation_and_reset() -> None:
    """Separate buckets and keys are independent; reset clears only the target pair."""
    clock, _ = _make_clock(10.0)
    rl = RateLimiter(clock=clock)

    assert rl.hit("login", "alice", 1, 60) == (True, 0)
    assert rl.hit("login", "alice", 1, 60)[0] is False
    assert rl.hit("login", "bob", 1, 60) == (True, 0)
    assert rl.hit("register", "alice", 1, 60) == (True, 0)

    rl.reset("login", "alice")
    assert rl.hit("login", "alice", 1, 60) == (True, 0)
    assert rl.hit("login", "bob", 1, 60)[0] is False


def test_bounded_memory_lru_eviction() -> None:
    """Inserting 60,000 keys keeps at most 50,000 and evicts least-recently-used."""
    clock, advance = _make_clock(0.0)
    rl = RateLimiter(clock=clock)

    # Insert key-0 first, keep key-1 active later, then insert up to 60,000 keys
    assert rl.hit("b", "key-0", 5, 3600) == (True, 0)
    for i in range(1, 60_000):
        if i == 55_000:
            # Touch key-1 so it moves to MRU and survives eviction
            assert rl.hit("b", "key-1", 5, 3600) == (True, 0)
        advance(0.001)
        assert rl.hit("b", f"key-{i}", 5, 3600) == (True, 0)

    assert len(rl) <= 50_000
    assert ("b", "key-0") not in rl._buckets
    assert ("b", "key-1") in rl._buckets


def test_pruning_removes_expired_timestamps() -> None:
    """Pruning drops expired timestamps on access and deletes empty entries."""
    clock, advance = _make_clock(0.0)
    rl = RateLimiter(clock=clock)

    for _ in range(5):
        assert rl.hit("b", "k1", 5, 30) == (True, 0)
    assert len(rl._buckets[("b", "k1")]) == 5

    advance(31.0)
    # check() prunes all expired timestamps and removes the empty key
    assert rl.check("b", "k1", 5, 30) == (True, 0)
    assert ("b", "k1") not in rl._buckets

    # Hit at t=31 creates a fresh deque of length 1
    assert rl.hit("b", "k1", 5, 30) == (True, 0)
    assert len(rl._buckets[("b", "k1")]) == 1


def test_trusted_proxy_client_ip_resolution() -> None:
    """X-Forwarded-For is ignored unless trusted_proxy_count > 0."""
    settings = get_settings()
    prev_proxy_count = settings.trusted_proxy_count
    try:
        settings.trusted_proxy_count = 0
        req_spoof = _make_request("10.0.0.5", xff="1.2.3.4, 5.6.7.8")
        assert get_client_ip(req_spoof) == "10.0.0.5"

        settings.trusted_proxy_count = 1
        req_1 = _make_request("10.0.0.5", xff="1.2.3.4, 203.0.113.9")
        assert get_client_ip(req_1) == "203.0.113.9"

        settings.trusted_proxy_count = 2
        req_2 = _make_request("10.0.0.5", xff="1.2.3.4, 203.0.113.9, 172.16.0.1")
        assert get_client_ip(req_2) == "203.0.113.9"

        # Fewer XFF entries than trusted_proxy_count falls back to client.host
        req_short = _make_request("10.0.0.5", xff="203.0.113.9")
        assert get_client_ip(req_short) == "10.0.0.5"

        # Missing client falls back to unknown
        req_no_client = SimpleNamespace(headers={}, client=None)
        assert get_client_ip(req_no_client) == "unknown"  # type: ignore[arg-type]
    finally:
        settings.trusted_proxy_count = prev_proxy_count
