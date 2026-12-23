from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
from typing import Literal, cast
from urllib.parse import urlparse

from .db import (
    get_existing_article_urls,
    list_sources,
    update_source_scrape_status,
    upsert_article,
    upsert_source,
)
from .exporters import (
    article_to_markdown_document,
    article_to_standalone_html,
    articles_to_epub,
    slugify_filename,
)
from .extractor import (
    FetchFn,
    default_fetch_url,
    discover_source_urls,
    extract_article,
)
from .models import (
    ArticleRecord,
    ScrapeReport,
    SourceInput,
    SourceRecord,
    SourceType,
    SOURCE_TYPE_LABELS,
)

DEFAULT_SOURCES_FILE = Path.cwd() / "sources.json"
DEFAULT_EXPORTS_DIR = Path.cwd() / "exports"


async def scrape_single_url(
    db: sqlite3.Connection,
    url: str,
    css_selector: str = "",
    source_id: int | None = None,
    fetcher: FetchFn = default_fetch_url,
) -> tuple[ArticleRecord, bool]:
    extracted = await extract_article(url=url, css_selector=css_selector, fetcher=fetcher)
    return upsert_article(db, extracted, source_id)


async def scrape_source(
    db: sqlite3.Connection,
    source: SourceRecord,
    force_refresh: bool = False,
    fetcher: FetchFn = default_fetch_url,
) -> ScrapeReport:
    report = ScrapeReport(source_name=source.name or source.url)
    resolved_name = source.name

    try:
        feed_title, items = await discover_source_urls(
            source.url,
            source.source_type,
            source.link_pattern,
            source.max_articles,
            fetcher,
        )

        if not resolved_name and feed_title:
            resolved_name = feed_title[:200]
        elif not resolved_name:
            resolved_name = (urlparse(source.url).hostname or "").removeprefix("www.")[:200]

        report.source_name = resolved_name or source.url
        report.discovered = len(items)

        existing_urls = get_existing_article_urls(db, [item.url for item in items])

        for item in items:
            if not force_refresh and item.url in existing_urls:
                report.skipped += 1
                continue

            try:
                extracted = await extract_article(
                    url=item.url,
                    css_selector=source.css_selector,
                    fallback_title=item.title,
                    fallback_author=item.author,
                    fallback_published=item.published_at,
                    fallback_html=item.fallback_html,
                    fetcher=fetcher,
                )
                if not extracted.content_text.strip():
                    report.errors.append(f"{item.url}: extracted empty content")
                    continue
                _, created = upsert_article(db, extracted, source.id)
                if created:
                    report.created += 1
                else:
                    report.updated += 1
            except Exception as exc:
                report.errors.append(f"{item.url}: {exc}")

        update_source_scrape_status(db, source.id, resolved_name, "\n".join(report.errors[:5]))
    except Exception as exc:
        report.errors.append(str(exc))
        update_source_scrape_status(db, source.id, resolved_name, str(exc))

    return report


async def scrape_all_active_sources(
    db: sqlite3.Connection,
    force_refresh: bool = False,
    fetcher: FetchFn = default_fetch_url,
) -> list[ScrapeReport]:
    active = list_sources(db, active_only=True)
    return [await scrape_source(db, src, force_refresh, fetcher) for src in active]


def import_sources_from_json(
    db: sqlite3.Connection, file_path: str | Path = DEFAULT_SOURCES_FILE
) -> tuple[int, int]:
    path = Path(file_path)
    if not path.exists():
        return 0, 0

    parsed = json.loads(path.read_text(encoding="utf-8"))
    entries = parsed if isinstance(parsed, list) else parsed.get("sources", [])

    created = 0
    updated = 0
    for entry in entries:
        url = str(entry.get("url", "")).strip()
        if not url:
            continue
        raw_type = str(entry.get("source_type", "auto"))
        source_type: SourceType = (
            cast(SourceType, raw_type) if raw_type in SOURCE_TYPE_LABELS else "auto"
        )
        _, was_created = upsert_source(
            db,
            SourceInput(
                name=str(entry.get("name", "")),
                url=url,
                source_type=source_type,
                css_selector=str(entry.get("css_selector", "")),
                link_pattern=str(entry.get("link_pattern", "")),
                max_articles=int(entry.get("max_articles", 10) or 10),
                is_active=bool(entry.get("is_active", True)),
            ),
        )
        if was_created:
            created += 1
        else:
            updated += 1

    return created, updated


def export_sources_to_json(
    db: sqlite3.Connection, file_path: str | Path = DEFAULT_SOURCES_FILE
) -> Path:
    path = Path(file_path)
    sources = [
        {
            "name": src.name,
            "url": src.url,
            "source_type": src.source_type,
            "css_selector": src.css_selector,
            "link_pattern": src.link_pattern,
            "max_articles": src.max_articles,
            "is_active": src.is_active,
        }
        for src in list_sources(db)
    ]
    path.write_text(f"{json.dumps({'sources': sources}, indent=2)}\n", encoding="utf-8")
    return path


def export_articles_to_disk(
    articles: list[ArticleRecord],
    fmt: Literal["md", "html", "epub"] = "md",
    output_dir: str | Path = DEFAULT_EXPORTS_DIR,
) -> list[Path]:
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []

    if fmt == "epub":
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%S")
        out_path = out_dir / f"kindlefeed-digest-{stamp}.epub"
        out_path.write_bytes(articles_to_epub(articles))
        written.append(out_path)
        return written

    for article in articles:
        slug = slugify_filename(article.title, f"article-{article.id}")
        if fmt == "md":
            out_path = out_dir / f"{article.id}-{slug}.md"
            out_path.write_text(article_to_markdown_document(article), encoding="utf-8")
            written.append(out_path)
        elif fmt == "html":
            out_path = out_dir / f"{article.id}-{slug}.html"
            out_path.write_text(article_to_standalone_html(article), encoding="utf-8")
            written.append(out_path)

    return written
