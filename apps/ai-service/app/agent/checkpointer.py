"""LangGraph checkpointer setup for Postgres (production) and SQLite (local).

Postgres uses ``AsyncPostgresSaver`` on a Psycopg 3 connection pool with
``autocommit=True`` and ``dict_row``, as required by the saver's migrations.
Local development uses ``AsyncSqliteSaver`` on a file next to the SQLite store.
``InMemorySaver`` is never selected here; tests opt into it directly.

The serializer choice is explicit instead of relying on the
``LANGGRAPH_STRICT_MSGPACK`` environment variable being set before import, so
strict mode works even when settings come from ``.env``.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import aiosqlite
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from app.config import Settings


def normalize_psycopg_dsn(dsn: str) -> str:
    """Psycopg wants ``postgresql://``; hosted providers often hand out ``postgres://``."""

    cleaned = dsn.strip()
    if cleaned.startswith("postgres://"):
        return "postgresql://" + cleaned[len("postgres://") :]
    return cleaned


def build_serializer(settings: Settings) -> JsonPlusSerializer:
    """Strict msgpack allowlist for agent checkpoints unless explicitly disabled."""

    allowed_modules: bool | None = None if settings.langgraph_strict_msgpack else True
    return JsonPlusSerializer(
        pickle_fallback=False,
        allowed_msgpack_modules=allowed_modules,
    )


@asynccontextmanager
async def open_checkpointer(settings: Settings) -> AsyncIterator[BaseCheckpointSaver]:
    """Open the configured checkpointer, run migrations, and close it on exit."""

    serializer = build_serializer(settings)
    if settings.database_url:
        pool = AsyncConnectionPool(
            conninfo=normalize_psycopg_dsn(settings.database_url),
            min_size=1,
            max_size=10,
            open=False,
            kwargs={
                "autocommit": True,
                "row_factory": dict_row,
                "prepare_threshold": 0,
            },
        )
        await pool.open(wait=True)
        try:
            saver = AsyncPostgresSaver(pool, serde=serializer)
            await saver.setup()
            yield saver
        finally:
            await pool.close()
        return

    path: Path = settings.resolved_checkpoint_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = await aiosqlite.connect(str(path))
    try:
        saver = AsyncSqliteSaver(conn, serde=serializer)
        await saver.setup()
        yield saver
    finally:
        await conn.close()
