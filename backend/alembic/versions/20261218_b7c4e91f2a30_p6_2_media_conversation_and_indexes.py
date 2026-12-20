"""P6.2 media conversation_id, 5 MiB + 16 B size limit, and indexes.

Revision ID: b7c4e91f2a30
Revises: 0ad9f58808b1
Create Date: 2026-12-18 13:15:00.000000

Downgrade safety:
- Downgrading drops ``media.conversation_id`` and its restrictive foreign key, which would
  destroy the only conversation association for unlinked rows (``message_id IS NULL``) or
  silently overwrite mismatched associations on re-upgrade.
- Downgrade fails closed without deleting data or altering schema if any row has
  ``message_id IS NULL``, references a missing message/conversation, has a
  ``conversation_id`` differing from its linked message's ``conversation_id``, has a
  non-participant ``uploader_id``, or exceeds the legacy 5242880-byte
  ``ck_media_size_range`` bound.
"""
import sqlalchemy as sa

from alembic import op

revision = "b7c4e91f2a30"
down_revision = "0ad9f58808b1"
branch_labels = None
depends_on = None


def _preflight_legacy_media_rows(conn: sa.Connection) -> None:
    """Validate all existing media rows before any DDL runs (fail closed, no partial DDL)."""
    total_rows = int(conn.execute(sa.text("SELECT COUNT(*) FROM media")).scalar_one())
    if total_rows == 0:
        return

    unlinked = int(
        conn.execute(
            sa.text("SELECT COUNT(*) FROM media WHERE message_id IS NULL")
        ).scalar_one()
    )
    if unlinked > 0:
        raise RuntimeError(
            f"Cannot migrate media: {unlinked} legacy media row(s) have NULL message_id "
            "and cannot be unambiguously associated with a conversation."
        )

    missing_message = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "LEFT JOIN messages msg ON msg.id = m.message_id "
                "WHERE msg.id IS NULL"
            )
        ).scalar_one()
    )
    if missing_message > 0:
        raise RuntimeError(
            f"Cannot migrate media: {missing_message} legacy media row(s) "
            "reference a missing message."
        )

    missing_conv = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "JOIN messages msg ON msg.id = m.message_id "
                "LEFT JOIN conversations c ON c.id = msg.conversation_id "
                "WHERE c.id IS NULL"
            )
        ).scalar_one()
    )
    if missing_conv > 0:
        raise RuntimeError(
            f"Cannot migrate media: {missing_conv} legacy media row(s) "
            "resolve to a missing conversation."
        )

    non_participant = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "JOIN messages msg ON msg.id = m.message_id "
                "JOIN conversations c ON c.id = msg.conversation_id "
                "WHERE m.uploader_id <> c.user_a_id AND m.uploader_id <> c.user_b_id"
            )
        ).scalar_one()
    )
    if non_participant > 0:
        raise RuntimeError(
            f"Cannot migrate media: {non_participant} legacy media row(s) have an uploader "
            "who is not a participant in the associated conversation."
        )

    ambiguous = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM ("
                "  SELECT m.id FROM media m "
                "  JOIN messages msg ON msg.id = m.message_id "
                "  JOIN conversations c ON c.id = msg.conversation_id "
                "  GROUP BY m.id HAVING COUNT(*) > 1"
                ") AS ambiguous_media"
            )
        ).scalar_one()
    )
    if ambiguous > 0:
        raise RuntimeError(
            f"Cannot migrate media: {ambiguous} legacy media row(s) "
            "have ambiguous conversation associations."
        )

    resolvable = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "JOIN messages msg ON msg.id = m.message_id "
                "JOIN conversations c ON c.id = msg.conversation_id "
                "WHERE m.uploader_id = c.user_a_id OR m.uploader_id = c.user_b_id"
            )
        ).scalar_one()
    )
    if resolvable != total_rows:
        raise RuntimeError(
            f"Cannot migrate media: expected {total_rows} valid resolvable row(s), "
            f"found {resolvable}."
        )


def upgrade() -> None:
    conn = op.get_bind()

    # 1. Inspect legacy rows before any DDL (critical for SQLite where DDL is non-transactional).
    _preflight_legacy_media_rows(conn)

    # 2. Add conversation_id initially nullable.
    op.add_column("media", sa.Column("conversation_id", sa.Uuid(), nullable=True))

    # 3. Backfill conversation_id strictly through an existing valid message association.
    conn.execute(
        sa.text(
            "UPDATE media SET conversation_id = ("
            "  SELECT msg.conversation_id FROM messages msg WHERE msg.id = media.message_id"
            ")"
        )
    )

    # 4. Validate backfilled rows before enforcing NOT NULL and FK.
    null_conv = int(
        conn.execute(
            sa.text("SELECT COUNT(*) FROM media WHERE conversation_id IS NULL")
        ).scalar_one()
    )
    if null_conv > 0:
        raise RuntimeError(
            f"Cannot enforce NOT NULL on media.conversation_id: {null_conv} row(s) remain NULL."
        )

    invalid_backfill = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "LEFT JOIN conversations c ON c.id = m.conversation_id "
                "WHERE c.id IS NULL OR ("
                "m.uploader_id <> c.user_a_id AND m.uploader_id <> c.user_b_id)"
            )
        ).scalar_one()
    )
    if invalid_backfill > 0:
        raise RuntimeError(
            f"Cannot enforce FK on media.conversation_id: {invalid_backfill} row(s) fail "
            "conversation existence or participant validation."
        )

    # 5. Enforce NOT NULL, restrictive FK, widened size check, and indexes.
    with op.batch_alter_table("media", schema=None) as batch_op:
        batch_op.alter_column("conversation_id", existing_type=sa.Uuid(), nullable=False)
        batch_op.create_foreign_key(
            op.f("fk_media_conversation_id_conversations"),
            "conversations",
            ["conversation_id"],
            ["id"],
            ondelete="RESTRICT",
        )
        batch_op.drop_constraint(op.f("ck_media_size_range"), type_="check")
        batch_op.create_check_constraint(
            op.f("ck_media_size_range"),
            "0 < size_bytes AND size_bytes <= 5242896",
        )
        batch_op.create_index(op.f("ix_media_conversation_id"), ["conversation_id"], unique=False)
        batch_op.create_index(op.f("ix_media_expires_at"), ["expires_at"], unique=False)


def _preflight_downgrade_media_rows(conn: sa.Connection) -> None:
    """Validate all media rows before downgrade DDL so rollback is lossless and reversible."""
    total_rows = int(conn.execute(sa.text("SELECT COUNT(*) FROM media")).scalar_one())
    if total_rows == 0:
        return

    unlinked = int(
        conn.execute(
            sa.text("SELECT COUNT(*) FROM media WHERE message_id IS NULL")
        ).scalar_one()
    )
    if unlinked > 0:
        raise RuntimeError(
            f"Cannot downgrade media: {unlinked} media row(s) have NULL message_id "
            "and would lose their only conversation association."
        )

    missing_message = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "LEFT JOIN messages msg ON msg.id = m.message_id "
                "WHERE msg.id IS NULL"
            )
        ).scalar_one()
    )
    if missing_message > 0:
        raise RuntimeError(
            f"Cannot downgrade media: {missing_message} media row(s) "
            "reference a missing message."
        )

    conv_mismatch = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "JOIN messages msg ON msg.id = m.message_id "
                "WHERE m.conversation_id <> msg.conversation_id"
            )
        ).scalar_one()
    )
    if conv_mismatch > 0:
        raise RuntimeError(
            f"Cannot downgrade media: {conv_mismatch} media row(s) have conversation_id "
            "differing from their linked message."
        )

    missing_conv = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "JOIN messages msg ON msg.id = m.message_id "
                "LEFT JOIN conversations c ON c.id = msg.conversation_id "
                "WHERE c.id IS NULL"
            )
        ).scalar_one()
    )
    if missing_conv > 0:
        raise RuntimeError(
            f"Cannot downgrade media: {missing_conv} media row(s) "
            "resolve to a missing conversation."
        )

    non_participant = int(
        conn.execute(
            sa.text(
                "SELECT COUNT(*) FROM media m "
                "JOIN messages msg ON msg.id = m.message_id "
                "JOIN conversations c ON c.id = msg.conversation_id "
                "WHERE m.uploader_id <> c.user_a_id AND m.uploader_id <> c.user_b_id"
            )
        ).scalar_one()
    )
    if non_participant > 0:
        raise RuntimeError(
            f"Cannot downgrade media: {non_participant} media row(s) have an uploader "
            "who is not a participant in the associated conversation."
        )

    oversized = int(
        conn.execute(
            sa.text("SELECT COUNT(*) FROM media WHERE size_bytes > 5242880")
        ).scalar_one()
    )
    if oversized > 0:
        raise RuntimeError(
            f"Cannot downgrade media: {oversized} row(s) exceed legacy 5242880-byte constraint."
        )


def downgrade() -> None:
    """Restore pre-P6.2 schema without silent data deletion or association loss.

    Fails closed before any DDL if any media row has ``message_id IS NULL``, references a
    missing message/conversation, has a ``conversation_id`` differing from its linked message,
    has a non-participant ``uploader_id``, or exceeds the legacy 5242880-byte size constraint.
    """
    conn = op.get_bind()
    _preflight_downgrade_media_rows(conn)

    with op.batch_alter_table("media", schema=None) as batch_op:
        batch_op.drop_index(op.f("ix_media_expires_at"))
        batch_op.drop_index(op.f("ix_media_conversation_id"))
        batch_op.drop_constraint(op.f("ck_media_size_range"), type_="check")
        batch_op.create_check_constraint(
            op.f("ck_media_size_range"),
            "0 < size_bytes AND size_bytes <= 5242880",
        )
        batch_op.drop_constraint(op.f("fk_media_conversation_id_conversations"), type_="foreignkey")
        batch_op.drop_column("conversation_id")
