import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import os
from typing import List
import requests

from scripts.config import GROUPS_FILE, MAX_WORKERS, PAPERS_FILE
from scripts.fetchers.openalex_fetcher import fetch_domain_papers, fetch_group_papers
from scripts.if_resolver import ImpactFactorResolver
from scripts.rule_classifier import classify_paper_by_rules
from scripts.storage import compute_from_date, load_json, make_paper_id, save_papers_and_meta

# 外围抓取器由 Agent 按规格书补齐（若尚未创建则自动跳过，不阻塞核心脚本运行）
try:
    from scripts.fetchers.crossref_fetcher import fetch_crossref_papers
except ImportError:
    fetch_crossref_papers = None

try:
    from scripts.fetchers.arxiv_fetcher import fetch_arxiv_papers
except ImportError:
    fetch_arxiv_papers = None

try:
    from scripts.fetchers.rss_fetcher import fetch_rss_papers
except ImportError:
    fetch_rss_papers = None

# 学术翻译模块（DeepSeek Flash）：缺文件或未配 key 时自动跳过，不阻塞抓取
try:
    from scripts.translator import translate_new_papers
except ImportError:
    translate_new_papers = None

# ==============================================================================
# [预留挂载点 — 当前阶段严禁启用 AI 分类]
# 未来需要开启大模型分类时，再取消下方注释并在处理循环中调用：
# from scripts.llm_classifier import enrich_paper_with_llm
# ==============================================================================

BJ_TZ = timezone(timedelta(hours=8))


def ping_supabase_keepalive() -> None:
    """每日定时顺手保活 Supabase 免费库，防止 7 天无访问自动休眠。"""
    sb_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    sb_key = os.getenv("SUPABASE_ANON_KEY", "").strip()
    if not sb_url or not sb_key:
        return
    try:
        resp = requests.get(
            f"{sb_url}/rest/v1/bookmarks?select=id&limit=1",
            headers={"apikey": sb_key, "Authorization": f"Bearer {sb_key}"},
            timeout=10,
        )
        print(f"[INFO] Supabase keep-alive status: {resp.status_code}")
    except Exception as exc:
        print(f"[WARN] Supabase keep-alive failed (non-fatal): {exc}")


def run_all_fetchers(from_date: str, groups: List[dict]) -> List[dict]:
    """多门户并发抓取（OpenAlex 课题组 + OpenAlex 领域 + Crossref + arXiv + RSS）。"""
    tasks = {
        "openalex_group": lambda: fetch_group_papers(from_date, groups),
        "openalex_domain": lambda: fetch_domain_papers(from_date, groups),
    }
    if fetch_crossref_papers:
        tasks["crossref"] = lambda: fetch_crossref_papers(from_date)
    if fetch_arxiv_papers:
        tasks["arxiv"] = lambda: fetch_arxiv_papers(from_date)
    if fetch_rss_papers:
        tasks["rss"] = lambda: fetch_rss_papers(from_date)

    raw_papers: List[dict] = []
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as pool:
        future_map = {pool.submit(fn): name for name, fn in tasks.items()}
        for fut in as_completed(future_map):
            name = future_map[fut]
            try:
                items = fut.result() or []
                print(f"[INFO] Fetcher '{name}' returned {len(items)} items.")
                raw_papers.extend(items)
            except Exception as exc:
                print(f"[WARN] Fetcher '{name}' raised error: {exc}")
    return raw_papers


def main() -> None:
    parser = argparse.ArgumentParser(description="OptoDaily 每日并发文献抓取主程序")
    parser.add_argument("--dry-run", action="store_true", help="仅测试抓取与分类，不写入文件")
    parser.add_argument("--days", type=int, default=0, help="手动指定回溯天数（覆盖动态窗口）")
    parser.add_argument("--translate", action="store_true",
                        help="强制执行 DeepSeek 翻译（即使 --dry-run 也调用；默认仅真实运行时翻译）")
    args = parser.parse_args()

    groups = load_json(GROUPS_FILE, [])
    from_date = compute_from_date(override_days=args.days)
    print(f"[INFO] Starting fetch from {from_date} with {len(groups)} tracked groups...")

    raw_papers = run_all_fetchers(from_date, groups)
    if_resolver = ImpactFactorResolver()
    fetched_at = datetime.now(BJ_TZ).isoformat(timespec="seconds")

    processed: List[dict] = []
    for item in raw_papers:
        if not item.get("title") or not item.get("url"):
            continue
        category, tags, relevant = classify_paper_by_rules(item)
        if not relevant:
            continue

        impact_factor, if_estimated, quartile = if_resolver.resolve(item)
        record = {
            "id": make_paper_id(item),
            "category": category,
            "date": item.get("date") or datetime.now(BJ_TZ).date().isoformat(),
            "fetchedAt": fetched_at,
            "journal": item.get("journal") or "Unknown Journal",
            "issn": item.get("issn") or "",
            "impactFactor": impact_factor,
            "ifEstimated": if_estimated,
            "quartile": quartile,
            "isPreprint": bool(item.get("isPreprint")),
            "groups": item.get("groups") or [],
            "title": item["title"],
            "authors": item.get("authors") or "",
            "abstract": item.get("abstract") or "",
            "tags": tags,
            "doi": item.get("doi") or "",
            "url": item["url"],
            "sources": item.get("sources") or [],
        }
        processed.append(record)

    if not args.dry_run:
        if_resolver.save_cache()

    # DeepSeek 学术预翻译：仅翻译新增文献的标题+摘要，已翻译的绝不重复调用；
    # 未配置 DEEPSEEK_API_KEY 时静默跳过。先从旧 papers.json 继承已有翻译。
    if translate_new_papers and (not args.dry_run or args.translate):
        existing_by_id = {
            p["id"]: p for p in load_json(PAPERS_FILE, []) if p.get("id")
        }
        processed = translate_new_papers(processed, existing_by_id)

    meta = save_papers_and_meta(processed, dry_run=args.dry_run)
    print(
        f"[DONE] Processed={len(processed)}, NewAdded={meta['lastAddedCount']}, "
        f"TotalMain={meta['totalPapers']}, DryRun={args.dry_run}"
    )

    if not args.dry_run:
        ping_supabase_keepalive()


if __name__ == "__main__":
    main()
