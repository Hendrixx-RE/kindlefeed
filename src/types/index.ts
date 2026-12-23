export type SourceType = "auto" | "rss" | "blog_index" | "single_page";

export interface SourceRecord {
  id: number;
  name: string;
  url: string;
  source_type: SourceType;
  css_selector: string;
  link_pattern: string;
  max_articles: number;
  is_active: boolean;
  last_scraped_at: string | null;
  last_error: string;
  created_at: string;
  article_count?: number;
}

export interface SourceInput {
  name?: string;
  url: string;
  source_type?: SourceType;
  css_selector?: string;
  link_pattern?: string;
  max_articles?: number;
  is_active?: boolean;
}

export interface ArticleRecord {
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
  is_read: boolean;
  is_starred: boolean;
  scraped_at: string;
  created_at: string;
}

export interface DiscoveredItem {
  url: string;
  title: string;
  summary: string;
  author: string;
  published_at: string | null;
  fallback_html: string;
}

export interface ExtractedArticle {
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
}

export interface ScrapeReport {
  sourceName: string;
  discovered: number;
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
}

export interface FlashMessage {
  type: "success" | "warning" | "error" | "info";
  text: string;
}
