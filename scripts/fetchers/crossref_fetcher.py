"""Crossref 重点期刊补充抓取器（外围三路之一）。

逐本遍历 config.CORE_JOURNAL_ISSNS 中的重点期刊，调用 Crossref
journal works 接口拉取 from_date 之后新发表的文章，返回与
openalex_fetcher 同构的原始记录字典列表；单本期刊请求失败只打印
警告、不中断整体流程。
"""
from datetime import date
import html
import re
from typing import List, Optional
import requests

from scripts.config import CORE_JOURNAL_ISSNS, HTTP_HEADERS, REQUEST_TIMEOUT

CROSSREF_WORKS_URL = "https://api.crossref.org/journals/{issn}/works"


def _clean_jats(raw: Optional[str]) -> str:
    """清理 Crossref 摘要中的 JATS XML 标签并还原转义实体。"""
    if not raw:
        return ""
    text = re.sub(r"<[^>]+>", " ", raw)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def _normalize_doi(raw_doi: Optional[str]) -> str:
    """规整 DOI：小写并去除 https://doi.org/ 前缀。"""
    if not raw_doi:
        return ""
    doi = str(raw_doi).strip().lower()
    doi = re.sub(r"^https?://(dx\.)?doi\.org/", "", doi)
    return doi.strip()


def _extract_pub_date(item: dict) -> str:
    """从 Crossref 日期字段提取 YYYY-MM-DD（缺月/日时补 01）。"""
    for key in ("published", "published-print", "published-online", "issued", "created"):
        val = item.get(key)
        if not (val and val.get("date-parts")):
            continue
        parts = val["date-parts"][0]
        if parts and parts[0]:
            y = int(parts[0])
            m = int(parts[1]) if len(parts) > 1 else 1
            d = int(parts[2]) if len(parts) > 2 else 1
            return f"{y:04d}-{m:02d}-{d:02d}"
    return ""


def _format_authors(item: dict) -> str:
    """拼接作者串（前 6 位，超出加 et al.），与 openalex_fetcher 同构。"""
    authors = item.get("author") or []
    names = []
    for a in authors[:6]:
        name = (a.get("given") or "").strip() + " " + (a.get("family") or "").strip()
        name = html.unescape(name).strip()
        if not name:
            name = (a.get("name") or "").strip()
        if name:
            names.append(name)
    if not names:
        return ""
    suffix = " et al." if len(authors) > 6 else ""
    return ", ".join(names) + suffix


def _parse_work(item: dict, queried_issn: str) -> Optional[dict]:
    title = html.unescape((item.get("title") or [""])[0] or "").strip()
    doi = _normalize_doi(item.get("DOI"))
    url = (item.get("URL") or "").strip() or (f"https://doi.org/{doi}" if doi else "")
    if not title or not url:
        return None

    container = (item.get("container-title") or [""])
    journal = html.unescape((container[0] or "").strip()).strip() if container else ""
    issns = item.get("ISSN") or []
    issn = (issns[0] if issns else queried_issn).strip().upper()

    return {
        "title": title,
        "authors": _format_authors(item),
        "date": _extract_pub_date(item),
        "journal": journal,
        "issn": issn,
        "openalex_source_id": "",
        "isPreprint": False,
        "abstract": _clean_jats(item.get("abstract")),
        "doi": doi,
        "url": url,
        "topics": [],
        "groups": [],
        "sources": ["crossref"],
    }


def fetch_crossref_papers(from_date: str) -> List[dict]:
    """遍历 CORE_JOURNAL_ISSNS 拉取 from_date 之后的重点期刊新文章。"""
    results: List[dict] = []
    seen_dois = set()
    for issn in CORE_JOURNAL_ISSNS:
        params = {
            "filter": f"from-pub-date:{from_date},type:journal-article",
            "rows": 20,
            "select": "DOI,title,author,container-title,ISSN,URL,abstract,published,published-print,published-online,issued,created",
            "mailto": "optodaily-bot@example.com",
        }
        try:
            resp = requests.get(
                CROSSREF_WORKS_URL.format(issn=issn),
                params=params,
                headers=HTTP_HEADERS,
                timeout=REQUEST_TIMEOUT,
            )
            resp.raise_for_status()
            items = ((resp.json() or {}).get("message") or {}).get("items") or []
        except Exception as exc:
            print(f"[WARN] Crossref fetch failed for ISSN {issn}: {exc}")
            continue

        for item in items:
            record = _parse_work(item, issn)
            if not record:
                continue
            # 同一 ISSN 组内去重（极少见，但零成本保险）
            key = record["doi"] or record["title"].lower()
            if key in seen_dois:
                continue
            seen_dois.add(key)
            results.append(record)

    print(f"[INFO] Crossref fetched {len(results)} articles from {len(CORE_JOURNAL_ISSNS)} core journals.")
    return results
