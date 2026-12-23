import fs from "node:fs/promises";
import path from "node:path";
import {
  type AppDatabase,
  getExistingArticleUrls,
  listSources,
  updateSourceScrapeStatus,
  upsertArticle,
  upsertSource,
} from "./db.js";
import {
  articleToMarkdownDocument,
  articleToStandaloneHtml,
  articlesToEpub,
  slugifyFilename,
} from "./exporters.js";
import {
  type FetchFn,
  defaultFetchUrl,
  discoverSourceUrls,
  extractArticle,
} from "./extractor.js";
import type {
  ArticleRecord,
  ScrapeReport,
  SourceInput,
  SourceRecord,
} from "./types/index.js";

export const DEFAULT_SOURCES_FILE = path.resolve(process.cwd(), "sources.json");
export const DEFAULT_EXPORTS_DIR = path.resolve(process.cwd(), "exports");

export async function scrapeSingleUrl(
  db: AppDatabase,
  url: string,
  cssSelector = "",
  sourceId: number | null = null,
  fetcher: FetchFn = defaultFetchUrl,
): Promise<{ article: ArticleRecord; created: boolean }> {
  const extracted = await extractArticle({ url, cssSelector, fetcher });
  return upsertArticle(db, extracted, sourceId);
}

export async function scrapeSource(
  db: AppDatabase,
  source: SourceRecord,
  forceRefresh = false,
  fetcher: FetchFn = defaultFetchUrl,
): Promise<ScrapeReport> {
  const report: ScrapeReport = {
    sourceName: source.name || source.url,
    discovered: 0,
    created: 0,
    updated: 0,
    skipped: 0,
    errors: [],
  };

  let resolvedName = source.name;

  try {
    const { feedTitle, items } = await discoverSourceUrls(
      source.url,
      source.source_type,
      source.link_pattern,
      source.max_articles,
      fetcher,
    );

    if (!resolvedName && feedTitle) {
      resolvedName = feedTitle.slice(0, 200);
    } else if (!resolvedName) {
      resolvedName = new URL(source.url).hostname.replace(/^www\./, "").slice(0, 200);
    }
    report.sourceName = resolvedName || source.url;
    report.discovered = items.length;

    const existingUrls = getExistingArticleUrls(
      db,
      items.map((item) => item.url),
    );

    for (const item of items) {
      if (!forceRefresh && existingUrls.has(item.url)) {
        report.skipped += 1;
        continue;
      }

      try {
        const extracted = await extractArticle({
          url: item.url,
          cssSelector: source.css_selector,
          fallbackTitle: item.title,
          fallbackAuthor: item.author,
          fallbackPublished: item.published_at,
          fallbackHtml: item.fallback_html,
          fetcher,
        });
        if (!extracted.content_text.trim()) {
          report.errors.push(`${item.url}: extracted empty content`);
          continue;
        }
        const { created } = upsertArticle(db, extracted, source.id);
        if (created) report.created += 1;
        else report.updated += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        report.errors.push(`${item.url}: ${msg}`);
      }
    }

    updateSourceScrapeStatus(db, source.id, resolvedName, report.errors.slice(0, 5).join("\n"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report.errors.push(msg);
    updateSourceScrapeStatus(db, source.id, resolvedName, msg);
  }

  return report;
}

export async function scrapeAllActiveSources(
  db: AppDatabase,
  forceRefresh = false,
  fetcher: FetchFn = defaultFetchUrl,
): Promise<ScrapeReport[]> {
  const active = listSources(db, true);
  const reports: ScrapeReport[] = [];
  for (const source of active) {
    reports.push(await scrapeSource(db, source, forceRefresh, fetcher));
  }
  return reports;
}

export async function importSourcesFromJson(
  db: AppDatabase,
  filePath: string = DEFAULT_SOURCES_FILE,
): Promise<{ created: number; updated: number }> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch {
    return { created: 0, updated: 0 };
  }

  const parsed = JSON.parse(raw) as { sources?: SourceInput[] } | SourceInput[];
  const entries = Array.isArray(parsed) ? parsed : (parsed.sources ?? []);

  let created = 0;
  let updated = 0;

  for (const entry of entries) {
    const url = (entry.url ?? "").trim();
    if (!url) continue;
    const result = upsertSource(db, {
      name: entry.name ?? "",
      url,
      source_type: entry.source_type ?? "auto",
      css_selector: entry.css_selector ?? "",
      link_pattern: entry.link_pattern ?? "",
      max_articles: entry.max_articles ?? 10,
      is_active: entry.is_active ?? true,
    });
    if (result.created) created += 1;
    else updated += 1;
  }

  return { created, updated };
}

export async function exportSourcesToJson(
  db: AppDatabase,
  filePath: string = DEFAULT_SOURCES_FILE,
): Promise<string> {
  const sources = listSources(db).map((src) => ({
    name: src.name,
    url: src.url,
    source_type: src.source_type,
    css_selector: src.css_selector,
    link_pattern: src.link_pattern,
    max_articles: src.max_articles,
    is_active: src.is_active,
  }));
  await fs.writeFile(filePath, `${JSON.stringify({ sources }, null, 2)}\n`, "utf-8");
  return filePath;
}

export async function exportArticlesToDisk(
  articles: ArticleRecord[],
  format: "md" | "html" | "epub" = "md",
  outputDir: string = DEFAULT_EXPORTS_DIR,
): Promise<string[]> {
  await fs.mkdir(outputDir, { recursive: true });
  const written: string[] = [];

  if (format === "epub") {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const outPath = path.join(outputDir, `kindlefeed-digest-${stamp}.epub`);
    const epubBuf = await articlesToEpub(articles);
    await fs.writeFile(outPath, epubBuf);
    written.push(outPath);
    return written;
  }

  for (const article of articles) {
    const slug = slugifyFilename(article.title, `article-${article.id}`);
    if (format === "md") {
      const outPath = path.join(outputDir, `${article.id}-${slug}.md`);
      await fs.writeFile(outPath, articleToMarkdownDocument(article), "utf-8");
      written.push(outPath);
    } else if (format === "html") {
      const outPath = path.join(outputDir, `${article.id}-${slug}.html`);
      await fs.writeFile(outPath, articleToStandaloneHtml(article), "utf-8");
      written.push(outPath);
    }
  }

  return written;
}
