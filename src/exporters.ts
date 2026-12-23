import crypto from "node:crypto";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import type { ArticleRecord } from "./types/index.js";

export function slugifyFilename(text: string, fallback = "article"): string {
  const slug = (text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (slug.slice(0, 70) || fallback).replace(/-+$/, "");
}

function escapeXml(value: string): string {
  return (value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function yamlEscape(value: string): string {
  const cleaned = (value || "").replace(/"/g, '\\"').replace(/\n/g, " ").trim();
  return `"${cleaned}"`;
}

export function articleToMarkdownDocument(article: ArticleRecord): string {
  const lines = [
    "---",
    `title: ${yamlEscape(article.title)}`,
    `url: ${yamlEscape(article.url)}`,
    `source: ${yamlEscape(article.site_name)}`,
  ];
  if (article.author) lines.push(`author: ${yamlEscape(article.author)}`);
  if (article.published_at) lines.push(`published_at: ${yamlEscape(article.published_at)}`);
  lines.push(`reading_time_minutes: ${article.reading_time_minutes}`);
  lines.push("---", "", `# ${article.title}`, "");

  const metaBits: string[] = [];
  if (article.site_name) metaBits.push(article.site_name);
  if (article.author) metaBits.push(`by ${article.author}`);
  if (article.published_at) metaBits.push(article.published_at.slice(0, 10));
  metaBits.push(`${article.reading_time_minutes} min read`);

  lines.push(`*${metaBits.join(" · ")}*  `);
  lines.push(`Original: <${article.url}>`, "", "---", "", article.content_markdown.trim(), "");
  return lines.join("\n");
}

export function articleToStandaloneHtml(article: ArticleRecord): string {
  const titleEsc = escapeXml(article.title || "Article");
  const siteEsc = escapeXml(article.site_name);
  const authorEsc = escapeXml(article.author);
  const urlEsc = escapeXml(article.url);
  const publishedStr = article.published_at ? article.published_at.slice(0, 10) : "";

  const metaParts = [
    siteEsc,
    authorEsc ? `By ${authorEsc}` : "",
    publishedStr,
    `${article.reading_time_minutes} min read`,
  ].filter(Boolean);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${titleEsc}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: Georgia, "Charter", "Times New Roman", serif;
      line-height: 1.72;
      max-width: 720px;
      margin: 2.5rem auto;
      padding: 0 1.25rem 4rem;
      color: #1f2328;
      background: #fbfaf7;
    }
    header { margin-bottom: 2rem; border-bottom: 1px solid #e2dfd7; padding-bottom: 1.25rem; }
    h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 0.6rem; font-family: system-ui, -apple-system, sans-serif; }
    .meta { color: #5c636a; font-size: 0.92rem; font-family: system-ui, -apple-system, sans-serif; }
    .meta a { color: inherit; }
    article img { max-width: 100%; height: auto; border-radius: 6px; margin: 1.25rem 0; display: block; }
    article h2, article h3, article h4 { font-family: system-ui, -apple-system, sans-serif; margin-top: 1.8em; line-height: 1.3; }
    article pre { background: #f0eee8; padding: 1rem; border-radius: 6px; overflow-x: auto; font-size: 0.88rem; line-height: 1.5; }
    article code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
    article blockquote { margin: 1.5rem 0; padding: 0.25rem 1rem; border-left: 3px solid #9a9488; color: #494e54; }
    article table { width: 100%; border-collapse: collapse; margin: 1.5rem 0; font-size: 0.92rem; }
    article th, article td { border: 1px solid #dcd7cc; padding: 0.5rem 0.65rem; text-align: left; }
    article a { color: #0969da; }
    @media (prefers-color-scheme: dark) {
      body { background: #141619; color: #e6e8eb; }
      header { border-color: #2b3036; }
      .meta { color: #9aa2ac; }
      article pre { background: #1e2228; }
      article blockquote { color: #b4bcc6; border-color: #454d57; }
      article th, article td { border-color: #2b3036; }
      article a { color: #6cb6ff; }
    }
  </style>
</head>
<body>
  <header>
    <h1>${titleEsc}</h1>
    <div class="meta">${metaParts.join(" &middot; ")} &middot; <a href="${urlEsc}">Source</a></div>
  </header>
  <article>
    ${article.content_html}
  </article>
</body>
</html>
`;
}

function htmlFragmentToXhtml(fragment: string): string {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${fragment || ""}</body></html>`);
  const serializer = new dom.window.XMLSerializer();
  return Array.from(dom.window.document.body.childNodes)
    .map((node) => serializer.serializeToString(node))
    .join("");
}

export async function articlesToEpub(
  articles: ArticleRecord[],
  bookTitle = "KindleFeed Digest",
  author = "KindleFeed",
): Promise<Buffer> {
  const bookId = `urn:uuid:${crypto.randomUUID()}`;
  const updatedIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });

  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`,
  );

  zip.file(
    "OEBPS/styles.css",
    `body { font-family: Georgia, serif; line-height: 1.6; margin: 1.2em; }
h1, h2, h3 { font-family: sans-serif; line-height: 1.25; }
.meta { color: #555; font-size: 0.9em; margin-bottom: 1.5em; }
pre { background: #f4f4f4; padding: 0.8em; white-space: pre-wrap; font-size: 0.85em; }
blockquote { border-left: 3px solid #999; margin: 1em 0; padding-left: 1em; color: #444; }
img { max-width: 100%; height: auto; }
`,
  );

  const manifestItems = [
    '<item id="css" href="styles.css" media-type="text/css"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
  ];
  const spineItems: string[] = [];
  const navLinks: string[] = [];
  const ncxPoints: string[] = [];

  articles.forEach((art, idx) => {
    const num = idx + 1;
    const padded = String(num).padStart(3, "0");
    const filename = `chapter_${padded}.xhtml`;
    const itemId = `chap_${padded}`;
    const titleEsc = escapeXml(art.title || `Article ${num}`);
    const siteEsc = escapeXml(art.site_name);
    const authorEsc = escapeXml(art.author);
    const urlEsc = escapeXml(art.url);
    const metaLine = [siteEsc, authorEsc, `${art.reading_time_minutes} min`]
      .filter(Boolean)
      .join(" · ");
    const bodyXhtml = htmlFragmentToXhtml(art.content_html);

    zip.file(
      `OEBPS/${filename}`,
      `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en">
<head>
  <title>${titleEsc}</title>
  <link rel="stylesheet" type="text/css" href="styles.css" />
</head>
<body>
  <h1>${titleEsc}</h1>
  <p class="meta">${metaLine} · <a href="${urlEsc}">Source</a></p>
  <div class="content">${bodyXhtml}</div>
</body>
</html>
`,
    );

    manifestItems.push(
      `<item id="${itemId}" href="${filename}" media-type="application/xhtml+xml"/>`,
    );
    spineItems.push(`<itemref idref="${itemId}"/>`);
    navLinks.push(`<li><a href="${filename}">${titleEsc}</a></li>`);
    ncxPoints.push(`<navPoint id="navPoint-${num}" playOrder="${num}">
  <navLabel><text>${titleEsc}</text></navLabel>
  <content src="${filename}"/>
</navPoint>`);
  });

  const bookTitleEsc = escapeXml(bookTitle);
  const authorEsc = escapeXml(author);

  zip.file(
    "OEBPS/nav.xhtml",
    `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en">
<head>
  <title>${bookTitleEsc}</title>
  <link rel="stylesheet" type="text/css" href="styles.css" />
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Contents</h1>
    <ol>
      ${navLinks.join("")}
    </ol>
  </nav>
</body>
</html>
`,
  );

  zip.file(
    "OEBPS/toc.ncx",
    `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${bookId}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${bookTitleEsc}</text></docTitle>
  <navMap>
    ${ncxPoints.join("\n")}
  </navMap>
</ncx>
`,
  );

  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="BookId" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="BookId">${bookId}</dc:identifier>
    <dc:title>${bookTitleEsc}</dc:title>
    <dc:creator>${authorEsc}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">${updatedIso}</meta>
  </metadata>
  <manifest>
    ${manifestItems.join("\n    ")}
  </manifest>
  <spine toc="ncx">
    ${spineItems.join("\n    ")}
  </spine>
</package>
`,
  );

  return zip.generateAsync({ type: "nodebuffer" });
}
