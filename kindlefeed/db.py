from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import re
import sqlite3
from typing import cast

from .models import (
    ArticleFilterMode,
    ArticleRecord,
    ArticleSortMode,
    ExtractedArticle,
    SourceInput,
    SourceRecord,
    SourceType,
    SOURCE_TYPE_LABELS,
)

DEFAULT_DB_PATH = Path.cwd() / "kindlefeed.db"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def open_database(db_path: str | Path = DEFAULT_DB_PATH) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA foreign_keys = ON")
    init_schema(conn)
    return conn


def init_schema(db: sqlite3.Connection) -> None:
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS sources (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL UNIQUE,
          source_type TEXT NOT NULL DEFAULT 'auto',
          css_selector TEXT NOT NULL DEFAULT '',
          link_pattern TEXT NOT NULL DEFAULT '',
          max_articles INTEGER NOT NULL DEFAULT 10,
          is_active INTEGER NOT NULL DEFAULT 1,
          last_scraped_at TEXT,
          last_error TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS articles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
          url TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          author TEXT NOT NULL DEFAULT '',
          site_name TEXT NOT NULL DEFAULT '',
          published_at TEXT,
          lead_image TEXT NOT NULL DEFAULT '',
          excerpt TEXT NOT NULL DEFAULT '',
          content_html TEXT NOT NULL,
          content_markdown TEXT NOT NULL,
          content_text TEXT NOT NULL,
          word_count INTEGER NOT NULL DEFAULT 0,
          reading_time_minutes INTEGER NOT NULL DEFAULT 1,
          is_read INTEGER NOT NULL DEFAULT 0,
          is_starred INTEGER NOT NULL DEFAULT 0,
          scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_articles_published ON articles(published_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_articles_source ON articles(source_id);
        """
    )
    db.commit()


def _normalize_source_type(raw: str) -> SourceType:
    if raw in SOURCE_TYPE_LABELS:
        return cast(SourceType, raw)
    return "auto"


def _map_source(row: sqlite3.Row) -> SourceRecord:
    keys = row.keys()
    return SourceRecord(
        id=int(row["id"]),
        name=str(row["name"]),
        url=str(row["url"]),
        source_type=_normalize_source_type(str(row["source_type"])),
        css_selector=str(row["css_selector"]),
        link_pattern=str(row["link_pattern"]),
        max_articles=int(row["max_articles"]),
        is_active=bool(row["is_active"]),
        last_scraped_at=row["last_scraped_at"],
        last_error=str(row["last_error"]),
        created_at=str(row["created_at"]),
        article_count=int(row["article_count"]) if "article_count" in keys else 0,
    )


def _map_article(row: sqlite3.Row) -> ArticleRecord:
    return ArticleRecord(
        id=int(row["id"]),
        source_id=int(row["source_id"]) if row["source_id"] is not None else None,
        url=str(row["url"]),
        title=str(row["title"]),
        author=str(row["author"]),
        site_name=str(row["site_name"]),
        published_at=row["published_at"],
        lead_image=str(row["lead_image"]),
        excerpt=str(row["excerpt"]),
        content_html=str(row["content_html"]),
        content_markdown=str(row["content_markdown"]),
        content_text=str(row["content_text"]),
        word_count=int(row["word_count"]),
        reading_time_minutes=int(row["reading_time_minutes"]),
        is_read=bool(row["is_read"]),
        is_starred=bool(row["is_starred"]),
        scraped_at=str(row["scraped_at"]),
        created_at=str(row["created_at"]),
    )


def list_sources(db: sqlite3.Connection, active_only: bool = False) -> list[SourceRecord]:
    where = "WHERE s.is_active = 1" if active_only else ""
    rows = db.execute(
        f"""
        SELECT s.*, COUNT(a.id) AS article_count
        FROM sources s
        LEFT JOIN articles a ON a.source_id = s.id
        {where}
        GROUP BY s.id
        ORDER BY s.is_active DESC, s.name ASC, s.url ASC
        """
    ).fetchall()
    return [_map_source(r) for r in rows]


def get_source_by_id(db: sqlite3.Connection, source_id: int) -> SourceRecord | None:
    row = db.execute("SELECT * FROM sources WHERE id = ?", (source_id,)).fetchone()
    return _map_source(row) if row else None


def find_sources_by_query(db: sqlite3.Connection, query: str) -> list[SourceRecord]:
    cleaned = query.strip()
    if re.fullmatch(r"\d+", cleaned):
        src = get_source_by_id(db, int(cleaned))
        return [src] if src else []
    like = f"%{cleaned}%"
    rows = db.execute(
        "SELECT * FROM sources WHERE name LIKE ? OR url LIKE ?",
        (like, like),
    ).fetchall()
    return [_map_source(r) for r in rows]


def upsert_source(db: sqlite3.Connection, data: SourceInput) -> tuple[SourceRecord, bool]:
    url = data.url.strip()
    existing = db.execute("SELECT id FROM sources WHERE url = ?", (url,)).fetchone()

    name = data.name.strip()[:200]
    source_type = _normalize_source_type(data.source_type)
    css_selector = data.css_selector.strip()
    link_pattern = data.link_pattern.strip()
    max_articles = max(1, int(data.max_articles or 10))
    is_active = 1 if data.is_active else 0

    if existing:
        source_id = int(existing["id"])
        db.execute(
            """
            UPDATE sources
            SET name = ?, source_type = ?, css_selector = ?, link_pattern = ?, max_articles = ?, is_active = ?
            WHERE id = ?
            """,
            (name, source_type, css_selector, link_pattern, max_articles, is_active, source_id),
        )
        db.commit()
        return get_source_by_id(db, source_id), False  # type: ignore[return-value]

    cur = db.execute(
        """
        INSERT INTO sources (name, url, source_type, css_selector, link_pattern, max_articles, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (name, url, source_type, css_selector, link_pattern, max_articles, is_active),
    )
    db.commit()
    return get_source_by_id(db, int(cur.lastrowid)), True  # type: ignore[return-value]


def update_source_by_id(
    db: sqlite3.Connection, source_id: int, data: SourceInput
) -> SourceRecord | None:
    if not get_source_by_id(db, source_id):
        return None
    db.execute(
        """
        UPDATE sources
        SET name = ?, url = ?, source_type = ?, css_selector = ?, link_pattern = ?, max_articles = ?, is_active = ?
        WHERE id = ?
        """,
        (
            data.name.strip()[:200],
            data.url.strip(),
            _normalize_source_type(data.source_type),
            data.css_selector.strip(),
            data.link_pattern.strip(),
            max(1, int(data.max_articles or 10)),
            1 if data.is_active else 0,
            source_id,
        ),
    )
    db.commit()
    return get_source_by_id(db, source_id)


def update_source_scrape_status(
    db: sqlite3.Connection, source_id: int, name: str, last_error: str
) -> None:
    db.execute(
        """
        UPDATE sources
        SET name = ?, last_scraped_at = ?, last_error = ?
        WHERE id = ?
        """,
        (name[:200], _utc_now_iso(), last_error, source_id),
    )
    db.commit()


def toggle_source_active(db: sqlite3.Connection, source_id: int) -> SourceRecord | None:
    db.execute(
        "UPDATE sources SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE id = ?",
        (source_id,),
    )
    db.commit()
    return get_source_by_id(db, source_id)


def delete_source(db: sqlite3.Connection, source_id: int) -> None:
    db.execute("DELETE FROM sources WHERE id = ?", (source_id,))
    db.commit()


def list_articles(
    db: sqlite3.Connection,
    *,
    q: str = "",
    filter_mode: ArticleFilterMode = "all",
    source_id: int | None = None,
    sort_mode: ArticleSortMode = "newest",
    limit: int = 100,
) -> list[ArticleRecord]:
    clauses: list[str] = []
    params: list[object] = []

    if q.strip():
        like = f"%{q.strip()}%"
        clauses.append("(title LIKE ? OR site_name LIKE ? OR author LIKE ? OR content_text LIKE ?)")
        params.extend([like, like, like, like])
    if filter_mode == "unread":
        clauses.append("is_read = 0")
    elif filter_mode == "starred":
        clauses.append("is_starred = 1")
    if source_id:
        clauses.append("source_id = ?")
        params.append(source_id)

    order_map: dict[ArticleSortMode, str] = {
        "newest": "COALESCE(published_at, created_at) DESC, created_at DESC",
        "oldest": "COALESCE(published_at, created_at) ASC, created_at ASC",
        "shortest": "reading_time_minutes ASC, word_count ASC, id DESC",
        "longest": "reading_time_minutes DESC, word_count DESC, id DESC",
    }
    order_by = order_map.get(sort_mode, order_map["newest"])
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    params.append(limit)

    rows = db.execute(
        f"""
        SELECT * FROM articles
        {where}
        ORDER BY {order_by}
        LIMIT ?
        """,
        params,
    ).fetchall()
    return [_map_article(r) for r in rows]


def get_adjacent_articles(
    db: sqlite3.Connection, article_id: int
) -> tuple[dict[str, object] | None, dict[str, object] | None]:
    rows = db.execute(
        """
        SELECT id, title
        FROM articles
        ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
        """
    ).fetchall()
    ids = [int(r["id"]) for r in rows]
    if article_id not in ids:
        return None, None
    idx = ids.index(article_id)
    prev_art = {"id": int(rows[idx - 1]["id"]), "title": str(rows[idx - 1]["title"])} if idx > 0 else None
    next_art = (
        {"id": int(rows[idx + 1]["id"]), "title": str(rows[idx + 1]["title"])}
        if idx < len(rows) - 1
        else None
    )
    return prev_art, next_art


def mark_all_articles_read(db: sqlite3.Connection, source_id: int | None = None) -> int:
    if source_id:
        cur = db.execute(
            "UPDATE articles SET is_read = 1 WHERE is_read = 0 AND source_id = ?",
            (source_id,),
        )
    else:
        cur = db.execute("UPDATE articles SET is_read = 1 WHERE is_read = 0")
    db.commit()
    return cur.rowcount


def get_article_counts(db: sqlite3.Connection) -> dict[str, int]:
    row = db.execute(
        """
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
          SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred
        FROM articles
        """
    ).fetchone()
    return {
        "total": int(row["total"] or 0),
        "unread": int(row["unread"] or 0),
        "starred": int(row["starred"] or 0),
    }


def get_article_by_id(db: sqlite3.Connection, article_id: int) -> ArticleRecord | None:
    row = db.execute("SELECT * FROM articles WHERE id = ?", (article_id,)).fetchone()
    return _map_article(row) if row else None


def get_existing_article_urls(db: sqlite3.Connection, urls: list[str]) -> set[str]:
    if not urls:
        return set()
    placeholders = ",".join("?" for _ in urls)
    rows = db.execute(f"SELECT url FROM articles WHERE url IN ({placeholders})", urls).fetchall()
    return {str(r["url"]) for r in rows}


def upsert_article(
    db: sqlite3.Connection,
    extracted: ExtractedArticle,
    source_id: int | None = None,
) -> tuple[ArticleRecord, bool]:
    existing = db.execute("SELECT id FROM articles WHERE url = ?", (extracted.url,)).fetchone()
    now = _utc_now_iso()

    if existing:
        article_id = int(existing["id"])
        db.execute(
            """
            UPDATE articles
            SET source_id = COALESCE(?, source_id),
                title = ?, author = ?, site_name = ?, published_at = ?,
                lead_image = ?, excerpt = ?, content_html = ?, content_markdown = ?,
                content_text = ?, word_count = ?, reading_time_minutes = ?, scraped_at = ?
            WHERE id = ?
            """,
            (
                source_id,
                extracted.title[:500],
                extracted.author[:255],
                extracted.site_name[:255],
                extracted.published_at,
                extracted.lead_image[:700],
                extracted.excerpt,
                extracted.content_html,
                extracted.content_markdown,
                extracted.content_text,
                extracted.word_count,
                extracted.reading_time_minutes,
                now,
                article_id,
            ),
        )
        db.commit()
        return get_article_by_id(db, article_id), False  # type: ignore[return-value]

    cur = db.execute(
        """
        INSERT INTO articles (
          source_id, url, title, author, site_name, published_at,
          lead_image, excerpt, content_html, content_markdown,
          content_text, word_count, reading_time_minutes, scraped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            source_id,
            extracted.url[:700],
            extracted.title[:500],
            extracted.author[:255],
            extracted.site_name[:255],
            extracted.published_at,
            extracted.lead_image[:700],
            extracted.excerpt,
            extracted.content_html,
            extracted.content_markdown,
            extracted.content_text,
            extracted.word_count,
            extracted.reading_time_minutes,
            now,
        ),
    )
    db.commit()
    return get_article_by_id(db, int(cur.lastrowid)), True  # type: ignore[return-value]


def toggle_article_read(db: sqlite3.Connection, article_id: int) -> ArticleRecord | None:
    db.execute(
        "UPDATE articles SET is_read = CASE WHEN is_read = 1 THEN 0 ELSE 1 END WHERE id = ?",
        (article_id,),
    )
    db.commit()
    return get_article_by_id(db, article_id)


def toggle_article_starred(db: sqlite3.Connection, article_id: int) -> ArticleRecord | None:
    db.execute(
        "UPDATE articles SET is_starred = CASE WHEN is_starred = 1 THEN 0 ELSE 1 END WHERE id = ?",
        (article_id,),
    )
    db.commit()
    return get_article_by_id(db, article_id)


def delete_article(db: sqlite3.Connection, article_id: int) -> str | None:
    article = get_article_by_id(db, article_id)
    if not article:
        return None
    db.execute("DELETE FROM articles WHERE id = ?", (article_id,))
    db.commit()
    return article.title
