from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import math
import re
from typing import Awaitable, Callable
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup, Tag
import feedparser
import httpx
from markdownify import MarkdownConverter
from readability import Document

from .models import DiscoveredItem, ExtractedArticle, SourceType


@dataclass(slots=True)
class FetchedPage:
    text: str
    final_url: str
    content_type: str


FetchFn = Callable[[str, float], Awaitable[FetchedPage]]

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": (
        "text/html,application/xhtml+xml,application/xml;q=0.9,"
        "application/atom+xml,application/rss+xml,*/*;q=0.8"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}

STRIP_TAGS = [
    "script",
    "style",
    "noscript",
    "iframe",
    "form",
    "button",
    "input",
    "select",
    "textarea",
    "aside",
    "nav",
    "footer",
    "svg",
]

NOISE_CLASS_RE = re.compile(
    r"(share|social|newsletter|subscribe|promo|advert|ad-slot|cookie|banner|"
    r"sidebar|related-posts|comments?|author-bio-card|popup|modal)",
    re.IGNORECASE,
)

SKIP_LINK_RE = re.compile(
    r"(login|signup|sign-up|register|privacy|terms|cookie|contact|about|"
    r"subscribe|mailto:|javascript:|#|^/tag/|^/category/|^/author/)",
    re.IGNORECASE,
)

KEEP_ATTRS: dict[str, set[str]] = {
    "a": {"href", "title"},
    "img": {"src", "alt", "title"},
    "code": {"class"},
    "pre": {"class"},
    "th": {"colspan", "rowspan"},
    "td": {"colspan", "rowspan"},
}


async def default_fetch_url(url: str, timeout_s: float = 20.0) -> FetchedPage:
    async with httpx.AsyncClient(
        headers=DEFAULT_HEADERS,
        follow_redirects=True,
        timeout=timeout_s,
    ) as client:
        resp = await client.get(url)
        resp.raise_for_status()
        return FetchedPage(
            text=resp.text,
            final_url=str(resp.url) or url,
            content_type=resp.headers.get("content-type", "").lower(),
        )


def _resolve_url(base_url: str, maybe_relative: str) -> str:
    try:
        return urljoin(base_url, maybe_relative)
    except Exception:
        return maybe_relative


def _parse_iso_date(value: str | None) -> str | None:
    if not value or not value.strip():
        return None
    raw = value.strip()
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except Exception:
        return None


def _is_feed_content(body: str, content_type: str) -> bool:
    if any(tok in content_type for tok in ("rss", "atom", "xml")):
        return True
    head = body.lstrip()[:500].lower()
    return head.startswith("<?xml") or "<rss" in head or "<feed" in head


def discover_feed_url(html: str, base_url: str) -> str | None:
    soup = BeautifulSoup(html, "lxml")
    for link in soup.find_all("link", rel=True):
        rels = [r.lower() for r in link.get("rel", [])]
        if "alternate" not in rels:
            continue
        ltype = str(link.get("type", "")).lower()
        if any(tok in ltype for tok in ("rss", "atom", "xml")):
            href = str(link.get("href", "")).strip()
            if href:
                return _resolve_url(base_url, href)
    return None


def _parse_feed_items(
    feed_text: str, base_url: str, max_articles: int
) -> tuple[str, list[DiscoveredItem]]:
    parsed = feedparser.parse(feed_text)
    feed_title = str(parsed.feed.get("title", "")).strip()
    items: list[DiscoveredItem] = []
    seen: set[str] = set()

    for entry in parsed.entries:
        link = str(entry.get("link", "")).strip()
        if not link:
            continue
        abs_url = _resolve_url(base_url, link)
        if abs_url in seen:
            continue
        seen.add(abs_url)

        content_list = entry.get("content") or []
        fallback_html = ""
        if content_list and isinstance(content_list, list):
            fallback_html = str(content_list[0].get("value", ""))
        if not fallback_html:
            fallback_html = str(entry.get("summary", "") or entry.get("description", ""))

        summary_raw = str(entry.get("summary", "") or entry.get("description", ""))
        summary_text = BeautifulSoup(summary_raw, "lxml").get_text(" ", strip=True)[:320]

        pub_raw = entry.get("published") or entry.get("updated") or None
        items.append(
            DiscoveredItem(
                url=abs_url,
                title=str(entry.get("title", "")).strip(),
                summary=summary_text,
                author=str(entry.get("author", "")).strip(),
                published_at=_parse_iso_date(str(pub_raw) if pub_raw else None),
                fallback_html=fallback_html,
            )
        )
        if len(items) >= max_articles:
            break

    return feed_title, items


def discover_blog_links(
    html: str,
    base_url: str,
    link_pattern: str = "",
    max_articles: int = 10,
) -> tuple[str, list[DiscoveredItem]]:
    soup = BeautifulSoup(html, "lxml")
    title_tag = soup.find("title")
    page_title = title_tag.get_text(strip=True) if title_tag else ""

    base_parsed = urlparse(base_url)
    base_host = (base_parsed.hostname or "").lower()
    base_path = base_parsed.path.rstrip("/")
    pattern = re.compile(link_pattern, re.IGNORECASE) if link_pattern else None

    containers = soup.select("main, article, [role='main'], .posts, .post-list, .articles")
    roots: list[Tag] = containers if containers else ([soup.body] if soup.body else [soup])

    candidates: list[tuple[int, str, str]] = []
    seen_urls: set[str] = set()

    for root in roots:
        for anchor in root.find_all("a", href=True):
            href = str(anchor.get("href", "")).strip()
            if not href or href.startswith("#") or SKIP_LINK_RE.search(href):
                continue

            abs_url = _resolve_url(base_url, href).split("#")[0]
            try:
                parsed = urlparse(abs_url)
            except Exception:
                continue

            if parsed.scheme not in ("http", "https"):
                continue
            if (parsed.hostname or "").lower() != base_host:
                continue
            if abs_url.rstrip("/") == base_url.rstrip("/"):
                continue
            if parsed.path.rstrip("/") == base_path and not parsed.query:
                continue
            if abs_url in seen_urls:
                continue
            if pattern and not pattern.search(abs_url):
                continue

            text = re.sub(r"\s+", " ", anchor.get_text(" ", strip=True)).strip()
            if not text or len(text) < 4:
                continue

            score = 0
            if anchor.find_parent(["h1", "h2", "h3", "h4"]):
                score += 5
            if anchor.find_parent("article"):
                score += 3
            if len(text.split()) >= 3:
                score += 2
            if not pattern and parsed.path.strip("/"):
                score += 1
            if anchor.find_parent(["nav", "footer", "header"]):
                score -= 6

            if score <= 0 and not pattern:
                continue

            seen_urls.add(abs_url)
            candidates.append((score, abs_url, text))

    candidates.sort(key=lambda item: item[0], reverse=True)
    items = [
        DiscoveredItem(url=url, title=title)
        for _, url, title in candidates[:max_articles]
    ]
    return page_title, items


async def discover_source_urls(
    source_url: str,
    source_type: SourceType = "auto",
    link_pattern: str = "",
    max_articles: int = 10,
    fetcher: FetchFn = default_fetch_url,
) -> tuple[str, list[DiscoveredItem]]:
    if source_type == "single_page":
        return "", [DiscoveredItem(url=source_url)]

    fetched = await fetcher(source_url, 20.0)

    if source_type == "rss" or _is_feed_content(fetched.text, fetched.content_type):
        return _parse_feed_items(fetched.text, fetched.final_url, max_articles)

    if source_type == "auto":
        feed_url = discover_feed_url(fetched.text, fetched.final_url)
        if feed_url:
            try:
                feed_fetched = await fetcher(feed_url, 20.0)
                feed_title, items = _parse_feed_items(
                    feed_fetched.text, feed_fetched.final_url, max_articles
                )
                if items:
                    return feed_title, items
            except Exception:
                pass

    return discover_blog_links(fetched.text, fetched.final_url, link_pattern, max_articles)


def _extract_language_from_classes(classes: list[str] | str | None) -> str:
    if not classes:
        return ""
    cls_list = classes.split() if isinstance(classes, str) else list(classes)
    for cls in cls_list:
        for prefix in ("language-", "lang-", "highlight-source-", "highlight-"):
            if cls.startswith(prefix) and len(cls) > len(prefix):
                candidate = cls[len(prefix) :]
                if candidate not in ("none", "plaintext", "default"):
                    return candidate
    return ""


def _build_code_language_map(raw_page_html: str) -> dict[str, str]:
    soup = BeautifulSoup(raw_page_html, "lxml")
    lang_map: dict[str, str] = {}
    for pre in soup.find_all("pre"):
        code = pre.find("code")
        lang = _extract_language_from_classes(code.get("class") if code else None)
        if not lang:
            lang = _extract_language_from_classes(pre.get("class"))
        if not lang and isinstance(pre.parent, Tag):
            lang = _extract_language_from_classes(pre.parent.get("class"))
        if lang:
            raw_text = code.get_text() if code else pre.get_text()
            key = re.sub(r"\s+", " ", raw_text).strip()
            if key:
                lang_map[key] = lang
    return lang_map


def clean_and_format_html(
    raw_html: str,
    base_url: str,
    title: str = "",
    code_lang_map: dict[str, str] | None = None,
) -> str:
    if not raw_html.strip():
        return ""

    soup = BeautifulSoup(raw_html, "lxml")

    for tag_name in STRIP_TAGS:
        for el in soup.find_all(tag_name):
            el.decompose()

    for el in list(soup.find_all(True)):
        if not isinstance(el, Tag) or el.parent is None:
            continue
        tag_name = el.name.lower()
        cls_val = " ".join(el.get("class", [])) if isinstance(el.get("class"), list) else str(el.get("class", ""))
        id_val = str(el.get("id", ""))
        class_and_id = f"{cls_val} {id_val}".strip()

        if (
            class_and_id
            and NOISE_CLASS_RE.search(class_and_id)
            and tag_name not in ("article", "main", "body")
            and len(el.get_text(strip=True)) < 400
        ):
            el.decompose()
            continue

        if tag_name == "a":
            href = str(el.get("href", "")).strip()
            if href and not href.startswith(("#", "mailto:", "javascript:")):
                el["href"] = _resolve_url(base_url, href)
        elif tag_name == "img":
            src = (
                str(
                    el.get("src")
                    or el.get("data-src")
                    or el.get("data-original")
                    or el.get("data-lazy-src")
                    or ""
                ).strip()
            )
            if not src and el.get("srcset"):
                src = str(el.get("srcset")).split(",")[0].strip().split()[0]
            if not src or src.startswith("data:"):
                el.decompose()
                continue
            el["src"] = _resolve_url(base_url, src)

    # Normalize <pre><code> blocks and restore language classes
    for pre in soup.find_all("pre"):
        nested_pre = pre.find("pre")
        if nested_pre:
            nested_pre.unwrap()
        code = pre.find("code")
        if not code:
            raw_text = pre.get_text()
            cls = pre.get("class")
            pre.clear()
            new_code = soup.new_tag("code")
            new_code.string = raw_text
            if cls:
                new_code["class"] = cls
            pre.append(new_code)
            code = new_code
        if code_lang_map and not _extract_language_from_classes(code.get("class")):
            key = re.sub(r"\s+", " ", code.get_text()).strip()
            lang = code_lang_map.get(key)
            if lang:
                code["class"] = [f"language-{lang}"]

    # Remove duplicate top H1 matching title
    if title.strip():
        first_h1 = soup.find("h1")
        if first_h1:
            h1_text = re.sub(r"\s+", " ", first_h1.get_text()).strip().lower()
            title_norm = re.sub(r"\s+", " ", title).strip().lower()
            if h1_text == title_norm:
                first_h1.decompose()

    # Strip noisy attributes
    for el in soup.find_all(True):
        tag_name = el.name.lower()
        allowed = KEEP_ATTRS.get(tag_name, set())
        for attr in list(el.attrs.keys()):
            if attr not in allowed:
                del el.attrs[attr]

    # Drop empty wrappers
    for tag_name in ("p", "div", "span", "section"):
        for el in list(soup.find_all(tag_name)):
            if not el.get_text(strip=True) and not el.find(["img", "pre", "code", "table", "hr"]):
                el.decompose()

    container = soup.body if soup.body else soup
    return "".join(str(child) for child in container.contents).strip()


class _KindleMarkdownConverter(MarkdownConverter):
    def convert_pre(self, el: Tag, text: str, *args: object, **kwargs: object) -> str:
        code_el = el.find("code")
        lang = _extract_language_from_classes(code_el.get("class") if code_el else None)
        if not lang:
            lang = _extract_language_from_classes(el.get("class"))
        raw_code = code_el.get_text() if code_el else el.get_text()
        trimmed = raw_code.strip("\n")
        fence = "````" if "```" in trimmed else "```"
        return f"\n\n{fence}{lang}\n{trimmed}\n{fence}\n\n"


def html_to_clean_markdown(clean_html: str) -> str:
    if not clean_html.strip():
        return ""
    conv = _KindleMarkdownConverter(heading_style="ATX", bullets="-")
    md = conv.convert(clean_html)
    lines = [line.rstrip() for line in md.splitlines()]
    normalized = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", normalized).strip()


async def extract_article(
    *,
    url: str,
    html: str = "",
    css_selector: str = "",
    fallback_title: str = "",
    fallback_author: str = "",
    fallback_published: str | None = None,
    fallback_html: str = "",
    fetcher: FetchFn = default_fetch_url,
) -> ExtractedArticle:
    final_url = url
    raw_page_html = html

    if not raw_page_html:
        try:
            fetched = await fetcher(url, 20.0)
            raw_page_html = fetched.text
            final_url = fetched.final_url
        except Exception:
            if not fallback_html:
                raise
            raw_page_html = f"<html><body>{fallback_html}</body></html>"

    page_soup = BeautifulSoup(raw_page_html, "lxml")

    def _meta_content(attr_name: str, attr_val: str) -> str:
        tag = page_soup.find("meta", attrs={attr_name: attr_val})
        return str(tag.get("content", "")).strip() if isinstance(tag, Tag) else ""

    og_title = _meta_content("property", "og:title")
    page_title = page_soup.title.get_text(strip=True) if page_soup.title else ""
    meta_author = _meta_content("name", "author")
    meta_site = _meta_content("property", "og:site_name")
    meta_desc = _meta_content("property", "og:description") or _meta_content("name", "description")
    meta_image = _meta_content("property", "og:image")
    time_tag = page_soup.find("time", attrs={"datetime": True})
    meta_published = (
        _meta_content("property", "article:published_time")
        or _meta_content("name", "date")
        or (str(time_tag.get("datetime", "")).strip() if isinstance(time_tag, Tag) else "")
    )

    extracted_html = ""
    if css_selector.strip():
        selected = page_soup.select(css_selector.strip())
        if selected:
            extracted_html = "\n".join(str(el) for el in selected)

    doc = Document(raw_page_html, url=final_url)
    doc_title = (doc.short_title() or doc.title() or "").strip()
    if not extracted_html.strip():
        try:
            extracted_html = doc.summary(html_partial=True)
        except Exception:
            extracted_html = ""

    if not extracted_html.strip() and fallback_html:
        extracted_html = fallback_html

    title = (og_title or doc_title or fallback_title.strip() or page_title or final_url).strip()
    author = (meta_author or fallback_author.strip()).strip()
    parsed_host = (urlparse(final_url).hostname or "").removeprefix("www.")
    site_name = (meta_site or parsed_host).strip()

    published_at = _parse_iso_date(meta_published) or fallback_published
    lead_image = _resolve_url(final_url, meta_image) if meta_image else ""

    code_lang_map = _build_code_language_map(raw_page_html)
    content_html = clean_and_format_html(extracted_html, final_url, title, code_lang_map)
    content_markdown = html_to_clean_markdown(content_html)
    content_text = re.sub(
        r"\n{3,}",
        "\n\n",
        re.sub(r"[ \t]+", " ", BeautifulSoup(content_html, "lxml").get_text("\n")),
    ).strip()

    words = re.findall(r"\S+", content_text)
    word_count = len(words)
    reading_time_minutes = max(1, math.ceil(word_count / 220)) if word_count > 0 else 1

    flat_text = re.sub(r"\s+", " ", content_text).strip()
    excerpt = meta_desc or (f"{flat_text[:260]}..." if len(flat_text) > 260 else flat_text)

    return ExtractedArticle(
        url=final_url,
        title=title,
        author=author,
        site_name=site_name,
        published_at=published_at,
        lead_image=lead_image,
        excerpt=excerpt,
        content_html=content_html,
        content_markdown=content_markdown,
        content_text=content_text,
        word_count=word_count,
        reading_time_minutes=reading_time_minutes,
    )
