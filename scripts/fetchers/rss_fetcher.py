"""官方期刊 RSS 抓取器（外围三路之一）。

解析 Nature 系与 Light: Science & Applications 的官方 RSS 源，
抓取 from_date 之后的最新文章；单个源解析失败只打印警告、不中断。
DOI 从 Nature 文章链接（/articles/sXXXX-...）反推，便于与 OpenAlex /
Crossref 两路按 DOI 去重合并。
"""
from typing import List, Optional, Tuple
import html
import re
import requests
import feedparser

from scripts.config import HTTP_HEADERS, REQUEST_TIMEOUT

# (RSS 地址, 期刊名, ISSN) — 期刊名与 data/journals_if.json 保持同一口径
RSS_FEEDS: List[Tuple[str, str, str]] = [
    ("https://www.nature.com/nphoton.rss", "Nature Photonics", "1749-4885"),
    ("https://www.nature.com/nenergy.rss", "Nature Energy", "2058-7546"),
    ("https://www.nature.com/nmat.rss", "Nature Materials", "1476-1122"),
    ("https://www.nature.com/nnano.rss", "Nature Nanotechnology", "1748-3387"),
    ("https://www.nature.com/natelectron.rss", "Nature Electronics", "2520-1131"),
    ("https://www.nature.com/lsa.rss", "Light Science & Applications", "2047-7538"),
]

_NATURE_ARTICLE_RE = re.compile(r"/articles/(s\d{4,}-[0-9a-z\-]+)", re.IGNORECASE)


def _entry_date(entry) -> str:
    for attr in ("published_parsed", "updated_parsed"):
        st = getattr(entry, attr, None)
        if st:
            return f"{st.tm_year:04d}-{st.tm_mon:02d}-{st.tm_mday:02d}"
    return ""


def _doi_from_link(link: str) -> str:
    """Nature 文章链接 /articles/sXXXX-... 反推 DOI（10.1038/sXXXX-...）。"""
    m = _NATURE_ARTICLE_RE.search(link or "")
    return f"10.1038/{m.group(1).lower()}" if m else ""


def _clean_text(raw: Optional[str]) -> str:
    """去掉 RSS 摘要里的 HTML 标签、解码实体并压缩空白。"""
    if not raw:
        return ""
    text = re.sub(r"<[^>]+>", " ", raw)
    text = html.unescape(text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def _parse_entry(entry, journal: str, issn: str) -> Optional[dict]:
    title = _clean_text(getattr(entry, "title", ""))
    link = (getattr(entry, "link", "") or "").strip()
    if not title or not link:
        return None
    return {
        "title": title,
        "authors": "",
        "date": _entry_date(entry),
        "journal": journal,
        "issn": issn,
        "openalex_source_id": "",
        "isPreprint": False,
        "abstract": _clean_text(getattr(entry, "summary", "")),
        "doi": _doi_from_link(link),
        "url": link,
        "topics": [],
        "groups": [],
        "sources": ["rss"],
    }


def fetch_rss_papers(from_date: str) -> List[dict]:
    """遍历官方 RSS 源，收集 from_date 之后的最新文章。"""
    results: List[dict] = []
    seen_dois = set()
    for feed_url, journal, issn in RSS_FEEDS:
        try:
            resp = requests.get(feed_url, headers=HTTP_HEADERS, timeout=REQUEST_TIMEOUT)
            resp.raise_for_status()
            feed = feedparser.parse(resp.content)
        except Exception as exc:
            print(f"[WARN] RSS fetch failed for {journal}: {exc}")
            continue

        count = 0
        for entry in feed.entries or []:
            pub_date = _entry_date(entry)
            if from_date and pub_date and pub_date < from_date:
                continue
            record = _parse_entry(entry, journal, issn)
            if not record:
                continue
            key = record["doi"] or record["title"].lower()
            if key in seen_dois:
                continue
            seen_dois.add(key)
            results.append(record)
            count += 1

        print(f"[INFO] RSS '{journal}': {count} fresh entries (from {from_date}).")

    return results
