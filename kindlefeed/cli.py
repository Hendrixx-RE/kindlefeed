from __future__ import annotations

import argparse
import asyncio
import sys
from typing import Literal, cast

from .db import find_sources_by_query, list_articles, open_database
from .services import (
    export_articles_to_disk,
    import_sources_from_json,
    scrape_all_active_sources,
    scrape_single_url,
    scrape_source,
)


async def _run(args: argparse.Namespace) -> None:
    db = open_database()
    try:
        if args.sync_sources:
            created, updated = import_sources_from_json(db)
            print(f"Synced sources.json: {created} created, {updated} updated.")

        exported_articles = []

        if args.url:
            article, created = await scrape_single_url(db, args.url, args.css_selector)
            verb = "Created" if created else "Updated"
            print(
                f"{verb} [{article.id}] {article.title} "
                f"({article.word_count} words, {article.reading_time_minutes} min)"
            )
            exported_articles = [article]
        else:
            if args.source:
                matched = find_sources_by_query(db, args.source)
                if not matched:
                    raise SystemExit(f"No source matched: {args.source}")
                reports = [await scrape_source(db, src, args.force) for src in matched]
            else:
                reports = await scrape_all_active_sources(db, args.force)

            if not reports:
                print(
                    "No active sources to scrape. Add sources in the web UI or pass "
                    "--sync-sources / --url."
                )

            for report in reports:
                print(
                    f"- {report.source_name}: discovered={report.discovered}, "
                    f"created={report.created}, updated={report.updated}, skipped={report.skipped}"
                )
                for err in report.errors:
                    print(f"  ! {err}", file=sys.stderr)

            exported_articles = list_articles(db, limit=30)

        if args.export:
            fmt = args.export
            if fmt not in ("md", "html", "epub"):
                raise SystemExit(f"Unsupported export format: {fmt} (expected md, html, or epub)")
            if exported_articles:
                paths = export_articles_to_disk(
                    exported_articles, cast(Literal["md", "html", "epub"], fmt)
                )
                for p in paths:
                    print(f"Exported: {p}")
    finally:
        db.close()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="kindlefeed-scrape",
        description="Scrape articles and feeds into KindleFeed.",
    )
    parser.add_argument("--url", help="Scrape a single article URL directly")
    parser.add_argument("--css-selector", default="", help="Optional CSS selector when using --url")
    parser.add_argument("--source", help="Scrape a specific configured source by ID or name")
    parser.add_argument(
        "--sync-sources", action="store_true", help="Import/update sources from sources.json first"
    )
    parser.add_argument("--force", action="store_true", help="Re-scrape articles that already exist")
    parser.add_argument("--export", help="Export scraped articles to exports/ (md, html, or epub)")

    args = parser.parse_args(argv)
    asyncio.run(_run(args))


if __name__ == "__main__":
    main()
