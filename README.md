# KindleFeed (TypeScript / Node.js)

A clean, minimal TypeScript + Node.js web app and CLI tool to scrape your chosen websites, blogs, and RSS/Atom feeds and extract their article content formatted into distraction-free HTML, Markdown (`.md`), and Kindle-ready EPUB (`.epub`).

## Features

- **Choice Websites & Feed Discovery**: Add RSS/Atom feeds, blog index pages (with automatic feed discovery or smart article link extraction + optional regex filter), or single article URLs.
- **Clean Extraction & Formatting**: Uses `@mozilla/readability`, `jsdom`, `cheerio`, and `turndown` to strip navigation, cookie banners, ads, and boilerplate while preserving headings, lists, blockquotes, tables, images (with resolved URLs), and fenced code blocks with language tags.
- **Distraction-Free Reader UI**: Express + EJS web app with Light / Sepia / Dark themes, Reader vs. Raw Markdown toggle, search & filter (`All`, `Unread`, `Starred`, by source), and one-click Quick Scrape for any URL.
- **Exports**: Download any article as `.md` (with YAML frontmatter), standalone `.html`, or `.epub`, or bundle your feed into a `kindlefeed-digest.epub`.
- **SQLite Storage + `sources.json` Sync**: Persists sources and extracted articles in `kindlefeed.db` (`better-sqlite3`).

## Setup

```bash
npm install
```

## Run the Web App

```bash
# Development (TypeScript directly with hot-reload)
npm run dev

# Or compile and run built JS
npm run build
npm start
```

Open <http://127.0.0.1:3000/> to browse the feed, paste a URL to extract immediately, or visit `/sources` to manage your choice websites.

## CLI Usage (`npm run scrape`)

```bash
# Import sources from sources.json and scrape all active websites
npm run scrape -- --sync-sources

# Scrape all active configured sources
npm run scrape

# Scrape a specific source by ID or name
npm run scrape -- --source "Simon Willison"

# Scrape a single URL right away
npm run scrape -- --url "https://example.com/some-blog-post"

# Export scraped articles to exports/ as .md, .html, or .epub
npm run scrape -- --export md
npm run scrape -- --export epub
```

## Type-Check & Tests

```bash
npm run build
npm test
```
