from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

SourceType = Literal["auto", "rss", "blog_index", "single_page"]
ArticleFilterMode = Literal["all", "unread", "starred"]
ArticleSortMode = Literal["newest", "oldest", "shortest", "longest"]
FlashType = Literal["success", "warning", "error", "info"]

SOURCE_TYPE_LABELS: dict[SourceType, str] = {
    "auto": "Auto-detect (Feed or Blog Index)",
    "rss": "RSS / Atom Feed",
    "blog_index": "Blog Index Page",
    "single_page": "Single Article Page",
}


@dataclass(slots=True)
class SourceRecord:
    id: int
    name: str
    url: str
    source_type: SourceType
    css_selector: str
    link_pattern: str
    max_articles: int
    is_active: bool
    last_scraped_at: str | None
    last_error: str
    created_at: str
    article_count: int = 0


@dataclass(slots=True)
class SourceInput:
    url: str
    name: str = ""
    source_type: SourceType = "auto"
    css_selector: str = ""
    link_pattern: str = ""
    max_articles: int = 10
    is_active: bool = True


@dataclass(slots=True)
class ArticleRecord:
    id: int
    source_id: int | None
    url: str
    title: str
    author: str
    site_name: str
    published_at: str | None
    lead_image: str
    excerpt: str
    content_html: str
    content_markdown: str
    content_text: str
    word_count: int
    reading_time_minutes: int
    is_read: bool
    is_starred: bool
    scraped_at: str
    created_at: str


@dataclass(slots=True)
class DiscoveredItem:
    url: str
    title: str = ""
    summary: str = ""
    author: str = ""
    published_at: str | None = None
    fallback_html: str = ""


@dataclass(slots=True)
class ExtractedArticle:
    url: str
    title: str
    author: str
    site_name: str
    published_at: str | None
    lead_image: str
    excerpt: str
    content_html: str
    content_markdown: str
    content_text: str
    word_count: int
    reading_time_minutes: int


@dataclass(slots=True)
class ScrapeReport:
    source_name: str
    discovered: int = 0
    created: int = 0
    updated: int = 0
    skipped: int = 0
    errors: list[str] = field(default_factory=list)


@dataclass(slots=True)
class FlashMessage:
    type: FlashType
    text: str
