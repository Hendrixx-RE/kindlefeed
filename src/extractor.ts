import { Readability } from "@mozilla/readability";
import * as cheerio from "cheerio";
import { JSDOM } from "jsdom";
import Parser from "rss-parser";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type { DiscoveredItem, ExtractedArticle, SourceType } from "./types/index.js";

export type FetchFn = (
  url: string,
  timeoutMs?: number,
) => Promise<{ text: string; finalUrl: string; contentType: string }>;

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,application/atom+xml,application/rss+xml,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const STRIP_TAGS = [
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
];

const NOISE_CLASS_RE =
  /(share|social|newsletter|subscribe|promo|advert|ad-slot|cookie|banner|sidebar|related-posts|comments?|author-bio-card|popup|modal)/i;

const SKIP_LINK_RE =
  /(login|signup|sign-up|register|privacy|terms|cookie|contact|about|subscribe|mailto:|javascript:|#|^\/tag\/|^\/category\/|^\/author\/)/i;

const KEEP_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href", "title"]),
  img: new Set(["src", "alt", "title"]),
  code: new Set(["class"]),
  pre: new Set(["class"]),
  th: new Set(["colspan", "rowspan"]),
  td: new Set(["colspan", "rowspan"]),
};

const rssParser = new Parser({
  customFields: {
    item: [["content:encoded", "contentEncoded"]],
  },
});

export async function defaultFetchUrl(
  url: string,
  timeoutMs = 20_000,
): Promise<{ text: string; finalUrl: string; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: DEFAULT_HEADERS,
      redirect: "follow",
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    const text = await resp.text();
    const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
    return { text, finalUrl: resp.url || url, contentType };
  } finally {
    clearTimeout(timer);
  }
}

function resolveUrl(baseUrl: string, maybeRelative: string): string {
  try {
    return new URL(maybeRelative, baseUrl).toString();
  } catch {
    return maybeRelative;
  }
}

function parseIsoDate(value?: string | null): string | null {
  if (!value?.trim()) return null;
  const parsed = Date.parse(value.trim());
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

function isFeedContent(body: string, contentType: string): boolean {
  if (contentType.includes("rss") || contentType.includes("atom") || contentType.includes("xml")) {
    return true;
  }
  const head = body.trimStart().slice(0, 500).toLowerCase();
  return head.startsWith("<?xml") || head.includes("<rss") || head.includes("<feed");
}

export function discoverFeedUrl(html: string, baseUrl: string): string | null {
  const $ = cheerio.load(html);
  for (const el of $("link[rel]").toArray()) {
    const rel = ($(el).attr("rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("alternate")) continue;
    const type = ($(el).attr("type") ?? "").toLowerCase();
    if (type.includes("rss") || type.includes("atom") || type.includes("xml")) {
      const href = ($(el).attr("href") ?? "").trim();
      if (href) return resolveUrl(baseUrl, href);
    }
  }
  return null;
}

async function parseFeedItems(
  feedText: string,
  baseUrl: string,
  maxArticles: number,
): Promise<{ feedTitle: string; items: DiscoveredItem[] }> {
  const feed = await rssParser.parseString(feedText);
  const feedTitle = (feed.title ?? "").trim();
  const items: DiscoveredItem[] = [];
  const seen = new Set<string>();

  for (const entry of feed.items ?? []) {
    const link = (entry.link ?? "").trim();
    if (!link) continue;
    const absUrl = resolveUrl(baseUrl, link);
    if (seen.has(absUrl)) continue;
    seen.add(absUrl);

    const fallbackHtml =
      (typeof entry.contentEncoded === "string" && entry.contentEncoded) ||
      entry.content ||
      entry.summary ||
      "";

    const summaryText = cheerio.load(entry.contentSnippet ?? entry.summary ?? "").text().trim();

    items.push({
      url: absUrl,
      title: (entry.title ?? "").trim(),
      summary: summaryText.slice(0, 320),
      author: typeof entry.creator === "string" ? entry.creator.trim() : "",
      published_at: parseIsoDate(entry.isoDate ?? entry.pubDate),
      fallback_html: fallbackHtml,
    });

    if (items.length >= maxArticles) break;
  }

  return { feedTitle, items };
}

export function discoverBlogLinks(
  html: string,
  baseUrl: string,
  linkPattern = "",
  maxArticles = 10,
): { pageTitle: string; items: DiscoveredItem[] } {
  const $ = cheerio.load(html);
  const pageTitle = $("title").first().text().trim();
  const baseParsed = new URL(baseUrl);
  const baseHost = baseParsed.hostname.toLowerCase();
  const basePath = baseParsed.pathname.replace(/\/+$/, "");
  const pattern = linkPattern ? new RegExp(linkPattern, "i") : null;

  const containers = $("main, article, [role='main'], .posts, .post-list, .articles");
  const roots = containers.length ? containers.toArray() : [$("body").get(0) ?? $.root().get(0)!];

  const candidates: Array<{ score: number; url: string; title: string }> = [];
  const seenUrls = new Set<string>();

  for (const root of roots) {
    $(root)
      .find("a[href]")
      .each((_, anchor) => {
        const href = ($(anchor).attr("href") ?? "").trim();
        if (!href || href.startsWith("#") || SKIP_LINK_RE.test(href)) return;

        const absUrl = resolveUrl(baseUrl, href).split("#")[0];
        let parsed: URL;
        try {
          parsed = new URL(absUrl);
        } catch {
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
        if (parsed.hostname.toLowerCase() !== baseHost) return;
        if (absUrl.replace(/\/+$/, "") === baseUrl.replace(/\/+$/, "")) return;
        if (parsed.pathname.replace(/\/+$/, "") === basePath && !parsed.search) return;
        if (seenUrls.has(absUrl)) return;
        if (pattern && !pattern.test(absUrl)) return;

        const text = $(anchor).text().replace(/\s+/g, " ").trim();
        if (!text || text.length < 4) return;

        let score = 0;
        if ($(anchor).closest("h1, h2, h3, h4").length) score += 5;
        if ($(anchor).closest("article").length) score += 3;
        if (text.split(/\s+/).length >= 3) score += 2;
        if (!pattern && parsed.pathname.replace(/^\/+|\/+$/g, "").length > 0) score += 1;
        if ($(anchor).closest("nav, footer, header").length) score -= 6;

        if (score <= 0 && !pattern) return;

        seenUrls.add(absUrl);
        candidates.push({ score, url: absUrl, title: text });
      });
  }

  candidates.sort((a, b) => b.score - a.score);
  const items: DiscoveredItem[] = candidates.slice(0, maxArticles).map((c) => ({
    url: c.url,
    title: c.title,
    summary: "",
    author: "",
    published_at: null,
    fallback_html: "",
  }));

  return { pageTitle, items };
}

export async function discoverSourceUrls(
  sourceUrl: string,
  sourceType: SourceType = "auto",
  linkPattern = "",
  maxArticles = 10,
  fetcher: FetchFn = defaultFetchUrl,
): Promise<{ feedTitle: string; items: DiscoveredItem[] }> {
  if (sourceType === "single_page") {
    return {
      feedTitle: "",
      items: [
        {
          url: sourceUrl,
          title: "",
          summary: "",
          author: "",
          published_at: null,
          fallback_html: "",
        },
      ],
    };
  }

  const { text: body, finalUrl, contentType } = await fetcher(sourceUrl);

  if (sourceType === "rss" || isFeedContent(body, contentType)) {
    const parsed = await parseFeedItems(body, finalUrl, maxArticles);
    return { feedTitle: parsed.feedTitle, items: parsed.items };
  }

  if (sourceType === "auto") {
    const feedUrl = discoverFeedUrl(body, finalUrl);
    if (feedUrl) {
      try {
        const { text: feedBody, finalUrl: feedFinalUrl } = await fetcher(feedUrl);
        const parsed = await parseFeedItems(feedBody, feedFinalUrl, maxArticles);
        if (parsed.items.length > 0) {
          return { feedTitle: parsed.feedTitle, items: parsed.items };
        }
      } catch {
        // Fall back to blog index discovery
      }
    }
  }

  const { pageTitle, items } = discoverBlogLinks(body, finalUrl, linkPattern, maxArticles);
  return { feedTitle: pageTitle, items };
}

function extractLanguageFromClasses(classes?: string): string {
  if (!classes) return "";
  for (const cls of classes.split(/\s+/)) {
    for (const prefix of ["language-", "lang-", "highlight-source-", "highlight-"]) {
      if (cls.startsWith(prefix) && cls.length > prefix.length) {
        const candidate = cls.slice(prefix.length);
        if (!["none", "plaintext", "default"].includes(candidate)) {
          return candidate;
        }
      }
    }
  }
  return "";
}

function buildCodeLanguageMap(rawPageHtml: string): Map<string, string> {
  const $ = cheerio.load(rawPageHtml);
  const langMap = new Map<string, string>();
  $("pre").each((_, pre) => {
    const code = $(pre).find("code").first();
    let lang = extractLanguageFromClasses(code.attr("class"));
    if (!lang) lang = extractLanguageFromClasses($(pre).attr("class"));
    if (!lang) lang = extractLanguageFromClasses($(pre).parent().attr("class"));
    if (lang) {
      const key = (code.length ? code.text() : $(pre).text()).replace(/\s+/g, " ").trim();
      if (key) langMap.set(key, lang);
    }
  });
  return langMap;
}

export function cleanAndFormatHtml(
  rawHtml: string,
  baseUrl: string,
  title = "",
  codeLangMap?: Map<string, string>,
): string {
  if (!rawHtml.trim()) return "";

  const $ = cheerio.load(rawHtml);

  for (const tag of STRIP_TAGS) {
    $(tag).remove();
  }

  $("*").each((_, el) => {
    if (el.type !== "tag") return;
    const $el = $(el);
    const tagName = el.tagName.toLowerCase();
    const classAndId = `${$el.attr("class") ?? ""} ${$el.attr("id") ?? ""}`;
    if (
      NOISE_CLASS_RE.test(classAndId) &&
      !["article", "main", "body"].includes(tagName) &&
      $el.text().trim().length < 400
    ) {
      $el.remove();
      return;
    }

    if (tagName === "a") {
      const href = ($el.attr("href") ?? "").trim();
      if (href && !href.startsWith("#") && !href.startsWith("mailto:") && !href.startsWith("javascript:")) {
        $el.attr("href", resolveUrl(baseUrl, href));
      }
    } else if (tagName === "img") {
      let src =
        ($el.attr("src") ??
          $el.attr("data-src") ??
          $el.attr("data-original") ??
          $el.attr("data-lazy-src") ??
          "").trim();
      if (!src && $el.attr("srcset")) {
        src = $el.attr("srcset")!.split(",")[0].trim().split(/\s+/)[0];
      }
      if (!src || src.startsWith("data:")) {
        $el.remove();
        return;
      }
      $el.attr("src", resolveUrl(baseUrl, src));
    }
  });

  // Normalize <pre><code> blocks and restore language classes
  $("pre").each((_, pre) => {
    const $pre = $(pre);
    const nestedPre = $pre.children("pre").first();
    if (nestedPre.length) {
      nestedPre.replaceWith(nestedPre.html() ?? "");
    }
    let $code = $pre.find("code").first();
    if (!$code.length) {
      const rawText = $pre.text();
      const cls = $pre.attr("class");
      $pre.empty();
      const newCode = $("<code></code>").text(rawText);
      if (cls) newCode.attr("class", cls);
      $pre.append(newCode);
      $code = $pre.find("code").first();
    }
    if (codeLangMap && !extractLanguageFromClasses($code.attr("class"))) {
      const key = $code.text().replace(/\s+/g, " ").trim();
      const lang = codeLangMap.get(key);
      if (lang) {
        $code.attr("class", `language-${lang}`);
      }
    }
  });

  // Remove duplicate top H1 matching the article title
  if (title.trim()) {
    const firstH1 = $("h1").first();
    if (firstH1.length) {
      const h1Text = firstH1.text().replace(/\s+/g, " ").trim().toLowerCase();
      const titleNorm = title.replace(/\s+/g, " ").trim().toLowerCase();
      if (h1Text === titleNorm) {
        firstH1.remove();
      }
    }
  }

  // Strip noisy inline attributes
  $("*").each((_, el) => {
    if (el.type !== "tag") return;
    const tagName = el.tagName.toLowerCase();
    const allowed = KEEP_ATTRS[tagName];
    for (const attr of Object.keys(el.attribs ?? {})) {
      if (!allowed?.has(attr)) {
        $(el).removeAttr(attr);
      }
    }
  });

  // Drop empty wrappers
  for (const tag of ["p", "div", "span", "section"]) {
    $(tag).each((_, el) => {
      const $el = $(el);
      if (!$el.text().trim() && !$el.find("img, pre, code, table, hr").length) {
        $el.remove();
      }
    });
  }

  const body = $("body");
  return (body.length ? body.html() : $.root().html())?.trim() ?? "";
}

export function htmlToCleanMarkdown(cleanHtml: string): string {
  if (!cleanHtml.trim()) return "";

  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    hr: "---",
  });
  turndown.use(gfm);

  // Ensure fenced code blocks keep language tags cleanly
  turndown.addRule("fencedPreCode", {
    filter(node) {
      return node.nodeName === "PRE";
    },
    replacement(_content, node) {
      const el = node as HTMLElement;
      const codeEl = el.querySelector("code");
      const lang =
        extractLanguageFromClasses(codeEl?.getAttribute("class") ?? undefined) ||
        extractLanguageFromClasses(el.getAttribute("class") ?? undefined);
      const rawCode = (codeEl ? codeEl.textContent : el.textContent) ?? "";
      const trimmed = rawCode.replace(/^\n+|\n+$/g, "");
      const fence = trimmed.includes("```") ? "````" : "```";
      return `\n\n${fence}${lang}\n${trimmed}\n${fence}\n\n`;
    },
  });

  const md = turndown.turndown(cleanHtml);
  return md
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface ExtractArticleOptions {
  url: string;
  html?: string;
  cssSelector?: string;
  fallbackTitle?: string;
  fallbackAuthor?: string;
  fallbackPublished?: string | null;
  fallbackHtml?: string;
  fetcher?: FetchFn;
}

export async function extractArticle(options: ExtractArticleOptions): Promise<ExtractedArticle> {
  const fetcher = options.fetcher ?? defaultFetchUrl;
  let finalUrl = options.url;
  let rawPageHtml = options.html ?? "";

  if (!rawPageHtml) {
    try {
      const fetched = await fetcher(options.url);
      rawPageHtml = fetched.text;
      finalUrl = fetched.finalUrl;
    } catch (err) {
      if (!options.fallbackHtml) throw err;
      rawPageHtml = `<html><body>${options.fallbackHtml}</body></html>`;
    }
  }

  const $page = cheerio.load(rawPageHtml);
  const ogTitle = ($page("meta[property='og:title']").attr("content") ?? "").trim();
  const pageTitle = $page("title").first().text().trim();
  const metaAuthor = ($page("meta[name='author']").attr("content") ?? "").trim();
  const metaSite = ($page("meta[property='og:site_name']").attr("content") ?? "").trim();
  const metaDesc =
    ($page("meta[property='og:description']").attr("content") ??
      $page("meta[name='description']").attr("content") ??
      "").trim();
  const metaImage = ($page("meta[property='og:image']").attr("content") ?? "").trim();
  const metaPublished =
    ($page("meta[property='article:published_time']").attr("content") ??
      $page("meta[name='date']").attr("content") ??
      $page("time[datetime]").first().attr("datetime") ??
      "").trim();

  // Optional custom CSS selector extraction
  let extractedHtml = "";
  if (options.cssSelector?.trim()) {
    const selected = $page(options.cssSelector.trim());
    if (selected.length) {
      extractedHtml = selected
        .toArray()
        .map((el) => $page.html(el))
        .join("\n");
    }
  }

  // Primary extraction via Mozilla Readability
  const dom = new JSDOM(rawPageHtml, { url: finalUrl });
  const reader = new Readability(dom.window.document);
  const parsed = reader.parse();

  if (!extractedHtml.trim()) {
    extractedHtml = parsed?.content ?? "";
  }
  if (!extractedHtml.trim() && options.fallbackHtml) {
    extractedHtml = options.fallbackHtml;
  }

  const title = (
    parsed?.title?.trim() ||
    ogTitle ||
    options.fallbackTitle?.trim() ||
    pageTitle ||
    finalUrl
  ).trim();

  const author = (parsed?.byline?.trim() || metaAuthor || options.fallbackAuthor?.trim() || "").trim();
  const siteName = (
    parsed?.siteName?.trim() ||
    metaSite ||
    new URL(finalUrl).hostname.replace(/^www\./, "")
  ).trim();

  const publishedAt =
    parseIsoDate(parsed?.publishedTime ?? metaPublished) ?? options.fallbackPublished ?? null;
  const leadImage = metaImage ? resolveUrl(finalUrl, metaImage) : "";

  const codeLangMap = buildCodeLanguageMap(rawPageHtml);
  const contentHtml = cleanAndFormatHtml(extractedHtml, finalUrl, title, codeLangMap);
  const contentMarkdown = htmlToCleanMarkdown(contentHtml);
  const contentText = cheerio
    .load(contentHtml)
    .text()
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const words = contentText.match(/\S+/g) ?? [];
  const wordCount = words.length;
  const readingTimeMinutes = wordCount > 0 ? Math.max(1, Math.ceil(wordCount / 220)) : 1;

  const flatText = contentText.replace(/\s+/g, " ").trim();
  const excerpt =
    metaDesc ||
    (flatText.length > 260 ? `${flatText.slice(0, 260)}...` : flatText);

  return {
    url: finalUrl,
    title,
    author,
    site_name: siteName,
    published_at: publishedAt,
    lead_image: leadImage,
    excerpt,
    content_html: contentHtml,
    content_markdown: contentMarkdown,
    content_text: contentText,
    word_count: wordCount,
    reading_time_minutes: readingTimeMinutes,
  };
}
