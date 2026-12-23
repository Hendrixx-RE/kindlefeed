import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import {
  type AppDatabase,
  deleteArticle,
  deleteSource,
  getArticleById,
  getArticleCounts,
  getSourceById,
  listArticles,
  listSources,
  toggleArticleRead,
  toggleArticleStarred,
  toggleSourceActive,
  updateSourceById,
  upsertSource,
} from "./db.js";
import {
  articleToMarkdownDocument,
  articleToStandaloneHtml,
  articlesToEpub,
  slugifyFilename,
} from "./exporters.js";
import { type FetchFn, defaultFetchUrl } from "./extractor.js";
import {
  DEFAULT_SOURCES_FILE,
  exportSourcesToJson,
  importSourcesFromJson,
  scrapeAllActiveSources,
  scrapeSingleUrl,
  scrapeSource,
} from "./services.js";
import type { FlashMessage, SourceType } from "./types/index.js";

export interface AppOptions {
  viewsDir?: string;
  sourcesFile?: string;
  fetcher?: FetchFn;
}

const SOURCE_TYPE_LABELS: Record<SourceType, string> = {
  auto: "Auto-detect (Feed or Blog Index)",
  rss: "RSS / Atom Feed",
  blog_index: "Blog Index Page",
  single_page: "Single Article Page",
};

function parseFlashCookie(req: Request): FlashMessage[] {
  const cookieHeader = req.headers.cookie ?? "";
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === "kf_flash") {
      try {
        return JSON.parse(decodeURIComponent(rest.join("="))) as FlashMessage[];
      } catch {
        return [];
      }
    }
  }
  return [];
}

function addFlash(res: Response, type: FlashMessage["type"], text: string): void {
  const payload = encodeURIComponent(JSON.stringify([{ type, text }]));
  res.setHeader("Set-Cookie", `kf_flash=${payload}; Path=/; HttpOnly; SameSite=Lax`);
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function asyncRoute(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void fn(req, res, next).catch(next);
  };
}

export function createApp(db: AppDatabase, options: AppOptions = {}): Express {
  const app = express();
  const viewsDir = options.viewsDir ?? path.resolve(process.cwd(), "views");
  const sourcesFile = options.sourcesFile ?? DEFAULT_SOURCES_FILE;
  const fetcher = options.fetcher ?? defaultFetchUrl;

  app.set("view engine", "ejs");
  app.set("views", viewsDir);
  app.use(express.urlencoded({ extended: false }));

  // Attach flash messages & helper locals
  app.use((req, res, next) => {
    const flashes = parseFlashCookie(req);
    if (flashes.length > 0) {
      res.setHeader("Set-Cookie", "kf_flash=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
    }
    res.locals.flashes = flashes;
    res.locals.currentPath = req.path;
    res.locals.sourceTypeLabels = SOURCE_TYPE_LABELS;
    next();
  });

  function readFeedFilters(req: Request) {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rawFilter = typeof req.query.filter === "string" ? req.query.filter : "all";
    const filterMode: "all" | "unread" | "starred" =
      rawFilter === "unread" || rawFilter === "starred" ? rawFilter : "all";
    const rawSource = typeof req.query.source === "string" ? req.query.source.trim() : "";
    const sourceId = /^\d+$/.test(rawSource) ? Number(rawSource) : null;
    return { q, filterMode, selectedSource: rawSource, sourceId };
  }

  app.get("/", (req, res) => {
    const { q, filterMode, selectedSource, sourceId } = readFeedFilters(req);
    const articles = listArticles(db, { q, filter: filterMode, sourceId, limit: 100 });
    const sources = listSources(db);
    const counts = getArticleCounts(db);

    res.render("article_list", {
      pageTitle: "Feed · KindleFeed",
      articles,
      sources,
      q,
      filterMode,
      selectedSource,
      counts,
    });
  });

  app.post(
    "/scrape-url",
    asyncRoute(async (req, res) => {
      const url = String(req.body.url ?? "").trim();
      const cssSelector = String(req.body.css_selector ?? "").trim();

      if (!isValidHttpUrl(url)) {
        addFlash(res, "error", "Please enter a valid http(s) URL.");
        res.redirect("/");
        return;
      }

      try {
        const { article, created } = await scrapeSingleUrl(db, url, cssSelector, null, fetcher);
        addFlash(res, "success", `${created ? "Extracted" : "Re-extracted"}: ${article.title}`);
        res.redirect(`/articles/${article.id}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        addFlash(res, "error", `Failed to scrape ${url}: ${msg}`);
        res.redirect("/");
      }
    }),
  );

  app.post(
    "/scrape-all",
    asyncRoute(async (req, res) => {
      const force = req.body.force === "1";
      const reports = await scrapeAllActiveSources(db, force, fetcher);
      if (reports.length === 0) {
        addFlash(res, "info", "No active sources configured. Add a website first.");
        res.redirect("/sources");
        return;
      }

      const created = reports.reduce((acc, r) => acc + r.created, 0);
      const updated = reports.reduce((acc, r) => acc + r.updated, 0);
      const errors = reports.reduce((acc, r) => acc + r.errors.length, 0);
      let msg = `Scraped ${reports.length} source(s): ${created} new, ${updated} updated.`;
      if (errors > 0) {
        msg += ` (${errors} error(s) — check Sources for details.)`;
        addFlash(res, "warning", msg);
      } else {
        addFlash(res, "success", msg);
      }
      res.redirect("/");
    }),
  );

  app.get(
    "/digest.epub",
    asyncRoute(async (req, res) => {
      const { q, filterMode, sourceId } = readFeedFilters(req);
      const articles = listArticles(db, { q, filter: filterMode, sourceId, limit: 30 });
      if (articles.length === 0) {
        addFlash(res, "info", "No articles to bundle into an EPUB digest.");
        res.redirect("/");
        return;
      }
      const buf = await articlesToEpub(articles, "KindleFeed Digest");
      res.setHeader("Content-Type", "application/epub+zip");
      res.setHeader("Content-Disposition", 'attachment; filename="kindlefeed-digest.epub"');
      res.send(buf);
    }),
  );

  app.get("/articles/:id", (req, res) => {
    const article = getArticleById(db, Number(req.params.id));
    if (!article) {
      res.status(404).send("Article not found");
      return;
    }
    res.render("article_detail", {
      pageTitle: `${article.title} · KindleFeed`,
      article,
      markdownDoc: articleToMarkdownDocument(article),
    });
  });

  app.post("/articles/:id/toggle-read", (req, res) => {
    const id = Number(req.params.id);
    if (!toggleArticleRead(db, id)) {
      res.status(404).send("Article not found");
      return;
    }
    res.redirect(`/articles/${id}`);
  });

  app.post("/articles/:id/toggle-starred", (req, res) => {
    const id = Number(req.params.id);
    if (!toggleArticleStarred(db, id)) {
      res.status(404).send("Article not found");
      return;
    }
    res.redirect(`/articles/${id}`);
  });

  app.post(
    "/articles/:id/rescrape",
    asyncRoute(async (req, res) => {
      const article = getArticleById(db, Number(req.params.id));
      if (!article) {
        res.status(404).send("Article not found");
        return;
      }
      const source = article.source_id ? getSourceById(db, article.source_id) : null;
      try {
        await scrapeSingleUrl(db, article.url, source?.css_selector ?? "", article.source_id, fetcher);
        addFlash(res, "success", "Article re-scraped and formatted.");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        addFlash(res, "error", `Re-scrape failed: ${msg}`);
      }
      res.redirect(`/articles/${article.id}`);
    }),
  );

  app.post("/articles/:id/delete", (req, res) => {
    const title = deleteArticle(db, Number(req.params.id));
    if (title) addFlash(res, "info", `Deleted: ${title}`);
    res.redirect("/");
  });

  app.get(
    "/articles/:id/export/:fmt",
    asyncRoute(async (req, res) => {
      const article = getArticleById(db, Number(req.params.id));
      if (!article) {
        res.status(404).send("Article not found");
        return;
      }
      const fmt = req.params.fmt;
      const slug = slugifyFilename(article.title, `article-${article.id}`);

      if (fmt === "md") {
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${slug}.md"`);
        res.send(articleToMarkdownDocument(article));
        return;
      }
      if (fmt === "html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${slug}.html"`);
        res.send(articleToStandaloneHtml(article));
        return;
      }
      if (fmt === "epub") {
        const buf = await articlesToEpub(
          [article],
          article.title,
          article.author || article.site_name || "KindleFeed",
        );
        res.setHeader("Content-Type", "application/epub+zip");
        res.setHeader("Content-Disposition", `attachment; filename="${slug}.epub"`);
        res.send(buf);
        return;
      }

      addFlash(res, "error", `Unsupported export format: ${fmt}`);
      res.redirect(`/articles/${article.id}`);
    }),
  );

  app.get("/sources", (req, res) => {
    const sources = listSources(db);
    res.render("source_list", {
      pageTitle: "Sources · KindleFeed",
      sources,
    });
  });

  app.post("/sources", (req, res) => {
    const url = String(req.body.url ?? "").trim();
    if (!isValidHttpUrl(url)) {
      addFlash(res, "error", "Please enter a valid http(s) URL.");
      res.redirect("/sources");
      return;
    }

    const rawType = String(req.body.source_type ?? "auto") as SourceType;
    const sourceType: SourceType = rawType in SOURCE_TYPE_LABELS ? rawType : "auto";

    const { source, created } = upsertSource(db, {
      name: String(req.body.name ?? ""),
      url,
      source_type: sourceType,
      css_selector: String(req.body.css_selector ?? ""),
      link_pattern: String(req.body.link_pattern ?? ""),
      max_articles: Number(req.body.max_articles ?? 10) || 10,
      is_active: req.body.is_active === "on" || req.body.is_active === "1" || req.body.is_active === "true",
    });

    addFlash(res, "success", `${created ? "Added" : "Updated"} source: ${source.name || source.url}`);
    res.redirect("/sources");
  });

  app.post(
    "/sources/sync-import",
    asyncRoute(async (_req, res) => {
      const { created, updated } = await importSourcesFromJson(db, sourcesFile);
      addFlash(res, "success", `Synced sources.json: ${created} added, ${updated} updated.`);
      res.redirect("/sources");
    }),
  );

  app.post(
    "/sources/sync-export",
    asyncRoute(async (_req, res) => {
      const savedPath = await exportSourcesToJson(db, sourcesFile);
      addFlash(res, "success", `Saved current sources to ${path.basename(savedPath)}.`);
      res.redirect("/sources");
    }),
  );

  app.get("/sources/:id/edit", (req, res) => {
    const source = getSourceById(db, Number(req.params.id));
    if (!source) {
      res.status(404).send("Source not found");
      return;
    }
    res.render("source_edit", {
      pageTitle: `Edit ${source.name || source.url} · KindleFeed`,
      source,
    });
  });

  app.post("/sources/:id/edit", (req, res) => {
    const id = Number(req.params.id);
    const url = String(req.body.url ?? "").trim();
    if (!isValidHttpUrl(url)) {
      addFlash(res, "error", "Please enter a valid http(s) URL.");
      res.redirect(`/sources/${id}/edit`);
      return;
    }
    const rawType = String(req.body.source_type ?? "auto") as SourceType;
    const sourceType: SourceType = rawType in SOURCE_TYPE_LABELS ? rawType : "auto";

    const updated = updateSourceById(db, id, {
      name: String(req.body.name ?? ""),
      url,
      source_type: sourceType,
      css_selector: String(req.body.css_selector ?? ""),
      link_pattern: String(req.body.link_pattern ?? ""),
      max_articles: Number(req.body.max_articles ?? 10) || 10,
      is_active: req.body.is_active === "on" || req.body.is_active === "1" || req.body.is_active === "true",
    });

    if (!updated) {
      res.status(404).send("Source not found");
      return;
    }
    addFlash(res, "success", `Updated source: ${updated.name || updated.url}`);
    res.redirect("/sources");
  });

  app.post(
    "/sources/:id/scrape",
    asyncRoute(async (req, res) => {
      const source = getSourceById(db, Number(req.params.id));
      if (!source) {
        res.status(404).send("Source not found");
        return;
      }
      const force = req.body.force === "1";
      const report = await scrapeSource(db, source, force, fetcher);
      const msg = `${report.sourceName}: discovered ${report.discovered}, ${report.created} new, ${report.updated} updated, ${report.skipped} skipped.`;
      if (report.errors.length > 0) {
        addFlash(res, "warning", `${msg} (${report.errors.length} error(s))`);
      } else {
        addFlash(res, "success", msg);
      }
      res.redirect("/sources");
    }),
  );

  app.post("/sources/:id/toggle", (req, res) => {
    const id = Number(req.params.id);
    if (!toggleSourceActive(db, id)) {
      res.status(404).send("Source not found");
      return;
    }
    res.redirect("/sources");
  });

  app.post("/sources/:id/delete", (req, res) => {
    const source = getSourceById(db, Number(req.params.id));
    if (source) {
      deleteSource(db, source.id);
      addFlash(res, "info", `Removed source: ${source.name || source.url}`);
    }
    res.redirect("/sources");
  });

  return app;
}
