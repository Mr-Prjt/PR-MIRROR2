"""arXiv 预印本抓取器（外围三路之一）。

调用 export.arxiv.org 的 Atom API，在材料/光学两个大类里按领域
关键词检索最近提交的预印本；早于 from_date 的条目直接过滤。
单次请求异常时返回已获取的部分（不抛出中断主流程）。
"""
from datetime import datetime
import html
import re
from typing import List, Optional
import requests
import feedparser

from scripts.config import HTTP_HEADERS, REQUEST_TIMEOUT

ARXIV_API_URL = "http://export.arxiv.org/api/query"

# 类目限定：材料科学 + 光学
ARXIV_CATEGORY_QUERY = "(cat:cond-mat.mtrl-sci OR cat:physics.optics)"

# 领域关键词（与 config.OPENALEX_DOMAIN_QUERY 口径一致，按 arXiv 语法改写）
ARXIV_KEYWORD_QUERY = (
    '(all:"quantum dot light-emitting" OR all:"quantum dot led" OR all:qled OR '
    'all:"organic light-emitting" OR all:oled OR all:"micro-led" OR '
    'all:"perovskite light-emitting" OR all:"perovskite solar" OR '
    'all:"organic solar" OR all:"tandem solar" OR all:"light-emitting diode")'
)

ARXIV_MAX_RESULTS = 200


def _normalize_doi(raw_doi: Optional[str]) -> str:
    """规整 DOI：小写并去除 https://doi.org/ 前缀。"""
    if not raw_doi:
        return ""
    doi = str(raw_doi).strip().lower()
    doi = re.sub(r"^https?://(dx\.)?doi\.org/", "", doi)
    return doi.strip()


def _entry_date(entry) -> str:
    """取条目首次提交日期（published 优先，updated 兜底）。"""
    for attr in ("published_parsed", "updated_parsed"):
        st = getattr(entry, attr, None)
        if st:
            return f"{st.tm_year:04d}-{st.tm_mon:02d}-{st.tm_mday:02d}"
    return ""


def _format_authors(entry) -> str:
    """拼接作者串（前 6 位，超出加 et al.），与 openalex_fetcher 同构。"""
    authors = getattr(entry, "authors", []) or []
    names = [a.get("name", "").strip() for a in authors[:6]]
    names = [n for n in names if n]
    if not names:
        return ""
    suffix = " et al." if len(authors) > 6 else ""
    return ", ".join(names) + suffix


def _clean_text(raw: Optional[str]) -> str:
    """压缩 arXiv 标题/摘要中的换行与多余空白，并解码 XML 实体。"""
    if not raw:
        return ""
    text = html.unescape(raw)
    return re.sub(r"\s+", " ", text).strip()


def _parse_entry(entry) -> Optional[dict]:
    title = _clean_text(getattr(entry, "title", ""))
    url = (getattr(entry, "link", "") or "").strip()
    if not title or not url:
        return None

    doi = _normalize_doi(getattr(entry, "arxiv_doi", "") or "")
    abstract = _clean_text(getattr(entry, "summary", ""))

    return {
        "title": title,
        "authors": _format_authors(entry),
        "date": _entry_date(entry),
        "journal": "arXiv Preprint",
        "issn": "",
        "openalex_source_id": "",
        "isPreprint": True,
        "abstract": abstract,
        "doi": doi,
        "url": url,
        "topics": [],
        "groups": [],
        "sources": ["arxiv"],
    }


def fetch_arxiv_papers(from_date: str) -> List[dict]:
    """检索 from_date 之后提交的领域相关 arXiv 预印本。"""
    params = {
        "search_query": f"{ARXIV_CATEGORY_QUERY} AND {ARXIV_KEYWORD_QUERY}",
        "sortBy": "submittedDate",
        "sortOrder": "descending",
        "max_results": ARXIV_MAX_RESULTS,
    }
    try:
        resp = requests.get(
            ARXIV_API_URL,
            params=params,
            headers=HTTP_HEADERS,
            timeout=REQUEST_TIMEOUT,
        )
        resp.raise_for_status()
    except Exception as exc:
        print(f"[WARN] arXiv fetch failed: {exc}")
        return []

    feed = feedparser.parse(resp.content)
    results: List[dict] = []
    for entry in feed.entries or []:
        pub_date = _entry_date(entry)
        if from_date and pub_date and pub_date < from_date:
            continue
        record = _parse_entry(entry)
        if record:
            results.append(record)

    print(f"[INFO] arXiv fetched {len(results)} preprints (from {from_date}).")
    return results
