import os
import sqlite3
import subprocess
import sys
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy import exc as sa_exc

from alembic import command
from alembic.config import Config
from app.core.config import get_settings


def test_migrations_lifecycle(tmp_path: Path) -> None:
    backend_dir = Path(__file__).resolve().parent.parent
    db_file = tmp_path / "migration_lifecycle_test.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    env = os.environ.copy()
    env["DATABASE_URL"] = db_url
    env["APP_ENV"] = "test"

    # Step 1: Upgrade to head
    res_up1 = subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_up1.returncode == 0
    ), f"alembic upgrade head failed:\n{res_up1.stderr}\n{res_up1.stdout}"

    # Step 2: Downgrade to base
    res_down_base = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "base"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_down_base.returncode == 0
    ), f"alembic downgrade base failed:\n{res_down_base.stderr}\n{res_down_base.stdout}"

    # Step 3: Upgrade to head again
    res_up2 = subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_up2.returncode == 0
    ), f"alembic upgrade head (second run) failed:\n{res_up2.stderr}\n{res_up2.stdout}"

    # Step 4: Verify all tables and users columns exist after upgrade head
    conn = sqlite3.connect(db_file)
    try:
        cur = conn.cursor()
        cur.execute("SELECT name FROM sqlite_master WHERE type='table';")
        tables = {row[0] for row in cur.fetchall()}

        expected_tables = {
            "users",
            "refresh_tokens",
            "conversations",
            "prekeys",
            "messages",
            "message_versions",
            "media",
        }
        assert expected_tables.issubset(
            tables
        ), f"Missing tables after upgrade head: {expected_tables - tables}"

        # Verify users columns include identity_key and registration_id
        cur.execute("PRAGMA table_info(users);")
        users_columns = {col[1] for col in cur.fetchall()}
        expected_users_columns = {
            "user_id",
            "username",
            "password_hash",
            "display_name",
            "created_at",
            "identity_key",
            "registration_id",
        }
        assert expected_users_columns.issubset(
            users_columns
        ), f"Missing columns in users: {expected_users_columns - users_columns}"

        # Verify refresh_tokens columns
        cur.execute("PRAGMA table_info(refresh_tokens);")
        rt_columns = {col[1] for col in cur.fetchall()}
        expected_rt_columns = {
            "jti",
            "user_id",
            "expires_at",
            "revoked_at",
            "replaced_by_jti",
            "created_at",
        }
        assert expected_rt_columns.issubset(
            rt_columns
        ), f"Missing columns in refresh_tokens: {expected_rt_columns - rt_columns}"

        # Verify P6.2 media columns and indexes exist at head
        cur.execute("PRAGMA table_info(media);")
        media_columns = {col[1] for col in cur.fetchall()}
        assert "conversation_id" in media_columns

        cur.execute("PRAGMA index_list(media);")
        media_indexes = {row[1] for row in cur.fetchall()}
        assert {"ix_media_conversation_id", "ix_media_expires_at"}.issubset(media_indexes)
    finally:
        conn.close()

    # Step 5a: Downgrade one revision (-1) to remove P5.1 READ status constraint
    res_down_p51 = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "-1"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_down_p51.returncode == 0
    ), f"alembic downgrade -1 (P5.1) failed:\n{res_down_p51.stderr}\n{res_down_p51.stdout}"

    conn = sqlite3.connect(db_file)
    try:
        cur = conn.cursor()
        cur.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages';")
        msg_sql_after_p51_down = cur.fetchone()[0]
        assert "'READ'" not in msg_sql_after_p51_down
        assert "ck_messages_message_status" in msg_sql_after_p51_down
    finally:
        conn.close()

    # Step 5b: Downgrade one revision (-1) to remove P6.2 media additions
    res_down_p62 = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "-1"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_down_p62.returncode == 0
    ), f"alembic downgrade -1 (P6.2) failed:\n{res_down_p62.stderr}\n{res_down_p62.stdout}"

    conn = sqlite3.connect(db_file)
    try:
        cur = conn.cursor()
        cur.execute("PRAGMA table_info(media);")
        media_cols_after_p62_down = {col[1] for col in cur.fetchall()}
        assert "conversation_id" not in media_cols_after_p62_down
    finally:
        conn.close()

    # Step 5c: Downgrade one more revision (-1) to remove P1.5 schema additions
    res_down_one = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "-1"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_down_one.returncode == 0
    ), f"alembic downgrade -1 (P1.5) failed:\n{res_down_one.stderr}\n{res_down_one.stdout}"

    # Step 6: Verify P1.5 tables and users columns disappear while users and refresh_tokens remain
    conn = sqlite3.connect(db_file)
    try:
        cur = conn.cursor()
        cur.execute("SELECT name FROM sqlite_master WHERE type='table';")
        tables_after_down = {row[0] for row in cur.fetchall()}

        p1_5_tables = {"conversations", "prekeys", "messages", "message_versions", "media"}
        assert p1_5_tables.isdisjoint(
            tables_after_down
        ), f"P1.5 tables still exist after downgrade -1: {tables_after_down & p1_5_tables}"

        assert "users" in tables_after_down, "Table 'users' should still exist after downgrade -1"
        assert (
            "refresh_tokens" in tables_after_down
        ), "Table 'refresh_tokens' should still exist after downgrade -1"

        # Verify identity_key and registration_id are removed from users
        cur.execute("PRAGMA table_info(users);")
        users_columns_after_down = {col[1] for col in cur.fetchall()}
        p1_5_user_cols = {"identity_key", "registration_id"}
        assert p1_5_user_cols.isdisjoint(
            users_columns_after_down
        ), f"P1.5 columns still exist in users: {users_columns_after_down & p1_5_user_cols}"
    finally:
        conn.close()

    # Step 7: Downgrade to base succeeds from -1
    res_down_base2 = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "base"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_down_base2.returncode == 0
    ), f"alembic downgrade base failed:\n{res_down_base2.stderr}\n{res_down_base2.stdout}"

    # Step 8: Upgrade to head again and verify all tables reappear
    res_up3 = subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=backend_dir,
        env=env,
        capture_output=True,
        text=True,
    )
    assert (
        res_up3.returncode == 0
    ), f"alembic upgrade head (third run) failed:\n{res_up3.stderr}\n{res_up3.stdout}"

    conn = sqlite3.connect(db_file)
    try:
        cur = conn.cursor()
        cur.execute("SELECT name FROM sqlite_master WHERE type='table';")
        tables_final = {row[0] for row in cur.fetchall()}
        assert expected_tables.issubset(
            tables_final
        ), f"Missing tables after final upgrade head: {expected_tables - tables_final}"
        cur.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages';")
        msg_sql_final = cur.fetchone()[0]
        assert "'READ'" in msg_sql_final
        assert "ck_messages_message_status" in msg_sql_final
    finally:
        conn.close()


def _seed_prior_revision_rows(conn) -> dict[str, str]:
    """Seed representative data across users, conversations, messages, versions, media."""
    u_a = uuid.uuid4()
    u_b = uuid.uuid4()
    u_min, u_max = sorted([u_a, u_b])
    conv = uuid.uuid4()
    m_sent = uuid.uuid4()
    m_queued = uuid.uuid4()
    m_dlv = uuid.uuid4()
    c_sent, c_queued, c_dlv = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    media_id = uuid.uuid4()
    ts_created = datetime(2026, 12, 29, 10, 0, 0, 123456, tzinfo=UTC)
    ts_dlv = datetime(2026, 12, 29, 10, 0, 5, 654321, tzinfo=UTC)

    is_pg = conn.dialect.name == "postgresql"
    id_val = lambda u: u if is_pg else u.hex  # noqa: E731
    t_val = lambda dt: dt if is_pg else dt.isoformat(sep=" ")  # noqa: E731

    conn.execute(
        text(
            "INSERT INTO users (user_id, username, password_hash, display_name) "
            "VALUES (:id, :un, :ph, :dn)"
        ),
        [
            {"id": id_val(u_min), "un": f"mig_a_{u_min.hex[:6]}", "ph": "hash_a", "dn": "Alice"},
            {"id": id_val(u_max), "un": f"mig_b_{u_max.hex[:6]}", "ph": "hash_b", "dn": "Bob"},
        ],
    )
    conn.execute(
        text(
            "INSERT INTO conversations (id, user_a_id, user_b_id, verified_a, verified_b) "
            "VALUES (:id, :a, :b, :va, :vb)"
        ),
        {"id": id_val(conv), "a": id_val(u_min), "b": id_val(u_max), "va": False, "vb": False},
    )
    conn.execute(
        text(
            "INSERT INTO messages "
            "(id, conversation_id, sender_id, client_msg_id, current_version, status, "
            "created_at, delivered_at, read_at) "
            "VALUES (:id, :c, :s, :cm, :cv, :st, :ca, :da, :ra)"
        ),
        [
            {
                "id": id_val(m_sent),
                "c": id_val(conv),
                "s": id_val(u_min),
                "cm": id_val(c_sent),
                "cv": 2,
                "st": "SENT",
                "ca": t_val(ts_created),
                "da": None,
                "ra": None,
            },
            {
                "id": id_val(m_queued),
                "c": id_val(conv),
                "s": id_val(u_min),
                "cm": id_val(c_queued),
                "cv": 1,
                "st": "QUEUED",
                "ca": t_val(ts_created),
                "da": None,
                "ra": None,
            },
            {
                "id": id_val(m_dlv),
                "c": id_val(conv),
                "s": id_val(u_min),
                "cm": id_val(c_dlv),
                "cv": 1,
                "st": "DELIVERED",
                "ca": t_val(ts_created),
                "da": t_val(ts_dlv),
                "ra": None,
            },
        ],
    )
    conn.execute(
        text(
            "INSERT INTO message_versions "
            "(id, message_id, version_no, ctype, ciphertext, action, actor_id, created_at) "
            "VALUES (:id, :m, :v, :ct, :cipher, :act, :actor, :ca)"
        ),
        [
            {
                "id": id_val(uuid.uuid4()),
                "m": id_val(m_sent),
                "v": 1,
                "ct": 3,
                "cipher": b"cipher_sent_v1",
                "act": "CREATE",
                "actor": id_val(u_min),
                "ca": t_val(ts_created),
            },
            {
                "id": id_val(uuid.uuid4()),
                "m": id_val(m_sent),
                "v": 2,
                "ct": 1,
                "cipher": b"cipher_sent_v2",
                "act": "EDIT",
                "actor": id_val(u_min),
                "ca": t_val(ts_dlv),
            },
            {
                "id": id_val(uuid.uuid4()),
                "m": id_val(m_queued),
                "v": 1,
                "ct": 1,
                "cipher": b"cipher_queued_v1",
                "act": "CREATE",
                "actor": id_val(u_min),
                "ca": t_val(ts_created),
            },
            {
                "id": id_val(uuid.uuid4()),
                "m": id_val(m_dlv),
                "v": 1,
                "ct": 1,
                "cipher": b"cipher_dlv_v1",
                "act": "CREATE",
                "actor": id_val(u_min),
                "ca": t_val(ts_created),
            },
        ],
    )
    conn.execute(
        text(
            "INSERT INTO media "
            "(id, conversation_id, message_id, uploader_id, storage_path, mime_type, "
            "size_bytes, sha256, created_at) "
            "VALUES (:id, :c, :m, :u, :sp, :mt, :sb, :sh, :ca)"
        ),
        {
            "id": id_val(media_id),
            "c": id_val(conv),
            "m": id_val(m_sent),
            "u": id_val(u_min),
            "sp": f"{media_id}.bin",
            "mt": "application/octet-stream",
            "sb": 128,
            "sh": b"s" * 32,
            "ca": t_val(ts_created),
        },
    )
    return {
        "u_min": id_val(u_min),
        "conv": id_val(conv),
        "m_sent": id_val(m_sent),
        "m_queued": id_val(m_queued),
        "m_dlv": id_val(m_dlv),
        "media_id": id_val(media_id),
    }


def test_p51_migration_preserves_populated_sqlite_data_and_refuses_downgrade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SQLite upgrade with PRAGMA foreign_keys=ON preserves all rows; downgrade fails closed."""
    backend_dir = Path(__file__).resolve().parent.parent
    db_file = tmp_path / "p51_populated_sqlite.db"
    sync_url = f"sqlite:///{db_file.as_posix()}"
    async_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    monkeypatch.setenv("DATABASE_URL", async_url)
    monkeypatch.setenv("APP_ENV", "test")
    get_settings.cache_clear()
    try:
        cfg = Config(str(backend_dir / "alembic.ini"))
        cfg.set_main_option("sqlalchemy.url", async_url)
        command.upgrade(cfg, "b7c4e91f2a30")

        eng = create_engine(sync_url)

        @event.listens_for(eng, "connect")
        def _fk_on(dbapi_conn, _):
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA foreign_keys=ON")
            cur.close()

        with eng.begin() as conn:
            ids = _seed_prior_revision_rows(conn)

        # Upgrade to head via env.py with PRAGMA foreign_keys=ON directly on a connection
        # proves autocommit_block safely turns FK enforcement off, rebuilds, checks, restores.
        from alembic.migration import MigrationContext
        from alembic.operations import Operations

        with eng.connect() as conn:
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            # Run actual migration script via alembic command too (separate conn)
        command.upgrade(cfg, "head")

        # Verify all data, versions, ciphertexts, media links, indexes and FKs preserved
        with eng.connect() as conn:
            assert conn.execute(text("SELECT version_num FROM alembic_version")).scalar_one() == (
                "c4a8e2f91d05"
            )
            assert conn.execute(text("PRAGMA foreign_key_check")).fetchall() == []
            assert conn.execute(text("SELECT COUNT(*) FROM messages")).scalar_one() == 3
            ver_rows = conn.execute(
                text(
                    "SELECT message_id, version_no, ciphertext FROM message_versions "
                    "ORDER BY message_id, version_no"
                )
            ).fetchall()
            assert len(ver_rows) == 4
            assert {r[2] for r in ver_rows} == {
                b"cipher_sent_v1",
                b"cipher_sent_v2",
                b"cipher_queued_v1",
                b"cipher_dlv_v1",
            }
            media_link = conn.execute(
                text("SELECT message_id FROM media WHERE id = :id"), {"id": ids["media_id"]}
            ).scalar_one()
            assert media_link == ids["m_sent"]
            idx_names = {
                r[1] for r in conn.execute(text("PRAGMA index_list(messages)")).fetchall()
            }
            assert {
                "ix_messages_conversation_id_created_at",
                "ix_messages_status_conversation_id_created_at",
            }.issubset(idx_names)

            # Invalid status still rejected
            with pytest.raises(sa_exc.IntegrityError):
                with conn.begin_nested():
                    conn.execute(
                        text("UPDATE messages SET status = 'BOGUS' WHERE id = :id"),
                        {"id": ids["m_sent"]},
                    )

            # READ status now accepted
            conn.execute(
                text(
                    "UPDATE messages SET status = 'READ', read_at = '2026-12-30 12:00:00' "
                    "WHERE id = :id"
                ),
                {"id": ids["m_sent"]},
            )
            conn.commit()

        # Downgrade must fail closed when READ row exists without modifying schema or data
        with pytest.raises(RuntimeError, match="Cannot downgrade messages.status constraint"):
            command.downgrade(cfg, "b7c4e91f2a30")

        with eng.connect() as conn:
            assert conn.execute(text("SELECT version_num FROM alembic_version")).scalar_one() == (
                "c4a8e2f91d05"
            )
            st = conn.execute(
                text("SELECT status FROM messages WHERE id = :id"), {"id": ids["m_sent"]}
            ).scalar_one()
            assert st == "READ"
            assert conn.execute(text("SELECT COUNT(*) FROM message_versions")).scalar_one() == 4
            assert conn.execute(
                text("SELECT message_id FROM media WHERE id = :id"), {"id": ids["media_id"]}
            ).scalar_one() == ids["m_sent"]

        # Exercise the migration function directly with PRAGMA foreign_keys=ON on the SAME conn
        import importlib.util

        mig_path = (
            backend_dir
            / "alembic"
            / "versions"
            / "20261230_c4a8e2f91d05_p5_1_add_read_message_status.py"
        )
        spec = importlib.util.spec_from_file_location("p51_mig", mig_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with eng.connect() as conn:
            # Clear READ row so downgrade is allowed
            conn.execute(
                text("UPDATE messages SET status = 'SENT', read_at = NULL WHERE id = :id"),
                {"id": ids["m_sent"]},
            )
            conn.commit()
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            conn.commit()
            ctx = MigrationContext.configure(
                conn, opts={"render_as_batch": True, "target_metadata": None}
            )
            with Operations.context(ctx):
                with ctx.begin_transaction():
                    mod.downgrade()
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            assert conn.execute(text("SELECT COUNT(*) FROM message_versions")).scalar_one() == 4
            assert conn.execute(
                text("SELECT message_id FROM media WHERE id = :id"), {"id": ids["media_id"]}
            ).scalar_one() == ids["m_sent"]
            assert conn.execute(text("PRAGMA foreign_key_check")).fetchall() == []
            conn.commit()
            with Operations.context(ctx):
                with ctx.begin_transaction():
                    mod.upgrade()
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            assert conn.execute(text("SELECT COUNT(*) FROM message_versions")).scalar_one() == 4
            assert conn.execute(
                text("SELECT message_id FROM media WHERE id = :id"), {"id": ids["media_id"]}
            ).scalar_one() == ids["m_sent"]
        eng.dispose()
    finally:
        get_settings.cache_clear()


def test_p51_migration_preserves_populated_postgres_data_and_refuses_downgrade(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """On PostgreSQL, upgrade preserves all rows, allows READ, rejects invalid, refuses down."""
    db_url = os.environ.get("P51_PG_MIGRATION_TEST_URL", "")
    if not db_url.startswith("postgresql"):
        pytest.skip("requires dedicated disposable P51_PG_MIGRATION_TEST_URL (PostgreSQL)")

    import asyncio

    from sqlalchemy.ext.asyncio import create_async_engine

    monkeypatch.setenv("DATABASE_URL", db_url)
    get_settings.cache_clear()
    backend_dir = Path(__file__).resolve().parent.parent
    cfg = Config(str(backend_dir / "alembic.ini"))
    cfg.set_main_option("sqlalchemy.url", db_url)

    async def _seed_and_return_ids() -> dict[str, str]:
        eng = create_async_engine(db_url)
        try:
            async with eng.begin() as conn:
                return await conn.run_sync(_seed_prior_revision_rows)
        finally:
            await eng.dispose()

    async def _verify_upgraded(ids: dict[str, str]) -> None:
        eng = create_async_engine(db_url)
        try:
            async with eng.begin() as conn:
                rev = (
                    await conn.execute(text("SELECT version_num FROM alembic_version"))
                ).scalar_one()
                assert rev == "c4a8e2f91d05"
                cnt_msgs = (await conn.execute(text("SELECT COUNT(*) FROM messages"))).scalar_one()
                assert cnt_msgs == 3
                cnt_vers = (
                    await conn.execute(
                        text("SELECT COUNT(*) FROM message_versions WHERE message_id = :m"),
                        {"m": ids["m_sent"]},
                    )
                ).scalar_one()
                assert cnt_vers == 2
                media_m = (
                    await conn.execute(
                        text("SELECT message_id FROM media WHERE id = :id"),
                        {"id": ids["media_id"]},
                    )
                ).scalar_one()
                assert media_m == ids["m_sent"]

                con_def = (
                    await conn.execute(
                        text(
                            "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
                            "WHERE conrelid = 'messages'::regclass "
                            "AND conname = 'ck_messages_message_status'"
                        )
                    )
                ).scalar_one()
                assert "READ" in con_def

                with pytest.raises(sa_exc.IntegrityError):
                    async with conn.begin_nested():
                        await conn.execute(
                            text("UPDATE messages SET status = 'BOGUS' WHERE id = :id"),
                            {"id": ids["m_sent"]},
                        )

                await conn.execute(
                    text(
                        "UPDATE messages SET status = 'READ', read_at = NOW() WHERE id = :id"
                    ),
                    {"id": ids["m_sent"]},
                )
        finally:
            await eng.dispose()

    async def _verify_refused_and_clear(ids: dict[str, str]) -> None:
        eng = create_async_engine(db_url)
        try:
            async with eng.begin() as conn:
                rev = (
                    await conn.execute(text("SELECT version_num FROM alembic_version"))
                ).scalar_one()
                assert rev == "c4a8e2f91d05"
                st = (
                    await conn.execute(
                        text("SELECT status FROM messages WHERE id = :id"),
                        {"id": ids["m_sent"]},
                    )
                ).scalar_one()
                assert st == "READ"
                # Clear READ row and test round-trip downgrade -> upgrade preserves all rows
                await conn.execute(
                    text("UPDATE messages SET status = 'SENT', read_at = NULL WHERE id = :id"),
                    {"id": ids["m_sent"]},
                )
        finally:
            await eng.dispose()

    async def _verify_roundtrip(ids: dict[str, str]) -> None:
        eng = create_async_engine(db_url)
        try:
            async with eng.begin() as conn:
                assert (
                    await conn.execute(text("SELECT version_num FROM alembic_version"))
                ).scalar_one() == "c4a8e2f91d05"
                assert (await conn.execute(text("SELECT COUNT(*) FROM messages"))).scalar_one() == 3
                assert (
                    await conn.execute(text("SELECT COUNT(*) FROM message_versions"))
                ).scalar_one() == 4
                assert (
                    await conn.execute(
                        text("SELECT message_id FROM media WHERE id = :id"),
                        {"id": ids["media_id"]},
                    )
                ).scalar_one() == ids["m_sent"]
        finally:
            await eng.dispose()

    try:
        command.downgrade(cfg, "base")
        command.upgrade(cfg, "b7c4e91f2a30")
        ids = asyncio.run(_seed_and_return_ids())
        command.upgrade(cfg, "head")
        asyncio.run(_verify_upgraded(ids))
        with pytest.raises(RuntimeError, match="Cannot downgrade messages.status constraint"):
            command.downgrade(cfg, "b7c4e91f2a30")
        asyncio.run(_verify_refused_and_clear(ids))
        command.downgrade(cfg, "b7c4e91f2a30")
        command.upgrade(cfg, "head")
        asyncio.run(_verify_roundtrip(ids))
    finally:
        get_settings.cache_clear()


def test_p51_migration_sqlite_failure_modes_and_offline_sql(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SQLite migration refuses FK-off failure, detects fk_check failure, restores FK, emits SQL."""
    import importlib.util
    from unittest.mock import patch

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    backend_dir = Path(__file__).resolve().parent.parent
    db_file = tmp_path / "p51_sqlite_failmodes.db"
    sync_url = f"sqlite:///{db_file.as_posix()}"
    async_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"

    monkeypatch.setenv("DATABASE_URL", async_url)
    monkeypatch.setenv("APP_ENV", "test")
    get_settings.cache_clear()
    try:
        cfg = Config(str(backend_dir / "alembic.ini"))
        cfg.set_main_option("sqlalchemy.url", async_url)
        command.upgrade(cfg, "b7c4e91f2a30")

        # Verify offline SQL fails clearly on SQLite and succeeds cleanly on PostgreSQL
        sqlite_env = os.environ.copy()
        sqlite_env["DATABASE_URL"] = async_url
        sqlite_env["APP_ENV"] = "test"
        res_sq_off = subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", "b7c4e91f2a30:head", "--sql"],
            cwd=backend_dir,
            env=sqlite_env,
            capture_output=True,
            text=True,
        )
        assert res_sq_off.returncode != 0
        assert "not supported for SQLite batch rebuild" in (
            res_sq_off.stderr + res_sq_off.stdout
        )

        pg_env = os.environ.copy()
        pg_env["DATABASE_URL"] = "postgresql+asyncpg://u:p@127.0.0.1:5433/db"
        pg_env["APP_ENV"] = "test"
        res_pg_off = subprocess.run(
            [sys.executable, "-m", "alembic", "upgrade", "b7c4e91f2a30:head", "--sql"],
            cwd=backend_dir,
            env=pg_env,
            capture_output=True,
            text=True,
        )
        assert res_pg_off.returncode == 0, f"PG offline SQL failed:\n{res_pg_off.stderr}"
        assert "DROP CONSTRAINT ck_messages_message_status" in res_pg_off.stdout

        res_pg_down_off = subprocess.run(
            [sys.executable, "-m", "alembic", "downgrade", "head:b7c4e91f2a30", "--sql"],
            cwd=backend_dir,
            env=pg_env,
            capture_output=True,
            text=True,
        )
        assert res_pg_down_off.returncode == 0, (
            f"PG offline downgrade SQL failed:\n{res_pg_down_off.stderr}"
        )
        assert "LOCK TABLE messages IN ACCESS EXCLUSIVE MODE" in res_pg_down_off.stdout
        assert "RAISE EXCEPTION" in res_pg_down_off.stdout
        assert "DROP CONSTRAINT ck_messages_message_status" in res_pg_down_off.stdout

        eng = create_engine(sync_url)

        @event.listens_for(eng, "connect")
        def _fk_on(dbapi_conn, _):
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA foreign_keys=ON")
            cur.close()

        with eng.begin() as conn:
            _seed_prior_revision_rows(conn)

        mig_path = (
            backend_dir
            / "alembic"
            / "versions"
            / "20261230_c4a8e2f91d05_p5_1_add_read_message_status.py"
        )
        spec = importlib.util.spec_from_file_location("p51_mig_fail", mig_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # 1. Simulate PRAGMA foreign_keys=OFF failing to take effect -> refused before DDL
        with eng.connect() as conn:
            ctx = MigrationContext.configure(
                conn, opts={"render_as_batch": True, "target_metadata": None}
            )
            orig_exec = conn.__class__.execute

            def refuse_fk_off(self, stmt, *args, **kwargs):
                sql = str(stmt).strip().upper()
                if sql == "PRAGMA FOREIGN_KEYS=OFF":
                    return orig_exec(self, text("SELECT 1"), *args, **kwargs)
                return orig_exec(self, stmt, *args, **kwargs)

            with (
                Operations.context(ctx),
                ctx.begin_transaction(),
                patch.object(conn.__class__, "execute", new=refuse_fk_off),
            ):
                with pytest.raises(RuntimeError, match="PRAGMA foreign_keys=OFF did not take"):
                    mod.upgrade()
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            assert conn.execute(text("SELECT COUNT(*) FROM message_versions")).scalar_one() == 4

        # 2. Simulate PRAGMA foreign_key_check violation -> raises and restores FK=ON
        with eng.connect() as conn:
            ctx = MigrationContext.configure(
                conn, opts={"render_as_batch": True, "target_metadata": None}
            )
            orig_exec = conn.__class__.execute

            class _FakeViolations:
                def fetchall(self):
                    return [("message_versions", 1, "messages", 0)]

            def fake_fk_check(self, stmt, *args, **kwargs):
                if str(stmt).strip().upper() == "PRAGMA FOREIGN_KEY_CHECK":
                    return _FakeViolations()
                return orig_exec(self, stmt, *args, **kwargs)

            with (
                Operations.context(ctx),
                ctx.begin_transaction(),
                patch.object(conn.__class__, "execute", new=fake_fk_check),
            ):
                with pytest.raises(RuntimeError, match="foreign_key_check failed"):
                    mod.upgrade()
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1
            tmp_tables = conn.execute(
                text("SELECT name FROM sqlite_master WHERE name LIKE '_alembic_tmp_%'")
            ).fetchall()
            assert tmp_tables == []

        # 3. Simulate DDL error in batch_alter_table -> original error propagates, FK=ON restored
        with eng.connect() as conn:
            ctx = MigrationContext.configure(
                conn, opts={"render_as_batch": True, "target_metadata": None}
            )

            class _BoomBatch:
                def __enter__(self):
                    raise RuntimeError("simulated ddl failure")

                def __exit__(self, *args):
                    return False

            with (
                Operations.context(ctx),
                ctx.begin_transaction(),
                patch.object(mod.op, "batch_alter_table", return_value=_BoomBatch()),
            ):
                with pytest.raises(RuntimeError, match="simulated ddl failure"):
                    mod.upgrade()
            assert conn.execute(text("PRAGMA foreign_keys")).scalar_one() == 1

        eng.dispose()
    finally:
        get_settings.cache_clear()
