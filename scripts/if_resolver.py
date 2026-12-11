import json
from pathlib import Path
from typing import Dict, Optional, Tuple
import requests

from scripts.config import (
    HTTP_HEADERS,
    IF_CACHE_FILE,
    JOURNALS_IF_FILE,
    REQUEST_TIMEOUT,
)

OPENALEX_SOURCES_URL = "https://api.openalex.org/sources"


class ImpactFactorResolver:
    """期刊影响因子两级解析器：本地 journals_if.json 精准查表 + OpenAlex 2年篇均被引自动兜底。"""

    def __init__(
        self,
        journals_file: Path = JOURNALS_IF_FILE,
        cache_file: Path = IF_CACHE_FILE,
    ):
        self.cache_file = cache_file
        self.by_issn: Dict[str, dict] = {}
        self.by_name: Dict[str, dict] = {}
        self.cache: Dict[str, dict] = {}
        self._cache_dirty = False
        self._load_static_table(journals_file)
        self._load_cache()

    def _load_static_table(self, path: Path) -> None:
        if not path.exists():
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            for issn, info in (data.get("byIssn") or {}).items():
                norm_issn = issn.strip().upper()
                self.by_issn[norm_issn] = info
                jname = (info.get("name") or "").strip().lower()
                if jname:
                    self.by_name[jname] = info
        except Exception as exc:
            print(f"[WARN] Failed to load journals_if.json: {exc}")

    def _load_cache(self) -> None:
        if not self.cache_file.exists():
            return
        try:
            self.cache = json.loads(self.cache_file.read_text(encoding="utf-8"))
        except Exception:
            self.cache = {}

    def save_cache(self) -> None:
        if not self._cache_dirty:
            return
        self.cache_file.parent.mkdir(parents=True, exist_ok=True)
        self.cache_file.write_text(
            json.dumps(self.cache, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        self._cache_dirty = False

    def _fetch_openalex_fallback(self, issn: str, source_id: str) -> Optional[float]:
        cache_key = issn or source_id
        if not cache_key:
            return None
        if cache_key in self.cache:
            return self.cache[cache_key].get("if")

        url = None
        if source_id and source_id.startswith("https://openalex.org/S"):
            sid = source_id.rstrip("/").split("/")[-1]
            url = f"{OPENALEX_SOURCES_URL}/{sid}"
        elif issn:
            url = f"{OPENALEX_SOURCES_URL}/issn:{issn}"

        if not url:
            return None

        try:
            resp = requests.get(url, headers=HTTP_HEADERS, timeout=REQUEST_TIMEOUT)
            if resp.status_code == 200:
                stats = (resp.json().get("summary_stats") or {})
                val = stats.get("2yr_mean_citedness")
                est_if = round(float(val), 1) if val is not None else None
                self.cache[cache_key] = {"if": est_if}
                self._cache_dirty = True
                return est_if
        except Exception as exc:
            print(f"[WARN] OpenAlex IF fallback failed for {cache_key}: {exc}")

        self.cache[cache_key] = {"if": None}
        self._cache_dirty = True
        return None

    def resolve(self, paper: dict) -> Tuple[Optional[float], bool, str]:
        """返回 (impactFactor, ifEstimated, quartile)。"""
        if paper.get("isPreprint"):
            return None, False, ""

        issn = (paper.get("issn") or "").strip().upper()
        jname = (paper.get("journal") or "").strip().lower()

        # 1. 优先查本地静态 JCR 映射表
        hit = self.by_issn.get(issn) or self.by_name.get(jname)
        if hit and hit.get("if") is not None:
            return float(hit["if"]), False, hit.get("quartile", "")

        # 2. 兜底查询 OpenAlex 2年篇均被引并写入缓存
        est = self._fetch_openalex_fallback(issn, paper.get("openalex_source_id") or "")
        if est is not None:
            return est, True, ""

        return None, False, ""
