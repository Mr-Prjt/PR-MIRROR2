import sys
import requests
from scripts.config import HTTP_HEADERS, REQUEST_TIMEOUT


def search_author(name: str, affiliation: str = "") -> None:
    params = {"search": name, "per-page": 10}
    resp = requests.get(
        "https://api.openalex.org/authors",
        params=params,
        headers=HTTP_HEADERS,
        timeout=REQUEST_TIMEOUT,
    )
    resp.raise_for_status()
    results = resp.json().get("results") or []
    aff_lower = affiliation.strip().lower()

    shown = 0
    for item in results:
        insts = [
            i.get("display_name", "")
            for i in (item.get("last_known_institutions") or [])
        ]
        inst_str = "; ".join(insts) or "Unknown"
        if aff_lower and aff_lower not in inst_str.lower():
            continue
        aid = (item.get("id") or "").rstrip("/").split("/")[-1]
        print(f"- {item.get('display_name')} | ID: {aid} | Works: {item.get('works_count')}")
        print(f"  Institutions: {inst_str}")
        if item.get("orcid"):
            print(f"  ORCID: {item['orcid']}")
        shown += 1
        if shown >= 5:
            break

    if shown == 0:
        print("未找到完全匹配单位的候选人，尝试去掉单位参数重新搜索。")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print('用法: python -m scripts.find_author_id "导师英文名" ["单位关键词"]')
        sys.exit(1)
    search_author(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
