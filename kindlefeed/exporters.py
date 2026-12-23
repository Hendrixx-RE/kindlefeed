from __future__ import annotations

from datetime import datetime, timezone
from html import escape as html_escape
import io
import re
import uuid
import zipfile

from lxml import etree, html as lxml_html

from .models import ArticleRecord


def slugify_filename(text: str, fallback: str = "article") -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "").strip().lower()).strip("-")
    return (slug[:70] or fallback).rstrip("-")


def _yaml_escape(value: str) -> str:
    cleaned = (value or "").replace('"', '\\"').replace("\n", " ").strip()
    return f'"{cleaned}"'


def article_to_markdown_document(article: ArticleRecord) -> str:
    lines = [
        "---",
        f"title: {_yaml_escape(article.title)}",
        f"url: {_yaml_escape(article.url)}",
        f"source: {_yaml_escape(article.site_name)}",
    ]
    if article.author:
        lines.append(f"author: {_yaml_escape(article.author)}")
    if article.published_at:
        lines.append(f"published_at: {_yaml_escape(article.published_at)}")
    lines.append(f"reading_time_minutes: {article.reading_time_minutes}")
    lines.extend(["---", "", f"# {article.title}", ""])

    meta_bits: list[str] = []
    if article.site_name:
        meta_bits.append(article.site_name)
    if article.author:
        meta_bits.append(f"by {article.author}")
    if article.published_at:
        meta_bits.append(article.published_at[:10])
    meta_bits.append(f"{article.reading_time_minutes} min read")

    lines.append(f"*{' · '.join(meta_bits)}*  ")
    lines.extend([f"Original: <{article.url}>", "", "---", "", article.content_markdown.strip(), ""])
    return "\n".join(lines)


def article_to_standalone_html(article: ArticleRecord) -> str:
    title_esc = html_escape(article.title or "Article")
    site_esc = html_escape(article.site_name)
    author_esc = html_escape(article.author)
    url_esc = html_escape(article.url)
    published_str = article.published_at[:10] if article.published_at else ""

    meta_parts = [
        p
        for p in [
            site_esc,
            f"By {author_esc}" if author_esc else "",
            published_str,
            f"{article.reading_time_minutes} min read",
        ]
        if p
    ]

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{title_esc}</title>
  <style>
    :root {{ color-scheme: light dark; }}
    body {{
      font-family: Georgia, "Charter", "Times New Roman", serif;
      line-height: 1.72;
      max-width: 720px;
      margin: 2.5rem auto;
      padding: 0 1.25rem 4rem;
      color: #1f2328;
      background: #fbfaf7;
    }}
    header {{ margin-bottom: 2rem; border-bottom: 1px solid #e2dfd7; padding-bottom: 1.25rem; }}
    h1 {{ font-size: 2rem; line-height: 1.2; margin: 0 0 0.6rem; font-family: system-ui, -apple-system, sans-serif; }}
    .meta {{ color: #5c636a; font-size: 0.92rem; font-family: system-ui, -apple-system, sans-serif; }}
    .meta a {{ color: inherit; }}
    article img {{ max-width: 100%; height: auto; border-radius: 6px; margin: 1.25rem 0; display: block; }}
    article h2, article h3, article h4 {{ font-family: system-ui, -apple-system, sans-serif; margin-top: 1.8em; line-height: 1.3; }}
    article pre {{ background: #f0eee8; padding: 1rem; border-radius: 6px; overflow-x: auto; font-size: 0.88rem; line-height: 1.5; }}
    article code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }}
    article blockquote {{ margin: 1.5rem 0; padding: 0.25rem 1rem; border-left: 3px solid #9a9488; color: #494e54; }}
    article table {{ width: 100%; border-collapse: collapse; margin: 1.5rem 0; font-size: 0.92rem; }}
    article th, article td {{ border: 1px solid #dcd7cc; padding: 0.5rem 0.65rem; text-align: left; }}
    article a {{ color: #0969da; }}
    @media (prefers-color-scheme: dark) {{
      body {{ background: #141619; color: #e6e8eb; }}
      header {{ border-color: #2b3036; }}
      .meta {{ color: #9aa2ac; }}
      article pre {{ background: #1e2228; }}
      article blockquote {{ color: #b4bcc6; border-color: #454d57; }}
      article th, article td {{ border-color: #2b3036; }}
      article a {{ color: #6cb6ff; }}
    }}
  </style>
</head>
<body>
  <header>
    <h1>{title_esc}</h1>
    <div class="meta">{" &middot; ".join(meta_parts)} &middot; <a href="{url_esc}">Source</a></div>
  </header>
  <article>
    {article.content_html}
  </article>
</body>
</html>
"""


def _html_fragment_to_xhtml(fragment: str) -> str:
    if not (fragment or "").strip():
        return ""
    doc = lxml_html.fromstring(f"<div>{fragment}</div>")
    parts: list[str] = []
    if doc.text:
        parts.append(html_escape(doc.text))
    for child in doc:
        parts.append(etree.tostring(child, method="xml", encoding="unicode"))
    return "".join(parts)


def articles_to_epub(
    articles: list[ArticleRecord],
    book_title: str = "KindleFeed Digest",
    author: str = "KindleFeed",
) -> bytes:
    book_id = f"urn:uuid:{uuid.uuid4()}"
    updated_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        zf.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
""",
        )
        zf.writestr(
            "OEBPS/styles.css",
            """body { font-family: Georgia, serif; line-height: 1.6; margin: 1.2em; }
h1, h2, h3 { font-family: sans-serif; line-height: 1.25; }
.meta { color: #555; font-size: 0.9em; margin-bottom: 1.5em; }
pre { background: #f4f4f4; padding: 0.8em; white-space: pre-wrap; font-size: 0.85em; }
blockquote { border-left: 3px solid #999; margin: 1em 0; padding-left: 1em; color: #444; }
img { max-width: 100%; height: auto; }
""",
        )

        manifest_items = [
            '<item id="css" href="styles.css" media-type="text/css"/>',
            '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
            '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
        ]
        spine_items: list[str] = []
        nav_links: list[str] = []
        ncx_points: list[str] = []

        for idx, art in enumerate(articles, start=1):
            padded = f"{idx:03d}"
            filename = f"chapter_{padded}.xhtml"
            item_id = f"chap_{padded}"
            title_esc = html_escape(art.title or f"Article {idx}")
            site_esc = html_escape(art.site_name)
            author_esc = html_escape(art.author)
            url_esc = html_escape(art.url)
            meta_line = " · ".join(
                p for p in [site_esc, author_esc, f"{art.reading_time_minutes} min"] if p
            )
            body_xhtml = _html_fragment_to_xhtml(art.content_html)

            zf.writestr(
                f"OEBPS/{filename}",
                f"""<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en">
<head>
  <title>{title_esc}</title>
  <link rel="stylesheet" type="text/css" href="styles.css" />
</head>
<body>
  <h1>{title_esc}</h1>
  <p class="meta">{meta_line} · <a href="{url_esc}">Source</a></p>
  <div class="content">{body_xhtml}</div>
</body>
</html>
""",
            )

            manifest_items.append(
                f'<item id="{item_id}" href="{filename}" media-type="application/xhtml+xml"/>'
            )
            spine_items.append(f'<itemref idref="{item_id}"/>')
            nav_links.append(f'<li><a href="{filename}">{title_esc}</a></li>')
            ncx_points.append(
                f"""<navPoint id="navPoint-{idx}" playOrder="{idx}">
  <navLabel><text>{title_esc}</text></navLabel>
  <content src="{filename}"/>
</navPoint>"""
            )

        book_title_esc = html_escape(book_title)
        author_esc = html_escape(author)

        zf.writestr(
            "OEBPS/nav.xhtml",
            f"""<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en">
<head>
  <title>{book_title_esc}</title>
  <link rel="stylesheet" type="text/css" href="styles.css" />
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Contents</h1>
    <ol>
      {"".join(nav_links)}
    </ol>
  </nav>
</body>
</html>
""",
        )

        zf.writestr(
            "OEBPS/toc.ncx",
            f"""<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="{book_id}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>{book_title_esc}</text></docTitle>
  <navMap>
    {chr(10).join(ncx_points)}
  </navMap>
</ncx>
""",
        )

        zf.writestr(
            "OEBPS/content.opf",
            f"""<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="BookId">{book_id}</dc:identifier>
    <dc:title>{book_title_esc}</dc:title>
    <dc:creator>{author_esc}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">{updated_iso}</meta>
  </metadata>
  <manifest>
    {(chr(10) + "    ").join(manifest_items)}
  </manifest>
  <spine toc="ncx">
    {(chr(10) + "    ").join(spine_items)}
  </spine>
</package>
""",
        )

    return buf.getvalue()
