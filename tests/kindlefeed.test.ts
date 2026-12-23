import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import { createApp } from "../src/app.js";
import { openDatabase, upsertArticle, upsertSource } from "../src/db.js";
import {
  articleToMarkdownDocument,
  articleToStandaloneHtml,
  articlesToEpub,
} from "../src/exporters.js";
import {
  type FetchFn,
  discoverBlogLinks,
  discoverFeedUrl,
  extractArticle,
} from "../src/extractor.js";
import {
  exportArticlesToDisk,
  importSourcesFromJson,
  scrapeSource,
} from "../src/services.js";

const SAMPLE_ARTICLE_HTML = `<!DOCTYPE html>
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
</html>`;

const SAMPLE_INDEX_HTML = `<!DOCTYPE html>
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
</html>`;

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8" ?>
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
</rss>`;

describe("Extractor", () => {
  it("extracts cleanly formatted HTML and Markdown", async () => {
    const extracted = await extractArticle({
      url: "https://example.com/posts/clean-parsing",
      html: SAMPLE_ARTICLE_HTML,
    });

    assert.equal(extracted.title, "Clean Parsing Guide");
    assert.equal(extracted.author, "Jane Doe");
    assert.equal(extracted.site_name, "example.com");
    assert.ok(extracted.word_count > 15);

    assert.ok(!extracted.content_html.includes("Accept cookies"));
    assert.ok(!extracted.content_html.includes("Copyright 2026"));
    assert.ok(extracted.content_html.includes("https://example.com/docs/intro"));
    assert.ok(extracted.content_html.includes("https://example.com/images/diagram.png"));

    assert.ok(extracted.content_markdown.includes("## Code Sample"));
    assert.ok(extracted.content_markdown.includes("```python"));
    assert.ok(extracted.content_markdown.includes('return "world"'));
    assert.ok(extracted.content_markdown.includes("> A clean reader experience matters."));
    assert.ok(
      extracted.content_markdown.includes("[relative link](https://example.com/docs/intro)"),
    );
  });

  it("supports custom CSS selector extraction", async () => {
    const extracted = await extractArticle({
      url: "https://example.com/posts/clean-parsing",
      html: SAMPLE_ARTICLE_HTML,
      cssSelector: "article.post-body",
    });
    assert.ok(extracted.content_markdown.includes("```python"));
    assert.ok(extracted.content_text.includes("First paragraph"));
  });

  it("discovers RSS feed links and filters blog index links", () => {
    const feedUrl = discoverFeedUrl(
      SAMPLE_ARTICLE_HTML,
      "https://example.com/posts/clean-parsing",
    );
    assert.equal(feedUrl, "https://example.com/feed.xml");

    const { pageTitle, items } = discoverBlogLinks(
      SAMPLE_INDEX_HTML,
      "https://example.com/",
      "/posts/",
      5,
    );
    assert.equal(pageTitle, "My Tech Blog");
    assert.deepEqual(
      items.map((i) => i.url),
      [
        "https://example.com/posts/first-post",
        "https://example.com/posts/second-post",
      ],
    );
  });
});

describe("Exporters", () => {
  it("generates Markdown, standalone HTML, and a valid EPUB archive", async () => {
    const db = openDatabase(":memory:");
    try {
      const extracted = await extractArticle({
        url: "https://example.com/posts/clean-parsing",
        html: SAMPLE_ARTICLE_HTML,
      });
      const { article } = upsertArticle(db, extracted);

      const mdDoc = articleToMarkdownDocument(article);
      assert.ok(mdDoc.startsWith("---\n"));
      assert.ok(mdDoc.includes('title: "Clean Parsing Guide"'));
      assert.ok(mdDoc.includes("# Clean Parsing Guide"));

      const htmlDoc = articleToStandaloneHtml(article);
      assert.ok(htmlDoc.includes("<!DOCTYPE html>"));
      assert.ok(htmlDoc.includes("Clean Parsing Guide"));

      const epubBuf = await articlesToEpub([article], "Test Digest");
      const zip = await JSZip.loadAsync(epubBuf);
      const expectedFiles = [
        "mimetype",
        "META-INF/container.xml",
        "OEBPS/content.opf",
        "OEBPS/toc.ncx",
        "OEBPS/nav.xhtml",
        "OEBPS/chapter_001.xhtml",
      ];

      for (const file of expectedFiles) {
        assert.ok(zip.file(file), `Missing EPUB entry: ${file}`);
      }
      assert.equal(await zip.file("mimetype")!.async("string"), "application/epub+zip");

      // Parse every XML/XHTML entry with strict XML parser
      const dom = new JSDOM();
      const parser = new dom.window.DOMParser();
      for (const xmlPath of expectedFiles.slice(1)) {
        const xmlText = await zip.file(xmlPath)!.async("string");
        const doc = parser.parseFromString(xmlText, "application/xml");
        const parseErr = doc.querySelector("parsererror");
        assert.equal(parseErr, null, `Invalid XML in ${xmlPath}: ${parseErr?.textContent}`);
      }
    } finally {
      db.close();
    }
  });
});

describe("Services & Express Web App", () => {
  it("scrapes a mocked RSS source, imports sources.json, and exports to disk", async () => {
    const db = openDatabase(":memory:");
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "kf-test-"));
    try {
      const cfgPath = path.join(tmpDir, "sources.json");
      await fs.writeFile(
        cfgPath,
        JSON.stringify({
          sources: [
            {
              name: "Blog A",
              url: "https://example.com/feed.xml",
              source_type: "rss",
              max_articles: 3,
              is_active: true,
            },
          ],
        }),
        "utf-8",
      );

      const sync = await importSourcesFromJson(db, cfgPath);
      assert.deepEqual(sync, { created: 1, updated: 0 });

      const { source } = upsertSource(db, {
        url: "https://example.com/feed.xml",
        source_type: "rss",
        max_articles: 5,
      });

      const fakeFetch: FetchFn = async (url) => {
        if (url.endsWith("feed.xml")) {
          return { text: SAMPLE_RSS, finalUrl: url, contentType: "application/rss+xml" };
        }
        return { text: SAMPLE_ARTICLE_HTML, finalUrl: url, contentType: "text/html" };
      };

      const report = await scrapeSource(db, source, false, fakeFetch);
      assert.equal(report.discovered, 1);
      assert.equal(report.created, 1);
      assert.deepEqual(report.errors, []);

      const { article } = upsertArticle(
        db,
        await extractArticle({
          url: "https://example.com/posts/clean-parsing",
          html: SAMPLE_ARTICLE_HTML,
        }),
      );
      const written = await exportArticlesToDisk([article], "md", path.join(tmpDir, "exports"));
      assert.equal(written.length, 1);
      const savedMd = await fs.readFile(written[0], "utf-8");
      assert.ok(savedMd.includes("Clean Parsing Guide"));
    } finally {
      db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("serves feed, reader, sources, and export endpoints over HTTP", async () => {
    const db = openDatabase(":memory:");
    const fakeFetch: FetchFn = async (url) => ({
      text: SAMPLE_ARTICLE_HTML,
      finalUrl: url,
      contentType: "text/html",
    });
    const app = createApp(db, { fetcher: fakeFetch });
    const server = app.listen(0);

    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;

      const feedRes = await fetch(`${base}/`);
      assert.equal(feedRes.status, 200);
      assert.ok((await feedRes.text()).includes("KindleFeed"));

      const sourcesRes = await fetch(`${base}/sources`);
      assert.equal(sourcesRes.status, 200);

      // Quick scrape via POST
      const scrapeRes = await fetch(`${base}/scrape-url`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ url: "https://example.com/posts/clean-parsing" }),
        redirect: "manual",
      });
      assert.equal(scrapeRes.status, 302);
      const location = scrapeRes.headers.get("location") ?? "";
      assert.match(location, /^\/articles\/\d+$/);

      const readerRes = await fetch(`${base}${location}`);
      assert.equal(readerRes.status, 200);
      assert.ok((await readerRes.text()).includes("Clean Parsing Guide"));

      for (const [fmt, expectedCt] of [
        ["md", "text/markdown"],
        ["html", "text/html"],
        ["epub", "application/epub+zip"],
      ] as const) {
        const expRes = await fetch(`${base}${location}/export/${fmt}`);
        assert.equal(expRes.status, 200);
        assert.ok((expRes.headers.get("content-type") ?? "").includes(expectedCt));
      }

      const digestRes = await fetch(`${base}/digest.epub`);
      assert.equal(digestRes.status, 200);
      assert.ok((digestRes.headers.get("content-type") ?? "").includes("application/epub+zip"));
    } finally {
      server.close();
      db.close();
    }
  });
});
