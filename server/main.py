"""
FileDost AI backend API server.
FastAPI-based, high-throughput microservice for document manipulation and AI intelligence.

Security settings (environment variables; guards.py and sandbox.py list their own):
  ULTRAPDF_API_DOCS        "1" serves the interactive API docs at /docs (off by default)
  ULTRAPDF_ALLOWED_HOSTS   comma-separated host names to answer for, e.g. "example.com,www.example.com"
                           (127.0.0.1 and localhost are always allowed, for the health check)
  ULTRAPDF_HTTPS           "1" once the site is served over HTTPS: adds HSTS and upgrades insecure requests
  ULTRAPDF_CORS_ORIGINS    comma-separated other sites allowed to call the API from a browser (none by default)
"""

import html
import io
import json
import logging
import mimetypes
import sys
import os
import re
from typing import List, Optional

sys.path.insert(0, os.path.dirname(__file__))

from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import Response, JSONResponse, FileResponse, HTMLResponse, PlainTextResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.concurrency import run_in_threadpool

from pdf_engine import PDFEngine, ToolUnavailableError, MAX_PAGE_LIST
from guards import UploadLimitMiddleware, RateLimitMiddleware
import feedback
import converters
import image_ocr
import bg_remove
import sandbox
from guides import GUIDES, guide_html
import og_image
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.exception_handlers import http_exception_handler

log = logging.getLogger("ultrapdf")

# Windows can map .js/.mjs to text/plain, which browsers refuse to run as modules or workers.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/wasm", ".wasm")  # the HEIC, archive and video engines


def _env_list(name: str) -> List[str]:
    return [v.strip() for v in os.environ.get(name, "").split(",") if v.strip()]


_API_DOCS = os.environ.get("ULTRAPDF_API_DOCS") == "1"
_HTTPS = os.environ.get("ULTRAPDF_HTTPS") == "1"

app = FastAPI(
    title="FileDost AI API",
    description="Next-Generation Document Processing and Intelligence Platform",
    version="2.0.0",
    docs_url="/docs" if _API_DOCS else None,
    redoc_url="/redoc" if _API_DOCS else None,
    openapi_url="/openapi.json" if _API_DOCS else None,
)


@app.on_event("startup")
def warm_up_office() -> None:
    # Prepares LibreOffice in the background so the first Word/PowerPoint conversion is quick.
    import threading
    threading.Thread(target=converters.warm_up_office, daemon=True).start()


# What the browser may load and run on our pages. Scripts come only from this site (inline
# ones are still allowed because index.html uses onclick attributes; WebAssembly because
# pdf.js, libarchive and ffmpeg use it); no plugins, no other site may frame the page, and
# forms can only post back here.
_CSP = "; ".join([
    "default-src 'self'",
    # static.cloudflareinsights.com: Cloudflare Web Analytics (no cookies), added by Cloudflare.
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",  # fonts are self-hosted in static/fonts
    "img-src 'self' data: blob:",
    "media-src 'self' blob: mediastream:",
    "connect-src 'self' blob: data: https://cloudflareinsights.com",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
] + (["upgrade-insecure-requests"] if _HTTPS else []))

_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
}


_asset_version = None


def _current_asset_version() -> str:
    """The ?v= that index.html uses for this release (read once). Only files asked for with exactly
    this version are cached for a year: a stale ?v= written by hand somewhere must not get stuck."""
    global _asset_version
    if _asset_version is None:
        try:
            with open(os.path.join(STATIC_DIR, "index.html"), encoding="utf-8") as f:
                m = re.search(r"\?v=(\d+)", f.read())
            _asset_version = m.group(1) if m else ""
        except OSError:
            _asset_version = ""
    return _asset_version


@app.middleware("http")
async def canonical_address(request: Request, call_next):
    """One address per page, so Google doesn't split a page between copies: www.<site> and
    /page/ (trailing slash) get a permanent (301) redirect to the site_url address.
    Starlette's own slash redirect is a temporary 307 to http://, which Google reports as
    "Page with redirect" and has to follow twice through Cloudflare."""
    if request.method in ("GET", "HEAD"):
        site = _site_url()
        path = request.url.path
        host = (request.headers.get("host") or "").split(":")[0].lower()
        target = None
        if site and host and host == "www." + site.split("://", 1)[1].split("/")[0].lower():
            target = path
        if len(path) > 1 and path.endswith("/") and not path.startswith(("/api/", "/static/")):
            target = path.rstrip("/") or "/"
        if target is not None:
            q = request.url.query
            return RedirectResponse((site or "") + target + ("?" + q if q else ""), status_code=301)
    return await call_next(request)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    for name, value in _SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    if _HTTPS:
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    if request.url.path.startswith("/api/"):
        # Processed documents must never sit in a browser, proxy or CDN cache.
        response.headers.setdefault("Cache-Control", "no-store")
    else:
        response.headers.setdefault("Content-Security-Policy", _CSP)
        if request.method == "GET":
            if (request.url.path.startswith("/static/") and response.status_code == 200 and _current_asset_version()
                    and request.query_params.get("v") == _current_asset_version()):
                # Versioned files (?v=N) never change under the same address: each update bumps N.
                response.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
            else:
                # Everything else must be re-checked every time (a cheap 304 when nothing changed),
                # so an update never mixes old and new files.
                response.headers.setdefault("Cache-Control", "no-cache")
    return response


app.add_middleware(RateLimitMiddleware)
app.add_middleware(UploadLimitMiddleware)
if _env_list("ULTRAPDF_CORS_ORIGINS"):
    # Same-site calls need no CORS at all; other sites may call the API only when listed.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_env_list("ULTRAPDF_CORS_ORIGINS"),
        allow_credentials=False,
        allow_methods=["GET", "POST"],
        allow_headers=["*"],
    )
if _env_list("ULTRAPDF_ALLOWED_HOSTS"):
    # Loopback names stay allowed so the container's own health check keeps working.
    _hosts = _env_list("ULTRAPDF_ALLOWED_HOSTS")
    _hosts += [h for h in ("127.0.0.1", "localhost") if h not in _hosts]
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=_hosts)


@app.get("/api/health")
async def health_check():
    return {
        "status": "healthy",
        "service": "FileDost AI engine",
        "version": "2.0.0",
        "capabilities": [
            "browser_side_organize_tools",
            "in_memory_processing",
            "true_redaction",
            "chained_batch_pipeline",
        ],
        "ocr_available": PDFEngine.ocr_available(),
    }


MAX_FILES_PER_REQUEST = 200

# Library errors that mean "this upload isn't a usable file", not "the server is broken".
_BAD_FILE_ERRORS = {"FileDataError", "PdfReadError", "PdfStreamError", "EmptyFileError", "DependencyError",
                    "UnidentifiedImageError", "DecompressionBombError", "DecompressionBombWarning", "BadZipFile"}


async def _run(label: str, fn, *args):
    """Runs a job in the sandbox (own process, time and memory caps) off the event loop and
    turns its errors into clear HTTP errors. Unexpected errors are logged in full but never
    shown to the user, since their text can reveal paths and library internals."""
    try:
        return await run_in_threadpool(sandbox.run_job, fn, *args)
    except HTTPException:
        raise
    except ToolUnavailableError as e:
        raise HTTPException(status_code=503, detail=str(e))
    except sandbox.ServerBusyError as e:
        raise HTTPException(status_code=503, detail=str(e), headers={"Retry-After": "60"})
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)[:500])
    except Exception as e:
        if type(e).__name__ in _BAD_FILE_ERRORS:
            raise HTTPException(status_code=400, detail="This file is damaged or isn't the right type for this tool.")
        log.exception("%s failed", label)
        raise HTTPException(status_code=500, detail=f"{label} failed. The file may be damaged or unusual; "
                                                    "if it keeps happening, please report it.")


async def _read_all(files: List[UploadFile]) -> List[bytes]:
    if len(files) > MAX_FILES_PER_REQUEST:
        raise HTTPException(status_code=400, detail=f"Too many files at once (the limit is {MAX_FILES_PER_REQUEST}).")
    return [await f.read() for f in files]


def _pdf(data: bytes, filename: str, **headers) -> Response:
    return Response(content=data, media_type="application/pdf",
                    headers={"Content-Disposition": f"attachment; filename={filename}", **headers})


def _pages(text: Optional[str]) -> List[int]:
    nums = [int(p.strip()) for p in (text or "").split(",") if p.strip().isdigit()]
    if len(nums) > MAX_PAGE_LIST:
        raise HTTPException(status_code=400, detail="The page list is too long.")
    return nums


@app.post("/api/merge")
async def merge_pdfs(files: List[UploadFile] = File(...)):
    if len(files) < 2:
        raise HTTPException(status_code=400, detail="At least two PDF files are required for merging.")
    return _pdf(await _run("Merge", PDFEngine.merge, await _read_all(files)), "merged_ultra.pdf")


@app.post("/api/split")
async def split_pdf(
    file: UploadFile = File(...),
    page_ranges: str = Form("all", max_length=2000)
):
    result = await _run("Split", PDFEngine.split, await file.read(), page_ranges)
    if page_ranges.strip().lower() == "all":
        return Response(content=result, media_type="application/zip",
                        headers={"Content-Disposition": "attachment; filename=split_pages.zip"})
    return _pdf(result, "extracted_pages.pdf")


@app.post("/api/reorder")
async def reorder_pdf(
    file: UploadFile = File(...),
    order: str = Form(...)
):
    page_order = _pages(order)
    if not page_order:
        raise HTTPException(status_code=400, detail="Valid comma-separated page order required (e.g. '3,1,2').")
    return _pdf(await _run("Reorder", PDFEngine.reorder, await file.read(), page_order), "reordered_doc.pdf")


@app.post("/api/rotate")
async def rotate_pdf(
    file: UploadFile = File(...),
    angle: int = Form(90),
    pages: Optional[str] = Form(None)
):
    if angle % 90:
        raise HTTPException(status_code=400, detail="Angle must be a multiple of 90.")
    page_nums = _pages(pages) if pages else None
    return _pdf(await _run("Rotate", PDFEngine.rotate, await file.read(), angle, page_nums), "rotated_doc.pdf")


@app.post("/api/compress")
async def compress_pdf(
    file: UploadFile = File(...),
    level: str = Form("medium")
):
    return _pdf(await _run("Compression", PDFEngine.compress, await file.read(), level), "compressed_doc.pdf")


@app.post("/api/compress-to-size")
async def compress_pdf_to_size(file: UploadFile = File(...), target: int = Form(..., ge=1024)):
    data, level, fits = await _run("Compression", PDFEngine.compress_to_size, await file.read(), target)
    return _pdf(data, "compressed_doc.pdf", **{"X-Compress-Level": level, "X-Fits": "1" if fits else "0"})


@app.post("/api/watermark")
async def watermark_pdf(
    file: UploadFile = File(...),
    text: str = Form("CONFIDENTIAL", max_length=500),
    opacity: float = Form(0.3, ge=0, le=1),
    angle: float = Form(45.0, ge=-360, le=360),
    font_size: int = Form(38, ge=4, le=400)
):
    result = await _run("Watermark", PDFEngine.watermark, await file.read(), text, opacity, angle, font_size)
    return _pdf(result, "watermarked_doc.pdf")


@app.post("/api/page-numbers")
async def page_numbers_pdf(
    file: UploadFile = File(...),
    format_pattern: str = Form("Page {n} of {total}", max_length=200),
    position: str = Form("bottom-center", max_length=40),
    font_size: int = Form(10, ge=4, le=200)
):
    result = await _run("Adding page numbers", PDFEngine.add_page_numbers, await file.read(), format_pattern, position, font_size)
    return _pdf(result, "numbered_doc.pdf")


@app.post("/api/protect")
async def protect_pdf(
    file: UploadFile = File(...),
    password: str = Form(..., max_length=256)
):
    if not password:
        raise HTTPException(status_code=400, detail="Password cannot be empty.")
    return _pdf(await _run("Protection", PDFEngine.protect, await file.read(), password), "protected_doc.pdf")


@app.post("/api/unlock")
async def unlock_pdf(
    file: UploadFile = File(...),
    password: str = Form(..., max_length=256)
):
    try:
        result = await _run("Unlock", PDFEngine.unlock, await file.read(), password)
    except HTTPException as e:
        if e.status_code == 400:  # wrong password
            raise HTTPException(status_code=403, detail=e.detail)
        raise
    return _pdf(result, "unlocked_doc.pdf")


@app.post("/api/img-to-pdf")
async def images_to_pdf(files: List[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="At least one image file required.")
    datas = await _read_all(files)
    img_tuples = [(f.filename, d) for f, d in zip(files, datas)]
    return _pdf(await _run("Image conversion", PDFEngine.images_to_pdf, img_tuples), "converted_images.pdf")


@app.post("/api/pdf-to-text")
async def pdf_to_text(file: UploadFile = File(...)):
    return JSONResponse(content=await _run("Text extraction", PDFEngine.extract_text_and_markdown, await file.read()))


DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"


def _stem(filename: Optional[str], default: str = "document") -> str:
    base = os.path.splitext(os.path.basename(filename or ""))[0]
    base = "".join(c for c in base if c.isalnum() or c in " ._-").strip()[:80]
    return base or default


def _download(data: bytes, filename: str, media_type: str, **headers) -> Response:
    from urllib.parse import quote
    disposition = f"attachment; filename=\"{filename.encode('ascii', 'replace').decode()}\"; filename*=UTF-8''{quote(filename)}"
    return Response(content=data, media_type=media_type, headers={"Content-Disposition": disposition, **headers})


def _pdf_to_docx_any(pdf_data: bytes) -> bytes:
    """Layout-preserving conversion when pdf2docx is installed and copes, plain text otherwise."""
    try:
        return converters.pdf_to_docx(pdf_data)
    except ValueError:
        raise
    except Exception:
        return PDFEngine.to_docx(pdf_data)


@app.post("/api/pdf-to-docx")
async def pdf_to_docx(file: UploadFile = File(...)):
    docx_data = await _run("Word conversion", _pdf_to_docx_any, await file.read())
    return _download(docx_data, f"{_stem(file.filename)}.docx", DOCX_MIME)


TEXT_FORMATS = {".md": "markdown", ".markdown": "markdown", ".html": "html", ".htm": "html", ".csv": "csv", ".txt": "text"}
OFFICE_FORMATS = {".doc", ".docx", ".odt", ".rtf", ".xls", ".xlsx", ".ods", ".ppt", ".pptx", ".odp"}


def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16", "cp1252"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


@app.post("/api/to-pdf")
async def convert_to_pdf(file: UploadFile = File(...)):
    """Word, Excel, PowerPoint, OpenDocument, Markdown, HTML, CSV or text to PDF."""
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="The file is empty.")
    ext = os.path.splitext(file.filename or "")[1].lower()
    kind = TEXT_FORMATS.get(ext)
    if kind == "markdown":
        pdf = await _run("Conversion", converters.markdown_to_pdf, _decode(data))
    elif kind == "html":
        pdf = await _run("Conversion", converters.html_to_pdf, _decode(data))
    elif kind == "csv":
        pdf = await _run("Conversion", converters.csv_to_pdf, data)
    elif kind == "text":
        pdf = await _run("Conversion", converters.text_to_pdf, _decode(data))
    elif ext in OFFICE_FORMATS:
        pdf = await _run("Conversion", converters.office_to_pdf, data, file.filename or f"file{ext}")
    else:
        raise HTTPException(status_code=400, detail="This file type can't be converted to PDF yet.")
    return _download(pdf, f"{_stem(file.filename)}.pdf", "application/pdf")


@app.post("/api/pdf-to-excel")
async def pdf_to_excel(file: UploadFile = File(...)):
    data = await _run("Excel conversion", converters.pdf_to_excel, await file.read())
    return _download(data, f"{_stem(file.filename)}.xlsx", XLSX_MIME)


@app.post("/api/pdf-to-powerpoint")
async def pdf_to_powerpoint(file: UploadFile = File(...)):
    data = await _run("PowerPoint conversion", converters.pdf_to_pptx, await file.read())
    return _download(data, f"{_stem(file.filename)}.pptx", PPTX_MIME)


@app.post("/api/pdf-to-pdfa")
async def pdf_to_pdfa(file: UploadFile = File(...)):
    data = await _run("PDF/A conversion", converters.pdf_to_pdfa, await file.read())
    return _download(data, f"{_stem(file.filename)}_pdfa.pdf", "application/pdf")


def _header_safe(text: str, limit: int = 900) -> str:
    """Text from inside a file, made safe to send as an HTTP header (no line breaks, ASCII only)."""
    return "".join(c if 32 <= ord(c) < 127 else " " for c in text)[:limit]


@app.post("/api/repair")
async def repair(file: UploadFile = File(...)):
    result = await _run("Repair", converters.repair_pdf, await file.read())
    report = _header_safe("; ".join(result.get("report") or []))
    return _download(result["bytes"], f"{_stem(file.filename)}_repaired.pdf", "application/pdf",
                     **{"X-Repair-Report": report})


@app.post("/api/privacy-scan")
async def privacy_scan(file: UploadFile = File(...)):
    return JSONResponse(await _run("Privacy scan", converters.privacy_scan, await file.read()))


@app.post("/api/strip-private")
async def strip_private(file: UploadFile = File(...)):
    data = await _run("Cleaning", converters.strip_private_data, await file.read())
    return _download(data, f"{_stem(file.filename)}_clean.pdf", "application/pdf")


@app.post("/api/redact")
async def redact_pdf(
    file: UploadFile = File(...),
    keywords: Optional[str] = Form(None, max_length=20000),
    redact_emails: bool = Form(False),
    redact_phones: bool = Form(False)
):
    kw_list = [k.strip() for k in keywords.split(",") if k.strip()][:500] if keywords else []
    result, count = await _run("Redaction", PDFEngine.redact, await file.read(), kw_list, redact_emails, redact_phones)
    return _pdf(result, "redacted_document.pdf", **{"X-Redacted-Count": str(count)})


@app.post("/api/ai-analyze")
async def ai_analyze_pdf(file: UploadFile = File(...)):
    return JSONResponse(content=await _run("Analysis", PDFEngine.analyze_ai, await file.read()))


@app.post("/api/feedback")
async def send_feedback(
    kind: str = Form(..., max_length=20),
    tool: str = Form("", max_length=60),
    rating: Optional[int] = Form(None),
    comment: str = Form("", max_length=5000),
    contact: str = Form("", max_length=300),
):
    if tool and tool not in TOOL_PAGES:
        raise HTTPException(status_code=400, detail="Unknown tool.")
    try:
        feedback.record(kind, tool=tool, rating=rating, comment=comment, contact=contact)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True}


@app.get("/api/ratings")
async def get_ratings():
    return JSONResponse(feedback.ratings(), headers={"Cache-Control": "no-cache"})


@app.post("/api/pipeline")
async def run_pipeline(
    file: UploadFile = File(...),
    recipe_json: str = Form(..., max_length=50000)
):
    try:
        steps = json.loads(recipe_json)
    except ValueError:
        raise HTTPException(status_code=400, detail="The recipe is not valid JSON.")
    if not isinstance(steps, list):
        raise HTTPException(status_code=400, detail="Recipe must be a JSON array of step objects.")
    return _pdf(await _run("Batch pipeline", PDFEngine.execute_pipeline, await file.read(), steps), "pipelined_output.pdf")


@app.post("/api/sign")
async def sign_pdf_endpoint(
    file: UploadFile = File(...),
    signature: UploadFile = File(...),
    page: int = Form(1),
    x: float = Form(100.0, ge=-20000, le=20000),
    y: float = Form(100.0, ge=-20000, le=20000),
    width: float = Form(150.0, gt=0, le=20000),
    height: float = Form(60.0, gt=0, le=20000)
):
    result = await _run("Signing", PDFEngine.sign, await file.read(), await signature.read(), page, x, y, width, height)
    return _pdf(result, "signed_document.pdf")


@app.post("/api/get-metadata")
async def get_metadata_endpoint(file: UploadFile = File(...)):
    return JSONResponse(content=await _run("Reading metadata", PDFEngine.get_metadata, await file.read()))


@app.post("/api/metadata")
async def edit_metadata_endpoint(
    file: UploadFile = File(...),
    title: Optional[str] = Form("", max_length=2000),
    author: Optional[str] = Form("", max_length=2000),
    subject: Optional[str] = Form("", max_length=2000),
    keywords: Optional[str] = Form("", max_length=5000)
):
    result = await _run("Updating metadata", PDFEngine.edit_metadata, await file.read(), title, author, subject, keywords)
    return _pdf(result, "updated_metadata.pdf")


@app.post("/api/flatten")
async def flatten_pdf_endpoint(file: UploadFile = File(...)):
    return _pdf(await _run("Flattening", PDFEngine.flatten, await file.read()), "flattened_document.pdf")


@app.post("/api/compare")
async def compare_pdfs_endpoint(
    file1: UploadFile = File(...),
    file2: UploadFile = File(...)
):
    return JSONResponse(content=await _run("Comparison", PDFEngine.compare, await file1.read(), await file2.read()))


@app.post("/api/ocr")
async def ocr_pdf_endpoint(
    file: UploadFile = File(...),
    language: str = Form("eng", max_length=60),
    force: bool = Form(False)
):
    result = await _run("OCR processing", PDFEngine.ocr_searchable, await file.read(), language, force)
    return _pdf(result, "searchable_ocr_document.pdf")

async def _images(files: List[UploadFile]):
    if not files:
        raise HTTPException(status_code=400, detail="Add at least one picture.")
    if len(files) > image_ocr.MAX_IMAGES:
        raise HTTPException(status_code=400, detail=f"Up to {image_ocr.MAX_IMAGES} pictures at a time, please.")
    return [(f.filename or "picture", d) for f, d in zip(files, await _read_all(files))]


@app.post("/api/image-to-text")
async def image_to_text(files: List[UploadFile] = File(...), language: str = Form("eng", max_length=60)):
    images = await _images(files)
    return JSONResponse(content=await _run("Reading text", image_ocr.images_to_text, images, language))


@app.post("/api/image-to-word")
async def image_to_word(files: List[UploadFile] = File(...), language: str = Form("eng", max_length=60)):
    images = await _images(files)
    data = await _run("Word conversion", image_ocr.images_to_docx, images, language)
    name = _stem(files[0].filename, "picture") if len(files) == 1 else "pictures"
    return _download(data, f"{name}.docx", DOCX_MIME)


@app.post("/api/remove-background")
async def remove_background(file: UploadFile = File(...)):
    """The subject mask of one photo (1024×1024 greyscale PNG); the browser makes the cut-out."""
    data = (await _read_all([file]))[0]
    return Response(content=await _run("Background removal", bg_remove.mask_png, data), media_type="image/png")


ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # repo root (server/ lives inside it)
STATIC_DIR = os.path.join(ROOT_DIR, "static")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

# One page per tool so each can be found and bookmarked (/merge-pdf, /compress-pdf, ...).
# Keep in sync with the slugs in static/tools.js (a test checks this).
TOOL_PAGES = {
    "convert-image": ("Image Converter: PNG, JPG, WebP, AVIF, PDF", "Convert images between PNG, JPG, WebP, AVIF, BMP, ICO and PDF free, right in your browser. Nothing is uploaded."),
    "resize-image": ("Exam Photo & Signature Resizer", "Crop and resize photos and signatures to exact pixels, KB and DPI for JEE, NEET, SSC and UPSC forms. Free and private."),
    "compress-file": ("Compress Any File", "Reduce the size of photos, PDFs, Word, Excel, PowerPoint and any other file, with an optional target size in KB."),
    "word-to-pdf": ("Word (DOC) to PDF", "Convert Word documents (DOC, DOCX, ODT, RTF) to PDF free, with layout kept. Files are never stored."),
    "excel-to-pdf": ("Excel (XLS) to PDF", "Convert Excel spreadsheets (XLS, XLSX, ODS) to PDF free. Files are never stored."),
    "powerpoint-to-pdf": ("PowerPoint (PPT) to PDF", "Convert PowerPoint slides (PPT, PPTX, ODP) to PDF free. Files are never stored."),
    "markdown-to-pdf": ("Markdown to PDF", "Turn Markdown, HTML, CSV or text files into clean, readable PDFs. Free, files are never stored."),
    "pdf-to-excel": ("PDF to Excel (XLS)", "Pull tables out of a PDF into an Excel spreadsheet with real numbers. Free, files are never stored."),
    "pdf-to-powerpoint": ("PDF to PowerPoint (PPT)", "Turn PDF pages into PowerPoint slides with the text in the notes. Free, files are never stored."),
    "pdf-to-pdfa": ("PDF to PDF/A", "Convert a PDF to PDF/A for long-term archiving. Free, files are never stored."),
    "repair-pdf": ("Repair PDF", "Fix damaged or corrupted PDF files that won't open. Free, files are never stored."),
    "privacy-check-pdf": ("PDF Privacy Check", "Find hidden personal data in a PDF: author names, edit history, emails, phone numbers, attachments and scripts, and remove it in one click."),
    "crop-pdf": ("Crop PDF", "Crop PDF pages by dragging a box, or trim white margins in one click. Free, runs in your browser."),
    "resize-pdf": ("Resize PDF", "Change PDF page size to A4, Letter, A3, A5 or Legal, scaled to fit. Free, runs in your browser."),
    "header-footer-pdf": ("Add Headers and Footers to PDF", "Add headers, footers, dates and page numbers to a PDF. Free, runs in your browser."),
    "invert-pdf-colors": ("Dark Mode PDF", "Invert PDF colours for night reading while keeping text searchable. Free, runs in your browser."),
    "compare-pdf": ("Compare PDF", "Compare two PDFs and see added and removed text side by side, plus visual differences. Free and private."),
    "summarize-pdf": ("Summarize PDF", "Summarize a PDF into key points with on-device AI. Free, private, nothing is uploaded."),
    "translate-pdf": ("Translate PDF", "Translate PDF text into 25 languages with on-device AI. Free and private."),
    "pdf-to-audio": ("PDF to Audio", "Listen to a PDF read aloud with your device's voices. Free, runs in your browser."),
    "edit-pdf": ("Edit PDF", "Edit PDF text and add text, images, shapes, highlights and drawings. Free, runs in your browser, files are never uploaded."),
    "scan-to-pdf": ("Scan to PDF", "Scan paper documents to PDF with your phone or webcam: straighten, crop and clean up pages. Free and private."),
    "merge-pdf": ("Merge PDF", "Combine PDF files into one, free. Drag pages to reorder. Runs in your browser, files are never uploaded."),
    "split-pdf": ("Split PDF", "Extract pages from a PDF or save every page as its own file. Free, runs in your browser."),
    "organize-pdf": ("Organize PDF", "Reorder, rotate and delete PDF pages visually. Free, runs in your browser."),
    "remove-pages": ("Remove PDF Pages", "Delete pages from a PDF in a click. Free, runs in your browser."),
    "rotate-pdf": ("Rotate PDF", "Rotate single PDF pages or the whole document. Free, runs in your browser."),
    "compress-pdf": ("Compress PDF", "Make PDFs smaller by downsampling images, with three quality levels. Free, files never stored."),
    "jpg-to-pdf": ("JPG to PDF", "Turn JPG, PNG, WebP and GIF images into a PDF. Free, runs in your browser."),
    "pdf-to-jpg": ("PDF to JPG", "Save PDF pages as JPG or PNG images. Free, runs in your browser."),
    "pdf-to-text": ("PDF to Text", "Extract PDF text as Markdown. Free, runs in your browser."),
    "pdf-to-word": ("PDF to Word (DOC)", "Convert PDF text to an editable Word document. Free, files never stored."),
    "ocr-pdf": ("OCR PDF", "Make scanned PDFs searchable with Tesseract OCR. Free, files never stored."),
    "sign-pdf": ("Sign PDF", "Draw, type or upload a signature and place it on a PDF. Free, runs in your browser."),
    "protect-pdf": ("Protect PDF", "Add a password to a PDF with AES-256 encryption. Free, files never stored."),
    "unlock-pdf": ("Unlock PDF", "Remove a known password from a PDF. Free, files never stored."),
    "redact-pdf": ("Redact PDF", "Permanently remove emails, phone numbers and words from a PDF, not just cover them. Free."),
    "flatten-pdf": ("Flatten PDF", "Burn form fields and annotations into a PDF so they can't be edited. Free."),
    "watermark-pdf": ("Watermark PDF", "Stamp text across every page of a PDF. Free, runs in your browser."),
    "add-page-numbers": ("Add Page Numbers to PDF", "Number PDF pages in any corner. Free, runs in your browser."),
    "edit-pdf-metadata": ("Edit PDF Metadata", "Change a PDF's title, author, subject and keywords. Free, runs in your browser."),
    "pdf-insights": ("PDF Word Count and Insights", "Word count, reading time and key topics of a PDF. Free."),
    "exam-form-kit": ("Exam & Govt Form Kit", "Get every photo, signature, thumb impression and certificate for JEE, NEET, CUET, SSC, UPSC, passport, scholarship or bank KYC forms at the exact pixel size, KB range and format. Free, private, works on your phone."),
    "heic-to-jpg": ("HEIC to JPG", "Convert iPhone HEIC and HEIF photos to JPG or PNG in your browser, many at once. Free, nothing uploaded."),
    "compress-pdf-to-size": ("Compress PDF to Exact Size (100 KB, 200 KB, 1 MB)", "Get a PDF under the size a form or portal asks for: 100 KB, 200 KB, 1 MB or any limit. Text stays sharp when possible; says plainly if it can't fit."),
    "extract-images": ("Extract Images from PDF", "Save every picture inside a PDF at its original quality as a ZIP. JPEGs are saved unchanged, other images as PNG. Runs in your browser."),
    "n-up-pdf": ("Pages per Sheet (N-up PDF)", "Print 2, 4, 6 or 9 PDF pages on one A4 or Letter sheet to save paper on notes and question papers. Free, runs in your browser."),
    "booklet-pdf": ("Booklet Maker: Print a PDF as a Booklet", "Reorder a PDF for fold-and-staple booklet printing: double-sided, flip on short edge. Blank pages are added for you. Runs in your browser."),
    "pdf-bookmarks": ("Add Bookmarks & Table of Contents to PDF", "Add a clickable contents page and bookmarks to a PDF. Type your chapters or find headings automatically. Free, runs in your browser."),
    "split-by-bookmarks": ("Split PDF by Chapters (Bookmarks)", "Split a big PDF into one file per chapter using its bookmarks, with a page-range preview. Free, runs in your browser."),
    "fill-pdf-form": ("Fill PDF Form", "Type into the boxes of a fillable PDF form, tick check boxes, pick options and save. Lock the answers if you like."),
    "remove-exif": ("Remove Photo Location & EXIF Data", "See and remove the GPS location, phone model, date and other hidden data in photos. Free, private, the picture is not changed."),
    "blur-face": ("Blur Faces & Text in Photos", "Blur, pixelate or black out faces, number plates and text in a photo. Faces are found for you. Free, runs on your device."),
    "watermark-image": ("Watermark Images", "Add a text or logo watermark to many photos at once, in a corner or tiled across. Free and private."),
    "video-to-gif": ("Video to GIF (MP4 to GIF)", "Turn part of a video into a GIF. Choose start, length, size and smoothness. Free, runs on your device."),
    "compress-gif": ("Compress GIF", "Make animated GIFs smaller for WhatsApp, Discord and email. Free, runs on your device, nothing is uploaded."),
    "resize-video-for-reels": ("Resize Video for Reels & Shorts (9:16)", "Fit any video into 9:16 for Reels, Shorts and Status, or 1:1 and 4:5, with a blurred background or bars. Free and private."),
    "change-video-speed": ("Change Video or Audio Speed", "Speed up or slow down videos, songs and voice notes from 0.25x to 4x, with natural-sounding voices. Free, runs on your device."),
    "volume-booster": ("Volume Booster", "Make quiet videos, songs and voice notes louder without crackling. Free, runs on your device, nothing is uploaded."),
    "audio-joiner": ("Audio Joiner", "Join MP3s, voice notes and audio clips into one MP3, with optional crossfade. Free, runs on your device."),
    "diff-checker": ("Diff Checker: Compare Two Texts", "Compare two texts or code files and see what was added, removed and changed, side by side. Free and private."),
    "image-to-text": ("Image to Text Converter", "Copy text from a photo, screenshot or scanned page free with OCR. Works with Hindi, Marathi, Tamil and other Indian languages. Files are never stored."),
    "jpg-to-word": ("JPG to Word Converter", "Convert a photo or scan (JPG, PNG) into an editable Word document free with OCR. Paragraphs are kept. Files are never stored."),
    "image-upscaler": ("Image Upscaler", "Make small or blurry photos 2x or 4x bigger and sharper with free on-device AI. Nothing is uploaded."),
    "screen-recorder": ("Screen Recorder with Webcam & Face Filters", "Record your screen, a window or a tab with your camera in a movable bubble, or just your camera. Smooth skin, brighten, background blur and MP4 download. No sign-up, no watermark, nothing uploaded."),
    "signature-maker": ("Signature Maker", "Draw or type your signature, or clean up a photo of one, and download a transparent PNG for forms and documents. Free and private."),
    "remove-background": ("Background Remover", "Remove the background from a photo free: save it see-through (PNG), on white or on any colour for passport and exam photos. Nothing to install or download, and photos are never stored."),
    "qr-code": ("QR Code Maker & Reader", "Make a QR code for a link, text, Wi-Fi, UPI payment or contact card, or read a QR code from a photo, PDF or your camera."),
    "zip-tools": ("ZIP Maker & Opener", "Pack any files into one ZIP, or open a ZIP, RAR, 7z or TAR to see what's inside and take out the files you need."),
    "compress-video": ("Compress Video", "Shrink a video to fit WhatsApp (16 MB), email (25 MB) or any size. Runs in your browser, nothing uploaded. Free."),
    "video-to-mp3": ("Video to MP3", "Save the sound from any video as an MP3, or convert M4A and WAV to MP3. Private, in your browser. Free."),
    "trim-media": ("Trim Audio or Video", "Cut the start and end off a video or audio file with a preview and sliders. Private, in your browser. Free."),
    "video-converter": ("Video Converter: MOV, MKV, AVI to MP4", "Convert MOV, MKV, AVI, WebM, 3GP and other videos to MP4, or MP4 to WebM, MOV and AVI. Free, private, runs in your browser."),
    "audio-converter": ("Audio Converter: MP3, WAV, M4A, OGG", "Convert audio between MP3, WAV, M4A, OGG, FLAC and Opus, many files at once. Free, private, runs in your browser."),
    "merge-videos": ("Merge Videos", "Join several videos into one MP4 in the order you choose. Different sizes and phones are fine. Free, runs in your browser."),
    "mute-video": ("Mute Video: Remove Audio", "Remove the sound from a video in seconds with no loss in picture quality. Free, private, nothing is uploaded."),
    "rotate-video": ("Rotate Video", "Turn a sideways or upside-down video the right way, or mirror it. Free, private, runs in your browser."),
    "crop-video": ("Crop Video", "Cut off black bars, a corner logo or the edges of a video, or make it square or 9:16. Free, private, runs in your browser."),
    "rotate-image": ("Rotate & Flip Image", "Rotate photos left, right or 180 degrees, or mirror them, many at once. Free, nothing is uploaded."),
    "barcode-generator": ("Barcode Generator", "Make barcodes free: Code 128, EAN-13, UPC-A, Code 39 and more. Download PNG or SVG, one or hundreds at once."),
    "my-recipes": ("My Recipes: Run Several Tools in One Click", "Save a chain of tools like OCR, Compress and Page Numbers as a recipe and run it on any file in one click. Kept in your browser only."),
}

def _load_brand() -> dict:
    """The app's name and contact details, from brand.json (one place to rename the app)."""
    brand = {"name": "FileDost AI", "logo_main": "FileDost", "logo_accent": "AI", "tagline": "Free for everyone",
             "contact_email": "", "source_code_url": "", "site_url": ""}
    try:
        with open(os.path.join(ROOT_DIR, "brand.json"), encoding="utf-8") as f:
            brand.update({k: v for k, v in json.load(f).items() if not k.startswith("_")})
    except (OSError, ValueError):
        pass
    return brand


BRAND = _load_brand()
BRAND_NAME = BRAND["name"]
HOME_TITLE = f"{BRAND_NAME}: Free PDF, Image and File Tools That Keep Your Files Private"
# The HTML file is written with the default name; it is swapped for BRAND_NAME when served.
_DEFAULT_TITLE = "FileDost AI: Free PDF, Image and File Tools That Keep Your Files Private"


def _index_html() -> str:
    with open(os.path.join(STATIC_DIR, "index.html"), encoding="utf-8") as f:
        page = f.read()
    page = page.replace(_DEFAULT_TITLE, HOME_TITLE)
    page = page.replace("FileDost <strong>AI</strong>", f"{html.escape(BRAND['logo_main'])} <strong>{html.escape(BRAND['logo_accent'])}</strong>")
    page = page.replace("Free for everyone</span>", f"{html.escape(BRAND['tagline'])}</span>", 1)
    page = page.replace("FileDost AI", html.escape(BRAND_NAME))
    public = {k: v for k, v in BRAND.items()}
    script = "<script>window.BRAND = " + json.dumps(public).replace("<", "\\u003c") + ";</script>"
    return page.replace("<head>", "<head>\n  " + script, 1)


def _site_url() -> str:
    """brand.json's site_url (no trailing slash), or "" while it isn't set."""
    site = (BRAND.get("site_url") or "").strip().rstrip("/")
    return site if site.startswith(("https://", "http://")) and "REPLACE_ME" not in site else ""


def _base_url(request: Request) -> str:
    """The site's address for links in pages and the sitemap: brand.json's site_url when set,
    so a forged Host header can't put someone else's address into our pages."""
    return _site_url() or str(request.base_url).rstrip("/")


# Search-friendly pages for other names of a tool that people search for a lot. Each one is its
# own page in Google (own title, heading, canonical and sitemap entry) and opens the tool set up
# for that job (app.js LANDING_PRESETS). Other names in TOOL_ALIASES stay plain alternates.
LANDING_PAGES = {
    "png-to-jpg": ("convert-image", "PNG to JPG Converter", "Convert PNG images to JPG free, many at once, with a white background for see-through parts. Runs in your browser, nothing is uploaded."),
    "jpg-to-png": ("convert-image", "JPG to PNG Converter", "Convert JPG photos to PNG free, many at once, with no quality loss. Runs in your browser, nothing is uploaded."),
    "webp-to-jpg": ("convert-image", "WebP to JPG Converter", "Convert WebP images from websites and WhatsApp to JPG free, many at once. Runs in your browser, nothing is uploaded."),
    "pdf-to-png": ("convert-image", "PDF to PNG Converter", "Save every PDF page as a sharp PNG image, free. Choose the resolution. Runs in your browser, nothing is uploaded."),
    "png-to-pdf": ("jpg-to-pdf", "PNG to PDF Converter", "Turn PNG images and screenshots into one PDF free. Drag to reorder pages. Runs in your browser, nothing is uploaded."),
    "compress-image": ("compress-file", "Compress Image to KB (JPG, PNG)", "Reduce photo size to 20 KB, 50 KB, 100 KB or any limit for forms and WhatsApp, with the best quality that fits. Free."),
    "crop-image": ("resize-image", "Crop Image Online", "Crop a photo by dragging a box or to the exact pixels and KB a form asks for. Free, runs in your browser."),
    "compress-pdf-to-100kb": ("compress-pdf-to-size", "Compress PDF to 100 KB", "Make a PDF smaller than 100 KB for exam, job and government portals. Text stays sharp when possible. Free."),
    "compress-pdf-to-200kb": ("compress-pdf-to-size", "Compress PDF to 200 KB", "Make a PDF smaller than 200 KB for upload forms. Text stays sharp when possible and it says plainly if it can't fit. Free."),
    "compress-pdf-to-500kb": ("compress-pdf-to-size", "Compress PDF to 500 KB", "Make a PDF smaller than 500 KB for job, exam and bank portals, with the best quality that fits. Free, files are never stored."),
    "compress-pdf-to-1mb": ("compress-pdf-to-size", "Compress PDF to 1 MB", "Get a PDF under 1 MB for email and portals with the best quality that fits. Free, files are never stored."),
    "mp4-to-mp3": ("video-to-mp3", "MP4 to MP3 Converter", "Save the sound of an MP4 video as an MP3 free. Private: the video never leaves your device."),
    "mp4-to-gif": ("video-to-gif", "MP4 to GIF Converter", "Turn part of an MP4 video into an animated GIF. Choose start, length and size. Free, runs on your device."),
    "blur-image": ("blur-face", "Blur Image Online", "Blur part of a photo: faces, number plates, names or the whole background. Free, private, runs on your device."),
    "qr-code-scanner": ("qr-code", "QR Code Scanner Online", "Read a QR code from a photo, screenshot, PDF or your camera, free. Nothing is uploaded."),
    "upi-qr-code": ("qr-code", "UPI QR Code Generator", "Make a UPI QR code for your UPI ID with an optional amount, to print or share. Free, no sign-up."),
    "unzip-files": ("zip-tools", "Unzip Files Online (ZIP, RAR, 7z)", "Open a ZIP, RAR, 7z or TAR file in your browser and save only the files you need. Free and private."),
    "trim-video": ("trim-media", "Trim Video Online", "Cut the start and end off a video with a preview and sliders. Free, private, runs in your browser."),
    "mov-to-mp4": ("video-converter", "MOV to MP4 Converter", "Convert iPhone MOV videos to MP4 free, usually in seconds and with no quality loss. Runs in your browser, nothing is uploaded."),
    "mkv-to-mp4": ("video-converter", "MKV to MP4 Converter", "Convert MKV videos to MP4 free so they play on phones and TVs. Usually takes seconds. Runs in your browser."),
    "avi-to-mp4": ("video-converter", "AVI to MP4 Converter", "Convert AVI videos to MP4 free for phones, WhatsApp and YouTube. Runs in your browser, nothing is uploaded."),
    "mp3-to-wav": ("audio-converter", "MP3 to WAV Converter", "Convert MP3 to WAV free, many files at once. Runs in your browser, nothing is uploaded."),
    "wav-to-mp3": ("audio-converter", "WAV to MP3 Converter", "Convert WAV recordings to MP3 free, many files at once, in good, high or best quality. Runs in your browser."),
    "m4a-to-mp3": ("audio-converter", "M4A to MP3 Converter", "Convert M4A voice recordings and iPhone audio to MP3 free, many at once. Runs in your browser, nothing is uploaded."),
    "flip-image": ("rotate-image", "Flip Image Online", "Mirror a photo left to right or flip it upside down, many at once. Free, runs in your browser."),
    "cut-mp3": ("trim-media", "MP3 Cutter", "Cut a song or voice note to the part you want, for ringtones and status. Free, runs in your browser."),
}

LANDING_PAGES.update({slug: (g["tool"], g["name"], g["description"]) for slug, g in GUIDES.items()})

_HERO_TITLE_RE = re.compile(r'<h1 class="hero-title">.*?</h1>', re.S)
_HERO_SUB_RE = re.compile(r'<p class="hero-subtitle">.*?</p>', re.S)


def _site_updated() -> str:
    """Date of the last site update (index.html's file date) for the sitemap's <lastmod>."""
    import datetime
    try:
        ts = os.path.getmtime(os.path.join(STATIC_DIR, "index.html"))
    except OSError:
        return ""
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%d")


def _tool_directory() -> str:
    """Plain links to every tool, written into the page by the server so search engines find
    every page without running scripts."""
    e = html.escape
    links = [f'<a href="/{e(slug)}" data-slug="{e(slug)}">{e(name.split(":")[0].split(" (")[0])}</a>'
             for slug, (name, _d) in TOOL_PAGES.items()]
    links += [f'<a href="/{e(slug)}" data-slug="{e(slug)}">{e(name.split(" (")[0])}</a>'
              for slug, (_t, name, _d) in LANDING_PAGES.items()]
    return "<h4>All free tools</h4><div class=\"footer-dir-links\">" + "".join(links) + "</div>"


def _page(title: str, description: str, path: str, request: Request, heading: Optional[str] = None,
          tool_slug: Optional[str] = None, og: str = "home", status_code: int = 200) -> HTMLResponse:
    page = _index_html()
    page = page.replace(f"<title>{HOME_TITLE}</title>", f"<title>{html.escape(title)}</title>", 1)
    start = page.index('<meta name="description" content="')
    end = page.index('">', start) + 2
    canonical = _base_url(request) + path
    base = _base_url(request)
    e = html.escape
    # Site-name signals: Google shows og:site_name / WebSite JSON-LD as the name above results,
    # instead of the bare domain.
    meta = (
        f'<meta name="description" content="{e(description)}">\n'
        + (f'  <link rel="canonical" href="{e(canonical)}">\n' if status_code == 200 else
           '  <meta name="robots" content="noindex">\n')
        + f'  <meta name="application-name" content="{e(BRAND_NAME)}">\n'
        f'  <meta property="og:site_name" content="{e(BRAND_NAME)}">\n'
        f'  <meta property="og:type" content="website">\n'
        f'  <meta property="og:title" content="{e(title)}">\n'
        f'  <meta property="og:description" content="{e(description)}">\n'
        f'  <meta property="og:url" content="{e(canonical)}">\n'
        f'  <meta property="og:image" content="{e(base)}/og/{e(og)}.png?v={OG_VERSION}">\n'
        f'  <meta property="og:image:type" content="image/png">\n'
        f'  <meta property="og:image:width" content="{og_image.W}">\n'
        f'  <meta property="og:image:height" content="{og_image.H}">\n'
        f'  <meta property="og:image:alt" content="{e(heading or BRAND_NAME)}: {e(description)}">\n'
        f'  <meta name="twitter:card" content="summary_large_image">\n'
        f'  <meta name="twitter:image" content="{e(base)}/og/{e(og)}.png?v={OG_VERSION}">'
    )
    ld = []
    if path == "/":
        ld.append({"@context": "https://schema.org", "@type": "WebSite", "name": BRAND_NAME,
                   "alternateName": sorted({BRAND_NAME.replace(" ", ""), BRAND_NAME.replace(" ", "").lower() + ".com"} - {BRAND_NAME}),
                   "url": base + "/"})
    elif heading:
        if tool_slug:
            # A free web app: lets Google show the tool as an app with its price (free).
            ld.append({"@context": "https://schema.org", "@type": "WebApplication", "name": heading,
                       "description": description, "url": canonical, "applicationCategory": "UtilitiesApplication",
                       "operatingSystem": "Any (runs in the browser)", "isAccessibleForFree": True,
                       "offers": {"@type": "Offer", "price": "0", "priceCurrency": "INR"},
                       "publisher": {"@type": "Organization", "name": BRAND_NAME, "url": base + "/"}})
        ld.append({"@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": BRAND_NAME, "item": base + "/"},
            {"@type": "ListItem", "position": 2, "name": heading, "item": canonical}]})
    for item in ld:
        meta += '\n  <script type="application/ld+json">' + json.dumps(item).replace("<", "\\u003c") + "</script>"
    page = page[:start] + meta + page[end:]
    if heading:
        # The page's own heading and summary are in the HTML itself (not only drawn by scripts),
        # so every tool page reads as its own page to search engines. app.js puts the home
        # heading back when the visitor goes to the home page.
        tail = '<br><span class="gradient-text">Free online.</span>' if tool_slug else ""
        page = _HERO_TITLE_RE.sub(lambda m: f'<h1 class="hero-title hero-title-page">{e(heading)}{tail}</h1>', page, 1)
        page = _HERO_SUB_RE.sub(lambda m: f'<p class="hero-subtitle">{e(description)}</p>', page, 1)
        if tool_slug:
            page = page.replace('<h3 class="modal-title" id="mTitle">Tool Name</h3>',
                                f'<h2 class="modal-title" id="mTitle">{e(heading)}</h2>', 1)
            page = page.replace('<p class="modal-desc" id="mDesc">Description of action</p>',
                                f'<p class="modal-desc" id="mDesc">{e(description)}</p>', 1)
    guide = guide_html(path.lstrip("/"))
    if guide:
        page = page.replace("  <!-- Category Filter Bar -->", guide + "\n\n  <!-- Category Filter Bar -->", 1)
    page = page.replace('<nav class="footer-dir" id="footerDir" aria-label="All tools"></nav>',
                        f'<nav class="footer-dir" id="footerDir" aria-label="All tools">{_tool_directory()}</nav>', 1)
    return HTMLResponse(page, status_code=status_code)


@app.api_route("/", methods=["GET", "HEAD"], response_class=HTMLResponse)
async def serve_index(request: Request):
    return _page(HOME_TITLE, "Free PDF tools: merge, split, rotate, compress, OCR, redact, sign and more. "
                 "Most tools run in your browser, so the file stays on your computer.", "/", request)


@app.api_route("/sitemap.xml", methods=["GET", "HEAD"])
async def sitemap(request: Request):
    base = _base_url(request)
    urls = [f"{base}/"] + [f"{base}/{slug}" for slug in list(TOOL_PAGES) + list(LANDING_PAGES) + list(INFO_PAGES)]
    day = _site_updated()
    lastmod = f"<lastmod>{day}</lastmod>" if day else ""
    body = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    body += "".join(f"  <url><loc>{html.escape(u)}</loc>{lastmod}</url>\n" for u in urls) + "</urlset>\n"
    return Response(body, media_type="application/xml")


@app.api_route("/robots.txt", methods=["GET", "HEAD"], response_class=PlainTextResponse)
async def robots(request: Request):
    return f"User-agent: *\nDisallow: /api/\nSitemap: {_base_url(request)}/sitemap.xml\n"


@app.api_route("/favicon.ico", methods=["GET", "HEAD"])
async def favicon():
    # Browsers and Google ask for /favicon.ico whatever the page says; a PNG is fine for both.
    return FileResponse(os.path.join(STATIC_DIR, "icons", "favicon-32.png"), media_type="image/png",
                        headers={"Cache-Control": "public, max-age=604800"})


@app.get("/sw.js")
async def service_worker():
    # Served from the root so it can cache every page of the app.
    return FileResponse(os.path.join(STATIC_DIR, "sw.js"), media_type="text/javascript",
                        headers={"Cache-Control": "no-cache"})


# Other names people search for; they open the same tool (tools.js lists the same aliases).
TOOL_ALIASES = {
    "doc-to-pdf": "word-to-pdf", "docx-to-pdf": "word-to-pdf", "xls-to-pdf": "excel-to-pdf", "xlsx-to-pdf": "excel-to-pdf",
    "ppt-to-pdf": "powerpoint-to-pdf", "pptx-to-pdf": "powerpoint-to-pdf", "pdf-to-doc": "pdf-to-word", "pdf-to-docx": "pdf-to-word",
    "pdf-to-xls": "pdf-to-excel", "pdf-to-xlsx": "pdf-to-excel", "pdf-to-ppt": "pdf-to-powerpoint", "pdf-to-pptx": "pdf-to-powerpoint",
    "png-to-pdf": "jpg-to-pdf", "image-to-pdf": "jpg-to-pdf",
    "png-to-jpg": "convert-image", "jpg-to-png": "convert-image", "webp-to-jpg": "convert-image", "pdf-to-png": "convert-image",
    "crop-image": "resize-image", "image-cropper": "resize-image", "photo-resizer": "resize-image",
    "compress-image": "compress-file", "reduce-image-size": "compress-file",
    "heic-to-jpeg": "heic-to-jpg", "heif-to-jpg": "heic-to-jpg", "heic-to-png": "heic-to-jpg",
    "compress-pdf-to-100kb": "compress-pdf-to-size", "compress-pdf-to-200kb": "compress-pdf-to-size",
    "compress-pdf-to-500kb": "compress-pdf-to-size", "compress-pdf-to-1mb": "compress-pdf-to-size",
    "extract-images-from-pdf": "extract-images", "pdf-image-extractor": "extract-images",
    "pages-per-sheet": "n-up-pdf", "multiple-pages-per-sheet": "n-up-pdf",
    "pdf-booklet": "booklet-pdf", "booklet-maker": "booklet-pdf",
    "add-bookmarks-to-pdf": "pdf-bookmarks", "pdf-table-of-contents": "pdf-bookmarks",
    "split-pdf-by-chapters": "split-by-bookmarks", "split-by-chapters": "split-by-bookmarks",
    "qr-code-scanner": "qr-code", "upi-qr-code": "qr-code",
    "image-to-text-converter": "image-to-text", "photo-to-text": "image-to-text", "extract-text-from-image": "image-to-text",
    "ocr-image": "image-to-text", "jpg-to-text": "image-to-text", "picture-to-text": "image-to-text",
    "image-to-word": "jpg-to-word", "jpeg-to-word": "jpg-to-word", "png-to-word": "jpg-to-word", "photo-to-word": "jpg-to-word",
    "jpg-to-word-converter": "jpg-to-word",
    "upscale-image": "image-upscaler", "image-enhancer": "image-upscaler", "enhance-photo": "image-upscaler",
    "unblur-image": "image-upscaler", "increase-image-resolution": "image-upscaler", "ai-upscale": "image-upscaler",
    "record-screen": "screen-recorder", "online-screen-recorder": "screen-recorder", "screen-recorder-with-webcam": "screen-recorder",
    "webcam-recorder": "screen-recorder", "record-video-online": "screen-recorder", "camera-recorder": "screen-recorder", "screen-recording": "screen-recorder",
    "signature-creator": "signature-maker", "signature-generator": "signature-maker", "online-signature": "signature-maker",
    "transparent-signature": "signature-maker", "digital-signature-maker": "signature-maker",
    "exif-remover": "remove-exif", "remove-location-from-photo": "remove-exif", "remove-metadata-from-photo": "remove-exif",
    "exif-viewer": "remove-exif", "photo-metadata-remover": "remove-exif", "remove-gps-from-photo": "remove-exif",
    "blur-faces": "blur-face", "blur-image": "blur-face", "pixelate-image": "blur-face", "blur-number-plate": "blur-face",
    "censor-photo": "blur-face", "blur-text-in-image": "blur-face",
    "add-watermark-to-photo": "watermark-image", "image-watermark": "watermark-image", "photo-watermark": "watermark-image",
    "add-logo-to-photo": "watermark-image",
    "mp4-to-gif": "video-to-gif", "gif-maker": "video-to-gif", "make-gif": "video-to-gif", "mov-to-gif": "video-to-gif",
    "gif-compressor": "compress-gif", "reduce-gif-size": "compress-gif", "optimize-gif": "compress-gif",
    "video-to-9-16": "resize-video-for-reels", "reels-size": "resize-video-for-reels", "youtube-shorts-size": "resize-video-for-reels",
    "instagram-video-size": "resize-video-for-reels", "video-aspect-ratio": "resize-video-for-reels", "square-video": "resize-video-for-reels",
    "speed-up-video": "change-video-speed", "slow-down-video": "change-video-speed", "audio-speed-changer": "change-video-speed",
    "change-audio-speed": "change-video-speed", "slow-motion-video": "change-video-speed",
    "increase-volume": "volume-booster", "make-audio-louder": "volume-booster", "increase-video-volume": "volume-booster",
    "audio-amplifier": "volume-booster", "mp3-volume-booster": "volume-booster",
    "merge-audio": "audio-joiner", "join-mp3": "audio-joiner", "combine-audio": "audio-joiner", "mp3-joiner": "audio-joiner", "merge-mp3": "audio-joiner",
    "text-compare": "diff-checker", "compare-text": "diff-checker", "text-diff": "diff-checker", "compare-two-texts": "diff-checker", "code-diff": "diff-checker",
    "background-remover": "remove-background", "remove-bg": "remove-background",
    "transparent-background": "remove-background", "passport-photo-background": "remove-background",
    "unzip-files": "zip-tools", "extract-rar": "zip-tools",
    "video-compressor": "compress-video", "reduce-video-size": "compress-video", "compress-video-for-whatsapp": "compress-video",
    "mp4-to-mp3": "video-to-mp3", "extract-audio": "video-to-mp3", "convert-to-mp3": "video-to-mp3",
    "mov-to-mp4": "video-converter", "mkv-to-mp4": "video-converter", "avi-to-mp4": "video-converter", "webm-to-mp4": "video-converter",
    "convert-video-to-mp4": "video-converter", "3gp-to-mp4": "video-converter", "wmv-to-mp4": "video-converter", "flv-to-mp4": "video-converter",
    "mp4-to-webm": "video-converter", "mp4-to-avi": "video-converter",
    "mp3-to-wav": "audio-converter", "wav-to-mp3": "audio-converter", "m4a-to-mp3": "audio-converter", "ogg-to-mp3": "audio-converter",
    "flac-to-mp3": "audio-converter", "aac-to-mp3": "audio-converter", "opus-to-mp3": "audio-converter", "amr-to-mp3": "audio-converter",
    "mp3-to-m4a": "audio-converter", "mp3-to-ogg": "audio-converter", "convert-audio": "audio-converter",
    "video-merger": "merge-videos", "join-videos": "merge-videos", "combine-videos": "merge-videos", "merge-mp4": "merge-videos", "video-joiner": "merge-videos",
    "remove-audio-from-video": "mute-video", "remove-sound-from-video": "mute-video", "video-mute": "mute-video", "silent-video": "mute-video",
    "flip-video": "rotate-video", "mirror-video": "rotate-video", "rotate-video-90-degrees": "rotate-video", "turn-video": "rotate-video",
    "video-cropper": "crop-video", "crop-mp4": "crop-video", "cut-video-frame": "crop-video", "remove-black-bars": "crop-video",
    "flip-image": "rotate-image", "mirror-image": "rotate-image", "rotate-photo": "rotate-image", "flip-photo": "rotate-image",
    "rotate-jpg": "rotate-image", "mirror-photo": "rotate-image", "turn-image": "rotate-image",
    "barcode-maker": "barcode-generator", "create-barcode": "barcode-generator", "ean-13-barcode": "barcode-generator",
    "code-128-barcode": "barcode-generator", "upc-barcode": "barcode-generator", "product-barcode": "barcode-generator", "barcode-creator": "barcode-generator",
    "trim-video": "trim-media", "trim-audio": "trim-media", "cut-video": "trim-media", "cut-audio": "trim-media", "cut-mp3": "trim-media",
}


# Pages that aren't tools: answers and the legal pages (site.js holds their text).
INFO_PAGES = {
    "faq": ("Frequently Asked Questions", "Answers about every tool: privacy, file limits, formats, exam photo sizes and more."),
    "about": ("About", "Free, open-source PDF, image and file tools that keep your files private."),
    "contact": ("Contact", "Report a problem, request a tool or get in touch."),
    "privacy": ("Privacy Policy", "What happens to your files: most tools never upload them, and server tools never store them."),
    "terms": ("Terms of Use", "The terms for using these free tools."),
    "security": ("Security", "How files are protected while they are processed."),
    "cookies": ("Cookies", "No tracking cookies. What the site stores in your browser and why."),
}


# ---------- Link-preview pictures and the "page not found" page ----------
OG_VERSION = "1"  # raise when the picture's design changes, so WhatsApp/LinkedIn fetch it again
_HOME_DESCRIPTION = ("Merge, compress, convert and sign PDFs, or resize a photo to the exact KB a form asks for. "
                     "Most tools run in your browser.")


def _og_text(slug: str):
    """(title, description) drawn on a page's link-preview picture, or None for an unknown page."""
    if slug == "home":
        return "Free PDF and photo tools, no sign-up", _HOME_DESCRIPTION
    if slug in LANDING_PAGES:
        _tool, name, description = LANDING_PAGES[slug]
        return name, description
    if slug in INFO_PAGES:
        return INFO_PAGES[slug]
    if slug in TOOL_PAGES:
        return TOOL_PAGES[slug]
    return None


@app.api_route("/og/{slug}.png", methods=["GET", "HEAD"])
async def og_picture(slug: str, request: Request):
    text = _og_text(slug)
    if text is None:
        raise HTTPException(status_code=404, detail="Not found")
    domain = re.sub(r"^https?://(www\.)?", "", _base_url(request)).split("/")[0]
    brand = f"{BRAND['logo_main']} {BRAND['logo_accent']}".strip() or BRAND_NAME
    png = await run_in_threadpool(og_image.render, text[0], text[1], brand, domain,
                                  "Free | No sign-up | No watermark")
    return Response(png, media_type="image/png",
                    headers={"Cache-Control": "public, max-age=604800"})


@app.exception_handler(StarletteHTTPException)
async def not_found_page(request: Request, exc: StarletteHTTPException):
    """A wrong address opened in a browser gets the home page's search box and popular tools under
    a "Page not found" heading, with status 404 and noindex; API calls, files and scripts keep the
    short JSON answer."""
    path = request.url.path
    wants_page = (exc.status_code == 404 and request.method in ("GET", "HEAD")
                  and not path.startswith(("/api/", "/static/", "/og/"))
                  and "." not in path.rsplit("/", 1)[-1]
                  and "text/html" in request.headers.get("accept", ""))
    if not wants_page:
        return await http_exception_handler(request, exc)
    return _page(f"Page not found | {BRAND_NAME}",
                 "The link may be old or mistyped. Search for the tool you need, or pick a popular one below.",
                 path, request, heading="Page not found", status_code=404)


@app.get("/manifest.webmanifest")
async def manifest():
    with open(os.path.join(STATIC_DIR, "manifest.webmanifest"), encoding="utf-8") as f:
        body = f.read().replace("FileDost AI", BRAND_NAME.replace('"', "")).replace(
            '"short_name": "FileDost"', '"short_name": ' + json.dumps(BRAND["logo_main"] or BRAND_NAME))
    return Response(body, media_type="application/manifest+json")


# Atira se Bhaago (formerly Deadline Daud): a small browser game (static/games/atira-se-bhaago). It runs fully in the browser;
# only its optional leaderboard talks to Supabase, straight from the browser. Set SUPABASE_URL
# (https://<project>.supabase.co) and SUPABASE_ANON_KEY to switch the leaderboard on; without them
# the game keeps scores on the player's device. This page alone may connect to that one address.
_GAME_FILE = os.path.join(STATIC_DIR, "games", "atira-se-bhaago", "index.html")
_SUPABASE_URL_RE = re.compile(r"^https://[a-z0-9-]+\.supabase\.co$")


@app.api_route("/deadline-daud", methods=["GET", "HEAD"])
async def deadline_daud_redirect(request: Request):
    q = request.url.query
    return RedirectResponse("/atira-se-bhaago" + ("?" + q if q else ""), status_code=301)


@app.api_route("/atira-se-bhaago", methods=["GET", "HEAD"], response_class=HTMLResponse)
async def atira_se_bhaago():
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    key = os.environ.get("SUPABASE_ANON_KEY", "").strip()
    if not (_SUPABASE_URL_RE.match(url) and re.fullmatch(r"[A-Za-z0-9._-]+", key or "-")):
        url = key = ""
    with open(_GAME_FILE, encoding="utf-8") as f:
        page = f.read().replace("__SUPABASE_URL__", url).replace("__SUPABASE_ANON_KEY__", key)
    csp = _CSP.replace("connect-src 'self'", "connect-src 'self' " + url, 1) if url else _CSP
    return HTMLResponse(page, headers={"Content-Security-Policy": csp, "Cache-Control": "no-cache"})


@app.api_route("/{slug}", methods=["GET", "HEAD"], response_class=HTMLResponse)
async def tool_page(slug: str, request: Request):
    if slug in LANDING_PAGES:
        tool, name, description = LANDING_PAGES[slug]
        return _page(f"{name} Free Online | {BRAND_NAME}", description, f"/{slug}", request, heading=name,
                     tool_slug=tool, og=slug)
    slug = TOOL_ALIASES.get(slug, slug)
    if slug in INFO_PAGES:
        title, description = INFO_PAGES[slug]
        return _page(f"{title} | {BRAND_NAME}", description, f"/{slug}", request, heading=title, og=slug)
    if slug not in TOOL_PAGES:
        raise HTTPException(status_code=404, detail="Page not found")
    name, description = TOOL_PAGES[slug]
    return _page(f"{name} Free Online | {BRAND_NAME}", description, f"/{slug}", request, heading=name,
                 tool_slug=slug, og=slug)
