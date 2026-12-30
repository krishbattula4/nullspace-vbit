"""P5.1 add READ value to messages.status CHECK constraint.

Revision ID: c4a8e2f91d05
Revises: b7c4e91f2a30
Create Date: 2026-12-30 12:00:00.000000

Constraint inspection:
- Verified on both SQLite and PostgreSQL 16 at revision b7c4e91f2a30 that the CHECK
  constraint on ``messages.status`` is named ``ck_messages_message_status``.
- ``op.f("ck_messages_message_status")`` prevents double-application of the metadata
  naming convention.

SQLite foreign-key preservation:
- ``messages`` has inbound foreign keys from ``message_versions.message_id``
  (``ON DELETE CASCADE``) and ``media.message_id`` (``ON DELETE SET NULL``).
- During SQLite batch table recreation, ``PRAGMA foreign_keys`` MUST be ``OFF``
  outside any transaction so ``DROP TABLE messages`` does not cascade-delete
  versions or unlink media rows. This migration verifies the pragma actually took
  effect, runs ``PRAGMA foreign_key_check`` after recreation, and restores the prior
  pragma value in a ``finally`` block.

Downgrade safety:
- On PostgreSQL, online downgrade acquires ``LOCK TABLE messages IN ACCESS EXCLUSIVE MODE``
  before checking for ``status = 'READ'`` rows so no concurrent writer can slip a ``READ``
  row between preflight and constraint narrowing.
- Downgrading fails closed before any DDL if any row in ``messages`` has
  ``status = 'READ'``. It never converts ``READ`` rows or clears ``read_at``.
- Offline SQL generation (``--sql``) is supported on PostgreSQL (downgrade emits an
  executable ``LOCK TABLE`` + PL/pgSQL ``DO $$ ... RAISE EXCEPTION`` guard) and explicitly
  unsupported on SQLite because Alembic batch table reflection requires a live SQLite
  connection. Operators should back up databases before running migrations and coordinate
  downgrades with application deployment.
"""
import sqlalchemy as sa

from alembic import op

revision = "c4a8e2f91d05"
down_revision = "b7c4e91f2a30"
branch_labels = None
depends_on = None

_CONSTRAINT_NAME = "ck_messages_message_status"
_UPGRADE_CHECK_SQL = "status IN ('SENT', 'QUEUED', 'DELIVERED', 'READ')"
_DOWNGRADE_CHECK_SQL = "status IN ('SENT', 'QUEUED', 'DELIVERED')"


def _preflight_downgrade_read_rows(conn: sa.Connection) -> None:
    """Refuse downgrade before any DDL if any message row has status='READ'."""
    ctx = op.get_context()
    if ctx.as_sql:
        if conn.dialect.name != "sqlite":
            op.execute(sa.text("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE"))
            op.execute(
                sa.text(
                    "DO $$ DECLARE read_count BIGINT; BEGIN "
                    "SELECT COUNT(*) INTO read_count FROM messages WHERE status = 'READ'; "
                    "IF read_count > 0 THEN "
                    "RAISE EXCEPTION 'Cannot downgrade messages.status constraint: "
                    "% message row(s) have status=READ. Resolve or back up READ rows "
                    "explicitly before downgrading.', read_count; "
                    "END IF; END $$"
                )
            )
        return
    if conn.dialect.name != "sqlite":
        # Close TOCTOU window between preflight COUNT(*) and ALTER TABLE constraint swap.
        conn.execute(sa.text("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE"))
    was_in_tx = conn.in_transaction()
    read_count = int(
        conn.execute(sa.text("SELECT COUNT(*) FROM messages WHERE status = 'READ'")).scalar_one()
    )
    if read_count > 0:
        raise RuntimeError(
            f"Cannot downgrade messages.status constraint: {read_count} message row(s) "
            "have status='READ'. Resolve or back up READ rows explicitly before downgrading."
        )
    # On SQLite (non-transactional DDL), Alembic's begin_transaction() can leave
    # ctx._transaction=None while SQLAlchemy 2.0 autobegins on our read-only SELECT.
    # End only the implicit transaction we opened so autocommit_block() can run.
    if (
        conn.dialect.name == "sqlite"
        and not was_in_tx
        and ctx._transaction is None
        and conn.in_transaction()
    ):
        conn.rollback()


def _alter_messages_status_check(check_sql: str) -> None:
    """Drop and recreate ck_messages_message_status safely on PostgreSQL and SQLite."""
    ctx = op.get_context()
    conn = op.get_bind()
    if conn.dialect.name != "sqlite":
        op.drop_constraint(op.f(_CONSTRAINT_NAME), "messages", type_="check")
        op.create_check_constraint(op.f(_CONSTRAINT_NAME), "messages", check_sql)
        return

    if ctx.as_sql:
        raise RuntimeError(
            "Offline SQL generation (--sql) is not supported for SQLite batch rebuild of "
            "messages; run alembic upgrade/downgrade against a live SQLite database after "
            "taking a backup."
        )

    with ctx.autocommit_block():
        # Re-fetch the connection inside autocommit_block() so PRAGMAs run on the
        # AUTOCOMMIT wrapper Alembic swapped in rather than the pre-block connection.
        ac_conn = op.get_bind()
        fk_was_on = int(ac_conn.execute(sa.text("PRAGMA foreign_keys")).scalar_one())
        if fk_was_on == 1:
            ac_conn.execute(sa.text("PRAGMA foreign_keys=OFF"))
            fk_now = int(ac_conn.execute(sa.text("PRAGMA foreign_keys")).scalar_one())
            if fk_now != 0:
                raise RuntimeError(
                    "Refusing SQLite batch rebuild of messages: PRAGMA foreign_keys=OFF "
                    "did not take effect (connection may be inside an outer transaction)."
                )
        body_exc: BaseException | None = None
        try:
            with op.batch_alter_table("messages", schema=None) as batch_op:
                batch_op.drop_constraint(op.f(_CONSTRAINT_NAME), type_="check")
                batch_op.create_check_constraint(op.f(_CONSTRAINT_NAME), check_sql)
            fk_violations = ac_conn.execute(sa.text("PRAGMA foreign_key_check")).fetchall()
            if fk_violations:
                raise RuntimeError(
                    f"SQLite foreign_key_check failed after rebuilding messages: {fk_violations}"
                )
        except BaseException as exc:
            body_exc = exc
            raise
        finally:
            if fk_was_on == 1:
                try:
                    ac_conn.execute(sa.text("PRAGMA foreign_keys=ON"))
                    fk_restored = int(ac_conn.execute(sa.text("PRAGMA foreign_keys")).scalar_one())
                    if fk_restored != 1 and body_exc is None:
                        raise RuntimeError("Failed to restore SQLite PRAGMA foreign_keys=ON")
                except Exception:
                    if body_exc is None:
                        raise


def upgrade() -> None:
    _alter_messages_status_check(_UPGRADE_CHECK_SQL)


def downgrade() -> None:
    conn = op.get_bind()
    _preflight_downgrade_read_rows(conn)
    _alter_messages_status_check(_DOWNGRADE_CHECK_SQL)
