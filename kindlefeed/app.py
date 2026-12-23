from __future__ import annotations

from contextlib import asynccontextmanager
import json
from pathlib import Path
import re
import sqlite3
from typing import cast
from urllib.parse import quote, unquote, urlparse

from fastapi import FastAPI, Form, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from .db import (
    delete_article,
    delete_source,
    get_adjacent_articles,
    get_article_by_id,
    get_article_counts,
    get_source_by_id,
    list_articles,
    list_sources,
    mark_all_articles_read,
    open_database,
    toggle_article_read,
    toggle_article_starred,
    toggle_source_active,
    update_source_by_id,
    upsert_source,
)
from .exporters import (
    article_to_markdown_document,
    article_to_standalone_html,
    articles_to_epub,
    slugify_filename,
)
from .extractor import FetchFn, default_fetch_url
from .models import (
    ArticleFilterMode,
    ArticleSortMode,
    FlashMessage,
    FlashType,
    SourceInput,
    SourceType,
    SOURCE_TYPE_LABELS,
)
from .services import (
    DEFAULT_SOURCES_FILE,
    export_sources_to_json,
    import_sources_from_json,
    scrape_all_active_sources,
    scrape_single_url,
    scrape_source,
)

ROOT_DIR = Path(__file__).resolve().parent.parent


def _parse_flash_cookie(request: Request) -> list[FlashMessage]:
    raw = request.cookies.get("kf_flash", "")
    if not raw:
        return []
    try:
        items = json.loads(unquote(raw))
        if not isinstance(items, list):
            return []
        out: list[FlashMessage] = []
        for item in items:
            if isinstance(item, dict) and "type" in item and "text" in item:
                ftype = item["type"] if item["type"] in ("success", "warning", "error", "info") else "info"
                out.append(FlashMessage(type=cast(FlashType, ftype), text=str(item["text"])))
        return out
    except Exception:
        return []


def _set_flash(response: Response, msg_type: FlashType, text: str) -> None:
    payload = quote(json.dumps([{"type": msg_type, "text": text}]))
    response.set_cookie(
        "kf_flash",
        payload,
        path="/",
        httponly=True,
        samesite="lax",
    )


def _is_valid_http_url(raw: str) -> bool:
    try:
        parsed = urlparse(raw.strip())
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except Exception:
        return False


def _wants_json(request: Request) -> bool:
    return (
        request.headers.get("x-requested-with") == "fetch"
        or "application/json" in request.headers.get("accept", "")
    )


def _parse_bool_checkbox(value: str | None) -> bool:
    return (value or "").lower() in ("on", "1", "true", "yes")


def _read_feed_filters(
    request: Request,
) -> tuple[str, ArticleFilterMode, str, int | None, ArticleSortMode]:
    q = (request.query_params.get("q") or "").strip()
    raw_filter = request.query_params.get("filter") or "all"
    filter_mode: ArticleFilterMode = (
        cast(ArticleFilterMode, raw_filter) if raw_filter in ("unread", "starred") else "all"
    )
    selected_source = (request.query_params.get("source") or "").strip()
    source_id = int(selected_source) if re.fullmatch(r"\d+", selected_source) else None
    raw_sort = request.query_params.get("sort") or "newest"
    sort_mode: ArticleSortMode = (
        cast(ArticleSortMode, raw_sort)
        if raw_sort in ("oldest", "shortest", "longest")
        else "newest"
    )
    return q, filter_mode, selected_source, source_id, sort_mode


def create_app(
    db: sqlite3.Connection | None = None,
    *,
    templates_dir: str | Path | None = None,
    public_dir: str | Path | None = None,
    sources_file: str | Path | None = None,
    fetcher: FetchFn = default_fetch_url,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        if owns_db:
            conn.close()

    app = FastAPI(title="KindleFeed", lifespan=lifespan)
    conn = db if db is not None else open_database()
    owns_db = db is None

    resolved_templates = Path(templates_dir) if templates_dir else ROOT_DIR / "templates"
    resolved_public = Path(public_dir) if public_dir else ROOT_DIR / "public"
    resolved_sources = Path(sources_file) if sources_file else DEFAULT_SOURCES_FILE

    templates = Jinja2Templates(directory=str(resolved_templates))
    if resolved_public.exists():
        app.mount("/static", StaticFiles(directory=str(resolved_public)), name="static")

    def render_page(
        request: Request,
        template_name: str,
        context: dict[str, object],
        status_code: int = 200,
    ) -> HTMLResponse:
        flashes = _parse_flash_cookie(request)
        base_ctx: dict[str, object] = {
            "request": request,
            "flashes": flashes,
            "currentPath": request.url.path,
            "sourceTypeLabels": SOURCE_TYPE_LABELS,
            "sidebarCounts": get_article_counts(conn),
            "sidebarSources": list_sources(conn),
            "selectedSource": "",
            "filterMode": "all",
            "q": "",
            "sortMode": "newest",
            "bodyClass": "",
        }
        base_ctx.update(context)
        resp = templates.TemplateResponse(request, template_name, base_ctx, status_code=status_code)
        if flashes:
            resp.delete_cookie("kf_flash", path="/")
        return resp

    @app.get("/styles.css", include_in_schema=False)
    def serve_styles() -> FileResponse:
        return FileResponse(resolved_public / "styles.css", media_type="text/css")

    @app.get("/app.js", include_in_schema=False)
    def serve_js() -> FileResponse:
        return FileResponse(resolved_public / "app.js", media_type="application/javascript")

    @app.get("/", response_class=HTMLResponse)
    def feed_page(request: Request) -> HTMLResponse:
        q, filter_mode, selected_source, source_id, sort_mode = _read_feed_filters(request)
        articles = list_articles(
            conn,
            q=q,
            filter_mode=filter_mode,
            source_id=source_id,
            sort_mode=sort_mode,
            limit=100,
        )
        sources = list_sources(conn)
        counts = get_article_counts(conn)
        active_source_obj = next((s for s in sources if s.id == source_id), None) if source_id else None
        page_title = (
            f"{active_source_obj.name or active_source_obj.url} · KindleFeed"
            if active_source_obj
            else "Feed · KindleFeed"
        )
        return render_page(
            request,
            "article_list.html",
            {
                "pageTitle": page_title,
                "articles": articles,
                "sources": sources,
                "q": q,
                "filterMode": filter_mode,
                "selectedSource": selected_source,
                "sortMode": sort_mode,
                "activeSourceObj": active_source_obj,
                "counts": counts,
            },
        )

    @app.get("/api/search")
    def api_search(q: str = "") -> JSONResponse:
        query = q.strip()
        articles = [
            {
                "id": a.id,
                "title": a.title,
                "site_name": a.site_name,
                "reading_time_minutes": a.reading_time_minutes,
                "is_read": a.is_read,
                "is_starred": a.is_starred,
            }
            for a in list_articles(conn, q=query, limit=8)
        ]
        sources = [
            {
                "id": s.id,
                "name": s.name or s.url,
                "url": s.url,
                "article_count": s.article_count,
            }
            for s in list_sources(conn)
            if not query or query.lower() in s.name.lower() or query.lower() in s.url.lower()
        ][:5]
        return JSONResponse({"articles": articles, "sources": sources})

    @app.post("/scrape-url")
    async def scrape_url_route(
        url: str = Form(""),
        css_selector: str = Form(""),
    ) -> RedirectResponse:
        cleaned_url = url.strip()
        if not _is_valid_http_url(cleaned_url):
            resp = RedirectResponse("/", status_code=302)
            _set_flash(resp, "error", "Please enter a valid http(s) URL.")
            return resp

        try:
            article, created = await scrape_single_url(
                conn, cleaned_url, css_selector.strip(), None, fetcher
            )
            resp = RedirectResponse(f"/articles/{article.id}", status_code=302)
            verb = "Extracted" if created else "Re-extracted"
            _set_flash(resp, "success", f"{verb}: {article.title}")
            return resp
        except Exception as exc:
            resp = RedirectResponse("/", status_code=302)
            _set_flash(resp, "error", f"Failed to scrape {cleaned_url}: {exc}")
            return resp

    @app.post("/scrape-all")
    async def scrape_all_route(force: str = Form("")) -> RedirectResponse:
        reports = await scrape_all_active_sources(conn, force == "1", fetcher)
        if not reports:
            resp = RedirectResponse("/sources", status_code=302)
            _set_flash(resp, "info", "No active sources configured. Add a website first.")
            return resp

        created = sum(r.created for r in reports)
        updated = sum(r.updated for r in reports)
        errors = sum(len(r.errors) for r in reports)
        msg = f"Scraped {len(reports)} source(s): {created} new, {updated} updated."
        resp = RedirectResponse("/", status_code=302)
        if errors > 0:
            _set_flash(resp, "warning", f"{msg} ({errors} error(s) — check Sources for details.)")
        else:
            _set_flash(resp, "success", msg)
        return resp

    @app.get("/digest.epub")
    def digest_epub_route(request: Request) -> Response:
        q, filter_mode, _, source_id, sort_mode = _read_feed_filters(request)
        articles = list_articles(
            conn,
            q=q,
            filter_mode=filter_mode,
            source_id=source_id,
            sort_mode=sort_mode,
            limit=30,
        )
        if not articles:
            resp = RedirectResponse("/", status_code=302)
            _set_flash(resp, "info", "No articles to bundle into an EPUB digest.")
            return resp

        buf = articles_to_epub(articles, "KindleFeed Digest")
        return Response(
            content=buf,
            media_type="application/epub+zip",
            headers={"Content-Disposition": 'attachment; filename="kindlefeed-digest.epub"'},
        )

    @app.post("/articles/mark-all-read")
    def mark_all_read_route(request: Request, source: str = Form("")) -> Response:
        raw_source = source.strip()
        source_id = int(raw_source) if re.fullmatch(r"\d+", raw_source) else None
        changed = mark_all_articles_read(conn, source_id)
        if _wants_json(request):
            return JSONResponse({"ok": True, "changed": changed, "counts": get_article_counts(conn)})
        redirect_url = f"/?source={source_id}" if source_id else "/"
        resp = RedirectResponse(redirect_url, status_code=302)
        msg = f"Marked {changed} article(s) as read." if changed > 0 else "All articles are already read."
        _set_flash(resp, "success", msg)
        return resp

    @app.get("/articles/{article_id}", response_class=HTMLResponse)
    def article_detail_page(request: Request, article_id: int) -> HTMLResponse:
        article = get_article_by_id(conn, article_id)
        if not article:
            return render_page(
                request,
                "not_found.html",
                {
                    "pageTitle": "Article Not Found · KindleFeed",
                    "message": "We couldn't find that extracted article. It may have been deleted.",
                },
                status_code=404,
            )
        prev_art, next_art = get_adjacent_articles(conn, article.id)
        article_source = get_source_by_id(conn, article.source_id) if article.source_id else None
        return render_page(
            request,
            "article_detail.html",
            {
                "pageTitle": f"{article.title} · KindleFeed",
                "article": article,
                "articleSource": article_source,
                "prevArticle": prev_art,
                "nextArticle": next_art,
                "markdownDoc": article_to_markdown_document(article),
                "bodyClass": "page-reader",
            },
        )

    @app.post("/articles/{article_id}/toggle-read")
    def toggle_read_route(
        request: Request, article_id: int, redirect_to: str = Form("")
    ) -> Response:
        updated = toggle_article_read(conn, article_id)
        if not updated:
            if _wants_json(request):
                return JSONResponse({"ok": False, "error": "Article not found"}, status_code=404)
            return Response("Article not found", status_code=404)
        if _wants_json(request):
            return JSONResponse(
                {"ok": True, "is_read": updated.is_read, "counts": get_article_counts(conn)}
            )
        target = redirect_to if redirect_to.startswith("/") else f"/articles/{article_id}"
        return RedirectResponse(target, status_code=302)

    @app.post("/articles/{article_id}/toggle-starred")
    def toggle_starred_route(
        request: Request, article_id: int, redirect_to: str = Form("")
    ) -> Response:
        updated = toggle_article_starred(conn, article_id)
        if not updated:
            if _wants_json(request):
                return JSONResponse({"ok": False, "error": "Article not found"}, status_code=404)
            return Response("Article not found", status_code=404)
        if _wants_json(request):
            return JSONResponse(
                {"ok": True, "is_starred": updated.is_starred, "counts": get_article_counts(conn)}
            )
        target = redirect_to if redirect_to.startswith("/") else f"/articles/{article_id}"
        return RedirectResponse(target, status_code=302)

    @app.post("/articles/{article_id}/rescrape")
    async def rescrape_article_route(article_id: int) -> Response:
        article = get_article_by_id(conn, article_id)
        if not article:
            return Response("Article not found", status_code=404)
        source = get_source_by_id(conn, article.source_id) if article.source_id else None
        resp = RedirectResponse(f"/articles/{article.id}", status_code=302)
        try:
            await scrape_single_url(
                conn,
                article.url,
                source.css_selector if source else "",
                article.source_id,
                fetcher,
            )
            _set_flash(resp, "success", "Article re-scraped and formatted.")
        except Exception as exc:
            _set_flash(resp, "error", f"Re-scrape failed: {exc}")
        return resp

    @app.post("/articles/{article_id}/delete")
    def delete_article_route(article_id: int) -> RedirectResponse:
        title = delete_article(conn, article_id)
        resp = RedirectResponse("/", status_code=302)
        if title:
            _set_flash(resp, "info", f"Deleted: {title}")
        return resp

    @app.get("/articles/{article_id}/export/{fmt}")
    def export_article_route(article_id: int, fmt: str) -> Response:
        article = get_article_by_id(conn, article_id)
        if not article:
            return Response("Article not found", status_code=404)
        slug = slugify_filename(article.title, f"article-{article.id}")

        if fmt == "md":
            return Response(
                content=article_to_markdown_document(article),
                media_type="text/markdown; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{slug}.md"'},
            )
        if fmt == "html":
            return Response(
                content=article_to_standalone_html(article),
                media_type="text/html; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{slug}.html"'},
            )
        if fmt == "epub":
            buf = articles_to_epub(
                [article],
                article.title,
                article.author or article.site_name or "KindleFeed",
            )
            return Response(
                content=buf,
                media_type="application/epub+zip",
                headers={"Content-Disposition": f'attachment; filename="{slug}.epub"'},
            )

        resp = RedirectResponse(f"/articles/{article.id}", status_code=302)
        _set_flash(resp, "error", f"Unsupported export format: {fmt}")
        return resp

    @app.get("/sources", response_class=HTMLResponse)
    def sources_page(request: Request) -> HTMLResponse:
        return render_page(
            request,
            "source_list.html",
            {
                "pageTitle": "Sources · KindleFeed",
                "sources": list_sources(conn),
            },
        )

    @app.post("/sources")
    def create_source_route(
        name: str = Form(""),
        url: str = Form(""),
        source_type: str = Form("auto"),
        css_selector: str = Form(""),
        link_pattern: str = Form(""),
        max_articles: str = Form("10"),
        is_active: str | None = Form(None),
    ) -> RedirectResponse:
        cleaned_url = url.strip()
        resp = RedirectResponse("/sources", status_code=302)
        if not _is_valid_http_url(cleaned_url):
            _set_flash(resp, "error", "Please enter a valid http(s) URL.")
            return resp

        clean_type: SourceType = (
            cast(SourceType, source_type) if source_type in SOURCE_TYPE_LABELS else "auto"
        )
        try:
            max_art = int(max_articles)
        except ValueError:
            max_art = 10

        source, created = upsert_source(
            conn,
            SourceInput(
                name=name,
                url=cleaned_url,
                source_type=clean_type,
                css_selector=css_selector,
                link_pattern=link_pattern,
                max_articles=max_art or 10,
                is_active=_parse_bool_checkbox(is_active),
            ),
        )
        verb = "Added" if created else "Updated"
        _set_flash(resp, "success", f"{verb} source: {source.name or source.url}")
        return resp

    @app.post("/sources/sync-import")
    def sync_import_route() -> RedirectResponse:
        created, updated = import_sources_from_json(conn, resolved_sources)
        resp = RedirectResponse("/sources", status_code=302)
        _set_flash(resp, "success", f"Synced sources.json: {created} added, {updated} updated.")
        return resp

    @app.post("/sources/sync-export")
    def sync_export_route() -> RedirectResponse:
        saved = export_sources_to_json(conn, resolved_sources)
        resp = RedirectResponse("/sources", status_code=302)
        _set_flash(resp, "success", f"Saved current sources to {saved.name}.")
        return resp

    @app.get("/sources/{source_id}/edit", response_class=HTMLResponse)
    def edit_source_page(request: Request, source_id: int) -> HTMLResponse:
        source = get_source_by_id(conn, source_id)
        if not source:
            return render_page(
                request,
                "not_found.html",
                {
                    "pageTitle": "Source Not Found · KindleFeed",
                    "message": "We couldn't find that source. It may have been removed.",
                },
                status_code=404,
            )
        return render_page(
            request,
            "source_edit.html",
            {
                "pageTitle": f"Edit {source.name or source.url} · KindleFeed",
                "source": source,
            },
        )

    @app.post("/sources/{source_id}/edit")
    def update_source_route(
        source_id: int,
        name: str = Form(""),
        url: str = Form(""),
        source_type: str = Form("auto"),
        css_selector: str = Form(""),
        link_pattern: str = Form(""),
        max_articles: str = Form("10"),
        is_active: str | None = Form(None),
    ) -> Response:
        cleaned_url = url.strip()
        if not _is_valid_http_url(cleaned_url):
            resp = RedirectResponse(f"/sources/{source_id}/edit", status_code=302)
            _set_flash(resp, "error", "Please enter a valid http(s) URL.")
            return resp

        clean_type: SourceType = (
            cast(SourceType, source_type) if source_type in SOURCE_TYPE_LABELS else "auto"
        )
        try:
            max_art = int(max_articles)
        except ValueError:
            max_art = 10

        updated = update_source_by_id(
            conn,
            source_id,
            SourceInput(
                name=name,
                url=cleaned_url,
                source_type=clean_type,
                css_selector=css_selector,
                link_pattern=link_pattern,
                max_articles=max_art or 10,
                is_active=_parse_bool_checkbox(is_active),
            ),
        )
        if not updated:
            return Response("Source not found", status_code=404)

        resp = RedirectResponse("/sources", status_code=302)
        _set_flash(resp, "success", f"Updated source: {updated.name or updated.url}")
        return resp

    @app.post("/sources/{source_id}/scrape")
    async def scrape_source_route(source_id: int, force: str = Form("")) -> Response:
        source = get_source_by_id(conn, source_id)
        if not source:
            return Response("Source not found", status_code=404)
        report = await scrape_source(conn, source, force == "1", fetcher)
        msg = (
            f"{report.source_name}: discovered {report.discovered}, "
            f"{report.created} new, {report.updated} updated, {report.skipped} skipped."
        )
        resp = RedirectResponse("/sources", status_code=302)
        if report.errors:
            _set_flash(resp, "warning", f"{msg} ({len(report.errors)} error(s))")
        else:
            _set_flash(resp, "success", msg)
        return resp

    @app.post("/sources/{source_id}/toggle")
    def toggle_source_route(request: Request, source_id: int) -> Response:
        updated = toggle_source_active(conn, source_id)
        if not updated:
            if _wants_json(request):
                return JSONResponse({"ok": False, "error": "Source not found"}, status_code=404)
            return Response("Source not found", status_code=404)
        if _wants_json(request):
            return JSONResponse({"ok": True, "is_active": updated.is_active})
        return RedirectResponse("/sources", status_code=302)

    @app.post("/sources/{source_id}/delete")
    def delete_source_route(source_id: int) -> RedirectResponse:
        source = get_source_by_id(conn, source_id)
        if source:
            delete_source(conn, source.id)
        resp = RedirectResponse("/sources", status_code=302)
        if source:
            _set_flash(resp, "info", f"Removed source: {source.name or source.url}")
        return resp

    return app
