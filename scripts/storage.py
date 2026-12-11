from datetime import datetime, timedelta, timezone
import hashlib
import json
import re
from typing import Dict, List

from scripts.config import (
    ARCHIVE_DIR,
    DEFAULT_LOOKBACK_DAYS,
    KEEP_MAIN_DAYS,
    META_FILE,
    OVERLAP_BUFFER_DAYS,
    PAPERS_FILE,
)

BJ_TZ = timezone(timedelta(hours=8))


def make_paper_id(paper: dict) -> str:
    doi = (paper.get("doi") or "").strip().lower()
    if doi:
        return hashlib.md5(doi.encode("utf-8")).hexdigest()[:12]
    norm_title = re.sub(r"[^a-z0-9]", "", (paper.get("title") or "").lower())
    return hashlib.md5(norm_title.encode("utf-8")).hexdigest()[:12]


def load_json(path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def save_json(path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def compute_from_date(override_days: int = 0) -> str:
    """计算动态防漏抓起始日期：min(上次成功抓取日期 - 2天, 今天 - 3天)。"""
    today = datetime.now(BJ_TZ).date()
    if override_days and override_days > 0:
        return (today - timedelta(days=override_days)).isoformat()

    default_from = today - timedelta(days=DEFAULT_LOOKBACK_DAYS)
    meta = load_json(META_FILE, {})
    last_fetch = meta.get("lastFetchDate")
    if last_fetch:
        try:
            last_date = datetime.strptime(last_fetch, "%Y-%m-%d").date()
            dynamic_from = last_date - timedelta(days=OVERLAP_BUFFER_DAYS)
            return min(dynamic_from, default_from).isoformat()
        except ValueError:
            pass
    return default_from.isoformat()


def merge_two_records(old: dict, new: dict) -> dict:
    """合并同一篇论文的多门户数据，保留更完整字段并合并课题组与来源列表。"""
    merged = dict(old)

    # 优先保留更长的英文摘要与更早/有效的日期
    if len(new.get("abstract") or "") > len(merged.get("abstract") or ""):
        merged["abstract"] = new["abstract"]
    if new.get("date") and (not merged.get("date") or new["date"] > merged["date"]):
        merged["date"] = new["date"]
    if not merged.get("doi") and new.get("doi"):
        merged["doi"] = new["doi"]
        merged["url"] = f"https://doi.org/{new['doi']}"
    if not merged.get("issn") and new.get("issn"):
        merged["issn"] = new["issn"]

    # 影响因子：优先使用精确值（非估算）
    if new.get("impactFactor") is not None:
        if merged.get("impactFactor") is None or (
            merged.get("ifEstimated") and not new.get("ifEstimated")
        ):
            merged["impactFactor"] = new["impactFactor"]
            merged["ifEstimated"] = new.get("ifEstimated", False)
            merged["quartile"] = new.get("quartile", "")

    # 合并课题组（同一课题组优先保留“本组主导”）
    grp_map: Dict[str, dict] = {g["groupId"]: dict(g) for g in (merged.get("groups") or [])}
    for g in new.get("groups") or []:
        gid = g["groupId"]
        if gid in grp_map:
            if g.get("role") == "本组主导":
                grp_map[gid]["role"] = "本组主导"
        else:
            grp_map[gid] = dict(g)
    merged["groups"] = list(grp_map.values())

    # 合并来源与标签
    merged["sources"] = sorted(set((merged.get("sources") or []) + (new.get("sources") or [])))
    merged["tags"] = list(dict.fromkeys((merged.get("tags") or []) + (new.get("tags") or [])))[:6]

    # 中文翻译字段：新抓取带回了翻译则更新；否则沿用旧值（防止次日重抓清空已翻译内容）
    if new.get("titleZh"):
        merged["titleZh"] = new["titleZh"]
    if new.get("abstractZh"):
        merged["abstractZh"] = new["abstractZh"]

    # 若原分类为“其他前沿”而新抓取命中了具体领域，则升级分类
    if merged.get("category") in ("", "其他前沿") and new.get("category") not in ("", "其他前沿"):
        merged["category"] = new["category"]

    return merged


def save_papers_and_meta(new_papers: List[dict], dry_run: bool = False) -> dict:
    """合并去重、归档超过 180 天的旧文献并更新 papers.json 与 meta.json。"""
    existing_list: List[dict] = load_json(PAPERS_FILE, [])
    by_id: Dict[str, dict] = {p["id"]: p for p in existing_list if p.get("id")}

    added_count = 0
    for p in new_papers:
        pid = p["id"]
        if pid in by_id:
            by_id[pid] = merge_two_records(by_id[pid], p)
        else:
            by_id[pid] = p
            added_count += 1

    all_papers = list(by_id.values())
    all_papers.sort(
        key=lambda x: (
            x.get("date") or "",
            x.get("impactFactor") if x.get("impactFactor") is not None else -1.0,
        ),
        reverse=True,
    )

    # 拆分主列表（最近 180 天）与历史年度归档
    cutoff = (datetime.now(BJ_TZ).date() - timedelta(days=KEEP_MAIN_DAYS)).isoformat()
    main_papers = [p for p in all_papers if (p.get("date") or "9999-99-99") >= cutoff]
    old_papers = [p for p in all_papers if (p.get("date") or "9999-99-99") < cutoff]

    now_bj = datetime.now(BJ_TZ)
    category_counts: Dict[str, int] = {}
    group_counts: Dict[str, int] = {}
    journals = set()
    for p in main_papers:
        cat = p.get("category") or "其他前沿"
        category_counts[cat] = category_counts.get(cat, 0) + 1
        if p.get("journal"):
            journals.add(p["journal"])
        for g in p.get("groups") or []:
            gid = g["groupId"]
            group_counts[gid] = group_counts.get(gid, 0) + 1

    meta = {
        "lastFetchDate": now_bj.date().isoformat(),
        "lastUpdated": now_bj.strftime("%Y-%m-%d %H:%M (UTC+8)"),
        "totalPapers": len(main_papers),
        "lastAddedCount": added_count,
        "journalCount": len(journals),
        "categoryCounts": category_counts,
        "groupCounts": group_counts,
    }

    if dry_run:
        return meta

    save_json(PAPERS_FILE, main_papers)
    save_json(META_FILE, meta)

    # 将超过 180 天的文献合并写入年度归档文件
    if old_papers:
        by_year: Dict[str, List[dict]] = {}
        for p in old_papers:
            year = (p.get("date") or "unknown")[:4]
            by_year.setdefault(year, []).append(p)
        for year, items in by_year.items():
            arch_path = ARCHIVE_DIR / f"{year}.json"
            arch_existing = {p["id"]: p for p in load_json(arch_path, []) if p.get("id")}
            for item in items:
                arch_existing[item["id"]] = item
            arch_list = sorted(
                arch_existing.values(),
                key=lambda x: x.get("date") or "",
                reverse=True,
            )
            save_json(arch_path, arch_list)

    return meta
