import { parseArgs } from "node:util";
import { findSourcesByQuery, listArticles, openDatabase } from "./db.js";
import {
  exportArticlesToDisk,
  importSourcesFromJson,
  scrapeAllActiveSources,
  scrapeSingleUrl,
  scrapeSource,
} from "./services.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      "css-selector": { type: "string", default: "" },
      source: { type: "string" },
      "sync-sources": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      export: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    console.log(`Usage: npm run scrape -- [options]

Options:
  --url <url>             Scrape a single article URL directly
  --css-selector <sel>    Optional CSS selector when using --url
  --source <id|name>      Scrape a specific configured source
  --sync-sources          Import/update sources from sources.json first
  --force                 Re-scrape articles that already exist
  --export <md|html|epub> Export scraped articles to exports/
`);
    return;
  }

  const db = openDatabase();

  try {
    if (values["sync-sources"]) {
      const { created, updated } = await importSourcesFromJson(db);
      console.log(`Synced sources.json: ${created} created, ${updated} updated.`);
    }

    let exportedArticles = [];

    if (values.url) {
      const { article, created } = await scrapeSingleUrl(
        db,
        values.url,
        values["css-selector"] ?? "",
      );
      console.log(
        `${created ? "Created" : "Updated"} [${article.id}] ${article.title} (${article.word_count} words, ${article.reading_time_minutes} min)`,
      );
      exportedArticles = [article];
    } else {
      const reports = values.source
        ? await (async () => {
            const matched = findSourcesByQuery(db, values.source!);
            if (matched.length === 0) {
              throw new Error(`No source matched: ${values.source}`);
            }
            const out = [];
            for (const src of matched) {
              out.push(await scrapeSource(db, src, values.force));
            }
            return out;
          })()
        : await scrapeAllActiveSources(db, values.force);

      if (reports.length === 0) {
        console.log(
          "No active sources to scrape. Add sources in the web UI or pass --sync-sources / --url.",
        );
      }
      for (const report of reports) {
        console.log(
          `- ${report.sourceName}: discovered=${report.discovered}, created=${report.created}, updated=${report.updated}, skipped=${report.skipped}`,
        );
        for (const err of report.errors) {
          console.warn(`  ! ${err}`);
        }
      }
      exportedArticles = listArticles(db, { limit: 30 });
    }

    if (values.export) {
      const fmt = values.export;
      if (fmt !== "md" && fmt !== "html" && fmt !== "epub") {
        throw new Error(`Unsupported export format: ${fmt} (expected md, html, or epub)`);
      }
      if (exportedArticles.length > 0) {
        const paths = await exportArticlesToDisk(exportedArticles, fmt);
        for (const p of paths) {
          console.log(`Exported: ${p}`);
        }
      }
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
