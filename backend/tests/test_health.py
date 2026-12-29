async def test_health_reports_ok_and_db(client):
    r = await client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["db"] == "ok"


async def test_ping_get_and_head_never_open_db_session(client, monkeypatch):
    def fail_if_called():
        raise AssertionError("Database must not be accessed by /ping")

    monkeypatch.setattr("app.api.health.get_session_factory", fail_if_called)
    monkeypatch.setattr("app.core.db.get_session_factory", fail_if_called)
    monkeypatch.setattr("app.core.db.get_engine", fail_if_called)

    get_res = await client.get("/ping")
    assert get_res.status_code == 200
    assert get_res.json() == {"status": "ok"}

    head_res = await client.head("/ping")
    assert head_res.status_code == 200
    assert head_res.content == b""
