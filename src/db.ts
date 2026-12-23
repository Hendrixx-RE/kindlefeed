import path from "node:path";
import Database from "better-sqlite3";
import type {
  ArticleRecord,
  ExtractedArticle,
  SourceInput,
  SourceRecord,
  SourceType,
} from "./types/index.js";

export type AppDatabase = Database.Database;

const DEFAULT_DB_PATH = path.resolve(process.cwd(), "kindlefeed.db");

export function openDatabase(dbPath: string = DEFAULT_DB_PATH): AppDatabase {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  initSchema(db);
  return db;
}

export function initSchema(db: AppDatabase): void {
  db.exec(`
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
  `);
}

interface RawSourceRow {
  id: number;
  name: string;
  url: string;
  source_type: SourceType;
  css_selector: string;
  link_pattern: string;
  max_articles: number;
  is_active: number;
  last_scraped_at: string | null;
  last_error: string;
  created_at: string;
  article_count?: number;
}

interface RawArticleRow {
  id: number;
  source_id: number | null;
  url: string;
  title: string;
  author: string;
  site_name: string;
  published_at: string | null;
  lead_image: string;
  excerpt: string;
  content_html: string;
  content_markdown: string;
  content_text: string;
  word_count: number;
  reading_time_minutes: number;
  is_read: number;
  is_starred: number;
  scraped_at: string;
  created_at: string;
}

function mapSource(row: RawSourceRow): SourceRecord {
  return {
    ...row,
    is_active: Boolean(row.is_active),
  };
}

function mapArticle(row: RawArticleRow): ArticleRecord {
  return {
    ...row,
    is_read: Boolean(row.is_read),
    is_starred: Boolean(row.is_starred),
  };
}

export function listSources(db: AppDatabase, activeOnly = false): SourceRecord[] {
  const where = activeOnly ? "WHERE s.is_active = 1" : "";
  const rows = db
    .prepare(
      `SELECT s.*, COUNT(a.id) AS article_count
       FROM sources s
       LEFT JOIN articles a ON a.source_id = s.id
       ${where}
       GROUP BY s.id
       ORDER BY s.is_active DESC, s.name ASC, s.url ASC`,
    )
    .all() as RawSourceRow[];
  return rows.map(mapSource);
}

export function getSourceById(db: AppDatabase, id: number): SourceRecord | null {
  const row = db
    .prepare("SELECT * FROM sources WHERE id = ?")
    .get(id) as RawSourceRow | undefined;
  return row ? mapSource(row) : null;
}

export function findSourcesByQuery(db: AppDatabase, query: string): SourceRecord[] {
  if (/^\d+$/.test(query.trim())) {
    const src = getSourceById(db, Number(query.trim()));
    return src ? [src] : [];
  }
  const rows = db
    .prepare("SELECT * FROM sources WHERE name LIKE ? OR url LIKE ?")
    .all(`%${query}%`, `%${query}%`) as RawSourceRow[];
  return rows.map(mapSource);
}

export function upsertSource(
  db: AppDatabase,
  input: SourceInput,
): { source: SourceRecord; created: boolean } {
  const existing = db
    .prepare("SELECT id FROM sources WHERE url = ?")
    .get(input.url.trim()) as { id: number } | undefined;

  const name = (input.name ?? "").trim().slice(0, 200);
  const url = input.url.trim();
  const sourceType = input.source_type ?? "auto";
  const cssSelector = (input.css_selector ?? "").trim();
  const linkPattern = (input.link_pattern ?? "").trim();
  const maxArticles = Math.max(1, Number(input.max_articles ?? 10));
  const isActive = input.is_active === false ? 0 : 1;

  if (existing) {
    db.prepare(
      `UPDATE sources
       SET name = ?, source_type = ?, css_selector = ?, link_pattern = ?, max_articles = ?, is_active = ?
       WHERE id = ?`,
    ).run(name, sourceType, cssSelector, linkPattern, maxArticles, isActive, existing.id);
    return { source: getSourceById(db, existing.id)!, created: false };
  }

  const info = db
    .prepare(
      `INSERT INTO sources (name, url, source_type, css_selector, link_pattern, max_articles, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(name, url, sourceType, cssSelector, linkPattern, maxArticles, isActive);

  return { source: getSourceById(db, Number(info.lastInsertRowid))!, created: true };
}

export function updateSourceById(
  db: AppDatabase,
  id: number,
  input: SourceInput,
): SourceRecord | null {
  const existing = getSourceById(db, id);
  if (!existing) return null;

  db.prepare(
    `UPDATE sources
     SET name = ?, url = ?, source_type = ?, css_selector = ?, link_pattern = ?, max_articles = ?, is_active = ?
     WHERE id = ?`,
  ).run(
    (input.name ?? "").trim().slice(0, 200),
    input.url.trim(),
    input.source_type ?? "auto",
    (input.css_selector ?? "").trim(),
    (input.link_pattern ?? "").trim(),
    Math.max(1, Number(input.max_articles ?? 10)),
    input.is_active === false ? 0 : 1,
    id,
  );
  return getSourceById(db, id);
}

export function updateSourceScrapeStatus(
  db: AppDatabase,
  id: number,
  name: string,
  lastError: string,
): void {
  db.prepare(
    `UPDATE sources
     SET name = ?, last_scraped_at = ?, last_error = ?
     WHERE id = ?`,
  ).run(name.slice(0, 200), new Date().toISOString(), lastError, id);
}

export function toggleSourceActive(db: AppDatabase, id: number): SourceRecord | null {
  db.prepare("UPDATE sources SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END WHERE id = ?").run(id);
  return getSourceById(db, id);
}

export function deleteSource(db: AppDatabase, id: number): void {
  db.prepare("DELETE FROM sources WHERE id = ?").run(id);
}

export interface ArticleFilterOptions {
  q?: string;
  filter?: "all" | "unread" | "starred";
  sourceId?: number | null;
  limit?: number;
}

export function listArticles(
  db: AppDatabase,
  options: ArticleFilterOptions = {},
): ArticleRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (options.q?.trim()) {
    const like = `%${options.q.trim()}%`;
    clauses.push("(title LIKE ? OR site_name LIKE ? OR author LIKE ? OR content_text LIKE ?)");
    params.push(like, like, like, like);
  }
  if (options.filter === "unread") {
    clauses.push("is_read = 0");
  } else if (options.filter === "starred") {
    clauses.push("is_starred = 1");
  }
  if (options.sourceId) {
    clauses.push("source_id = ?");
    params.push(options.sourceId);
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = options.limit ?? 100;
  params.push(limit);

  const rows = db
    .prepare(
      `SELECT * FROM articles
       ${where}
       ORDER BY COALESCE(published_at, created_at) DESC, created_at DESC
       LIMIT ?`,
    )
    .all(...params) as RawArticleRow[];
  return rows.map(mapArticle);
}

export function getArticleCounts(db: AppDatabase): {
  total: number;
  unread: number;
  starred: number;
} {
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
         SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred
       FROM articles`,
    )
    .get() as { total: number; unread: number | null; starred: number | null };

  return {
    total: row.total ?? 0,
    unread: row.unread ?? 0,
    starred: row.starred ?? 0,
  };
}

export function getArticleById(db: AppDatabase, id: number): ArticleRecord | null {
  const row = db
    .prepare("SELECT * FROM articles WHERE id = ?")
    .get(id) as RawArticleRow | undefined;
  return row ? mapArticle(row) : null;
}

export function getExistingArticleUrls(db: AppDatabase, urls: string[]): Set<string> {
  if (!urls.length) return new Set();
  const placeholders = urls.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT url FROM articles WHERE url IN (${placeholders})`)
    .all(...urls) as Array<{ url: string }>;
  return new Set(rows.map((r) => r.url));
}

export function upsertArticle(
  db: AppDatabase,
  extracted: ExtractedArticle,
  sourceId: number | null = null,
): { article: ArticleRecord; created: boolean } {
  const existing = db
    .prepare("SELECT id FROM articles WHERE url = ?")
    .get(extracted.url) as { id: number } | undefined;

  const now = new Date().toISOString();
  if (existing) {
    db.prepare(
      `UPDATE articles
       SET source_id = COALESCE(?, source_id),
           title = ?, author = ?, site_name = ?, published_at = ?,
           lead_image = ?, excerpt = ?, content_html = ?, content_markdown = ?,
           content_text = ?, word_count = ?, reading_time_minutes = ?, scraped_at = ?
       WHERE id = ?`,
    ).run(
      sourceId,
      extracted.title.slice(0, 500),
      extracted.author.slice(0, 255),
      extracted.site_name.slice(0, 255),
      extracted.published_at,
      extracted.lead_image.slice(0, 700),
      extracted.excerpt,
      extracted.content_html,
      extracted.content_markdown,
      extracted.content_text,
      extracted.word_count,
      extracted.reading_time_minutes,
      now,
      existing.id,
    );
    return { article: getArticleById(db, existing.id)!, created: false };
  }

  const info = db
    .prepare(
      `INSERT INTO articles (
         source_id, url, title, author, site_name, published_at,
         lead_image, excerpt, content_html, content_markdown,
         content_text, word_count, reading_time_minutes, scraped_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sourceId,
      extracted.url.slice(0, 700),
      extracted.title.slice(0, 500),
      extracted.author.slice(0, 255),
      extracted.site_name.slice(0, 255),
      extracted.published_at,
      extracted.lead_image.slice(0, 700),
      extracted.excerpt,
      extracted.content_html,
      extracted.content_markdown,
      extracted.content_text,
      extracted.word_count,
      extracted.reading_time_minutes,
      now,
    );

  return { article: getArticleById(db, Number(info.lastInsertRowid))!, created: true };
}

export function toggleArticleRead(db: AppDatabase, id: number): ArticleRecord | null {
  db.prepare("UPDATE articles SET is_read = CASE WHEN is_read = 1 THEN 0 ELSE 1 END WHERE id = ?").run(id);
  return getArticleById(db, id);
}

export function toggleArticleStarred(db: AppDatabase, id: number): ArticleRecord | null {
  db.prepare("UPDATE articles SET is_starred = CASE WHEN is_starred = 1 THEN 0 ELSE 1 END WHERE id = ?").run(id);
  return getArticleById(db, id);
}

export function deleteArticle(db: AppDatabase, id: number): string | null {
  const article = getArticleById(db, id);
  if (!article) return null;
  db.prepare("DELETE FROM articles WHERE id = ?").run(id);
  return article.title;
}
