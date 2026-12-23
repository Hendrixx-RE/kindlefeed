from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
import xml.etree.ElementTree as ET
import zipfile

from fastapi.testclient import TestClient

from kindlefeed.app import create_app
from kindlefeed.db import open_database, upsert_article, upsert_source
from kindlefeed.exporters import (
    article_to_markdown_document,
    article_to_standalone_html,
    articles_to_epub,
)
from kindlefeed.extractor import (
    FetchedPage,
    discover_blog_links,
    discover_feed_url,
    extract_article,
)
from kindlefeed.models import SourceInput
from kindlefeed.services import (
    export_articles_to_disk,
    import_sources_from_json,
    scrape_source,
)

SAMPLE_ARTICLE_HTML = """<!DOCTYPE html>
<html>
<head>
  <title>Clean Parsing Guide - Example Blog</title>
  <meta property="og:title" content="Clean Parsing Guide" />
  <meta name="author" content="Jane Doe" />
  <meta property="article:published_time" content="2026-05-10T12:00:00Z" />
  <link rel="alternate" type="application/rss+xml" href="/feed.xml" />
</head>
<body>
  <nav><a href="/home">Home</a><a href="/about">About</a></nav>
  <div class="cookie-banner">Accept cookies!</div>
  <article class="post-body">
    <h1>Clean Parsing Guide</h1>
    <p>First paragraph with&nbsp;entities and <a href="/docs/intro">relative link</a>.</p>
    <h2>Code Sample</h2>
    <p>Here is how we keep blocks tidy and formatted for reading on any device.</p>
    <pre><code class="language-python">def hello():
    return "world"</code></pre>
    <blockquote><p>A clean reader experience matters.</p></blockquote>
    <img data-src="/images/diagram.png" alt="Diagram" />
  </article>
  <footer>Copyright 2026</footer>
</body>
</html>"""

SAMPLE_INDEX_HTML = """<!DOCTYPE html>
<html>
<head><title>My Tech Blog</title></head>
<body>
  <nav><a href="/about">About</a><a href="/login">Login</a></nav>
  <main>
    <article><h2><a href="/posts/first-post">First Engineering Post</a></h2></article>
    <article><h2><a href="/posts/second-post">Second Deep Dive Post</a></h2></article>
    <article><h2><a href="/notes/random">Short Note</a></h2></article>
  </main>
</body>
</html>"""

SAMPLE_RSS = """<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0">
<channel>
  <title>Example Engineering Feed</title>
  <link>https://example.com/</link>
  <description>Engineering articles</description>
  <item>
    <title>Clean Parsing Guide</title>
    <link>https://example.com/posts/clean-parsing</link>
    <author>Jane Doe</author>
    <pubDate>Sun, 10 May 2026 12:00:00 GMT</pubDate>
    <description>Summary of clean parsing.</description>
  </item>
</channel>
</rss>"""


def test_extractor_clean_html_and_markdown() -> None:
    extracted = asyncio.run(
        extract_article(
            url="https://example.com/posts/clean-parsing",
            html=SAMPLE_ARTICLE_HTML,
        )
    )

    assert extracted.title == "Clean Parsing Guide"
    assert extracted.author == "Jane Doe"
    assert extracted.site_name == "example.com"
    assert extracted.word_count > 15

    assert "Accept cookies" not in extracted.content_html
    assert "Copyright 2026" not in extracted.content_html
    assert "https://example.com/docs/intro" in extracted.content_html
    assert "https://example.com/images/diagram.png" in extracted.content_html

    assert "## Code Sample" in extracted.content_markdown
    assert "```python" in extracted.content_markdown
    assert 'return "world"' in extracted.content_markdown
    assert "> A clean reader experience matters." in extracted.content_markdown
    assert "[relative link](https://example.com/docs/intro)" in extracted.content_markdown


def test_extractor_custom_css_selector() -> None:
    extracted = asyncio.run(
        extract_article(
            url="https://example.com/posts/clean-parsing",
            html=SAMPLE_ARTICLE_HTML,
            css_selector="article.post-body",
        )
    )
    assert "```python" in extracted.content_markdown
    assert "First paragraph" in extracted.content_text


def test_extractor_feed_and_blog_link_discovery() -> None:
    feed_url = discover_feed_url(
        SAMPLE_ARTICLE_HTML,
        "https://example.com/posts/clean-parsing",
    )
    assert feed_url == "https://example.com/feed.xml"

    page_title, items = discover_blog_links(
        SAMPLE_INDEX_HTML,
        "https://example.com/",
        "/posts/",
        5,
    )
    assert page_title == "My Tech Blog"
    assert [i.url for i in items] == [
        "https://example.com/posts/first-post",
        "https://example.com/posts/second-post",
    ]


def test_exporters_markdown_html_and_valid_epub() -> None:
    db = open_database(":memory:")
    try:
        extracted = asyncio.run(
            extract_article(
                url="https://example.com/posts/clean-parsing",
                html=SAMPLE_ARTICLE_HTML,
            )
        )
        article, _ = upsert_article(db, extracted)

        md_doc = article_to_markdown_document(article)
        assert md_doc.startswith("---\n")
        assert 'title: "Clean Parsing Guide"' in md_doc
        assert "# Clean Parsing Guide" in md_doc

        html_doc = article_to_standalone_html(article)
        assert "<!DOCTYPE html>" in html_doc
        assert "Clean Parsing Guide" in html_doc

        epub_bytes = articles_to_epub([article], "Test Digest")
        with zipfile.ZipFile(io.BytesIO(epub_bytes), "r") as zf:
            expected_files = [
                "mimetype",
                "META-INF/container.xml",
                "OEBPS/content.opf",
                "OEBPS/toc.ncx",
                "OEBPS/nav.xhtml",
                "OEBPS/chapter_001.xhtml",
            ]
            names = set(zf.namelist())
            for file in expected_files:
                assert file in names, f"Missing EPUB entry: {file}"
            assert zf.read("mimetype").decode("utf-8") == "application/epub+zip"

            for xml_path in expected_files[1:]:
                xml_text = zf.read(xml_path).decode("utf-8")
                ET.fromstring(xml_text)
    finally:
        db.close()


def test_services_scrape_sources_json_and_export(tmp_path: Path) -> None:
    db = open_database(":memory:")
    try:
        cfg_path = tmp_path / "sources.json"
        cfg_path.write_text(
            json.dumps(
                {
                    "sources": [
                        {
                            "name": "Blog A",
                            "url": "https://example.com/feed.xml",
                            "source_type": "rss",
                            "max_articles": 3,
                            "is_active": True,
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )

        created, updated = import_sources_from_json(db, cfg_path)
        assert (created, updated) == (1, 0)

        source, _ = upsert_source(
            db,
            SourceInput(
                url="https://example.com/feed.xml",
                source_type="rss",
                max_articles=5,
            ),
        )

        async def fake_fetch(url: str, timeout_s: float = 20.0) -> FetchedPage:
            if url.endswith("feed.xml"):
                return FetchedPage(SAMPLE_RSS, url, "application/rss+xml")
            return FetchedPage(SAMPLE_ARTICLE_HTML, url, "text/html")

        report = asyncio.run(scrape_source(db, source, False, fake_fetch))
        assert report.discovered == 1
        assert report.created == 1
        assert report.errors == []

        article, _ = upsert_article(
            db,
            asyncio.run(
                extract_article(
                    url="https://example.com/posts/clean-parsing",
                    html=SAMPLE_ARTICLE_HTML,
                )
            ),
        )
        written = export_articles_to_disk([article], "md", tmp_path / "exports")
        assert len(written) == 1
        saved_md = written[0].read_text(encoding="utf-8")
        assert "Clean Parsing Guide" in saved_md
    finally:
        db.close()


def test_fastapi_web_endpoints_and_ui_routes() -> None:
    db = open_database(":memory:")

    async def fake_fetch(url: str, timeout_s: float = 20.0) -> FetchedPage:
        return FetchedPage(SAMPLE_ARTICLE_HTML, url, "text/html")

    app = create_app(db, fetcher=fake_fetch)

    try:
        with TestClient(app) as client:
            feed_res = client.get("/")
            assert feed_res.status_code == 200
            assert "KindleFeed" in feed_res.text

            css_res = client.get("/styles.css")
            assert css_res.status_code == 200
            assert "--reader-font" in css_res.text

            js_res = client.get("/app.js")
            assert js_res.status_code == 200

            sources_res = client.get("/sources")
            assert sources_res.status_code == 200

            scrape_res = client.post(
                "/scrape-url",
                data={"url": "https://example.com/posts/clean-parsing"},
                follow_redirects=False,
            )
            assert scrape_res.status_code == 302
            location = scrape_res.headers.get("location", "")
            assert location.startswith("/articles/")

            reader_res = client.get(location)
            assert reader_res.status_code == 200
            assert "Clean Parsing Guide" in reader_res.text
            assert "reader-toc-list" in reader_res.text

            toggle_res = client.post(
                f"{location}/toggle-read",
                headers={"X-Requested-With": "fetch", "Accept": "application/json"},
            )
            assert toggle_res.status_code == 200
            assert toggle_res.json()["ok"] is True
            assert toggle_res.json()["is_read"] is True

            search_res = client.get("/api/search?q=Parsing")
            assert search_res.status_code == 200
            assert len(search_res.json()["articles"]) == 1
            assert search_res.json()["articles"][0]["title"] == "Clean Parsing Guide"

            not_found_res = client.get("/articles/999999")
            assert not_found_res.status_code == 404
            assert "Not Found" in not_found_res.text

            for fmt, expected_ct in (
                ("md", "text/markdown"),
                ("html", "text/html"),
                ("epub", "application/epub+zip"),
            ):
                exp_res = client.get(f"{location}/export/{fmt}")
                assert exp_res.status_code == 200
                assert expected_ct in exp_res.headers.get("content-type", "")

            digest_res = client.get("/digest.epub")
            assert digest_res.status_code == 200
            assert "application/epub+zip" in digest_res.headers.get("content-type", "")

            # Source CRUD + edit + AJAX toggle
            create_src = client.post(
                "/sources",
                data={
                    "name": "Engineering Feed",
                    "url": "https://example.com/feed.xml",
                    "source_type": "rss",
                    "max_articles": "5",
                    "is_active": "on",
                },
                follow_redirects=False,
            )
            assert create_src.status_code == 302
            sources_html = client.get("/sources").text
            assert "Engineering Feed" in sources_html

            edit_page = client.get("/sources/1/edit")
            assert edit_page.status_code == 200
            assert "Engineering Feed" in edit_page.text

            toggle_src = client.post(
                "/sources/1/toggle",
                headers={"X-Requested-With": "fetch", "Accept": "application/json"},
            )
            assert toggle_src.status_code == 200
            assert toggle_src.json()["is_active"] is False

            # Mark all read + sort query
            mark_all = client.post(
                "/articles/mark-all-read",
                headers={"X-Requested-With": "fetch", "Accept": "application/json"},
            )
            assert mark_all.status_code == 200
            assert mark_all.json()["counts"]["unread"] == 0

            sorted_feed = client.get("/?sort=shortest")
            assert sorted_feed.status_code == 200
            assert "Clean Parsing Guide" in sorted_feed.text
    finally:
        db.close()
