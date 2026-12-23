# KindleFeed (Python / FastAPI)

A clean, minimal Python + FastAPI web app and CLI tool to scrape your chosen websites, blogs, and RSS/Atom feeds and extract their article content formatted into distraction-free HTML, Markdown (`.md`), and Kindle-ready EPUB (`.epub`).

## Features

- **Choice Websites & Feed Discovery**: Add RSS/Atom feeds, blog index pages (with automatic feed discovery or smart article link extraction + optional regex filter), or single article URLs.
- **Clean Extraction & Formatting**: Uses `readability-lxml`, `beautifulsoup4` (`lxml`), `feedparser`, `httpx`, and `markdownify` to strip navigation, cookie banners, ads, and boilerplate while preserving headings, lists, blockquotes, tables, images (with resolved URLs), and fenced code blocks with language tags.
- **Full Editorial Web UI/UX**: FastAPI + Jinja2 app with **Paper / Sepia / Dusk / OLED** themes, Reader typography controls (`Aa`), Focus Mode, auto-generated Table of Contents, Command Palette (`Cmd/Ctrl + K`), keyboard navigation (`J`/`K`/`O`/`M`/`S`/`V`/`F`/`?`), Cards/Compact feed layouts, and one-click Quick Clip URL extraction.
- **Exports**: Download any article as `.md` (with YAML frontmatter), standalone `.html`, or `.epub`, or bundle your feed into `kindlefeed-digest.epub`.
- **SQLite Storage + `sources.json` Sync**: Persists sources and extracted articles in `kindlefeed.db` using Python's built-in `sqlite3`.

## Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Run the Web App

```bash
# Run FastAPI + Uvicorn (default: http://127.0.0.1:3000/)
python -m kindlefeed.server

# Or with hot-reload during development
uvicorn kindlefeed.server:app --reload --port 3000
```

Open <http://127.0.0.1:3000/> to browse the feed, paste a URL to extract immediately, or visit `/sources` to manage your choice websites.

## CLI Usage

```bash
# Import sources from sources.json and scrape all active websites
python -m kindlefeed.cli --sync-sources

# Scrape all active configured sources
python -m kindlefeed.cli

# Scrape a specific source by ID or name
python -m kindlefeed.cli --source "Simon Willison"

# Scrape a single URL right away
python -m kindlefeed.cli --url "https://example.com/some-blog-post"

# Export scraped articles to exports/ as .md, .html, or .epub
python -m kindlefeed.cli --export md
python -m kindlefeed.cli --export epub
```

## Tests

```bash
pytest
```
