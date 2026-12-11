import re
from typing import List, Tuple

from scripts.config import CATEGORY_KEYWORDS, TECH_TAG_PATTERNS


def classify_paper_by_rules(paper: dict) -> Tuple[str, List[str], bool]:
    """
    零成本纯规则分类器：
    返回 (category, tags, is_domain_relevant)
    - 标题命中权重 3，摘要命中权重 1，OpenAlex topics 命中权重 2
    - 若属于课题组定向抓取且四类均未命中，则归为“其他前沿”并保留
    """
    title = (paper.get("title") or "").lower()
    abstract = (paper.get("abstract") or "").lower()
    topics_text = " ".join(paper.get("topics") or []).lower()

    scores = {cat: 0 for cat in CATEGORY_KEYWORDS.keys()}
    for cat, patterns in CATEGORY_KEYWORDS.items():
        for pat in patterns:
            if re.search(pat, title):
                scores[cat] += 3
            if re.search(pat, abstract):
                scores[cat] += 1
            if topics_text and re.search(pat, topics_text):
                scores[cat] += 2

    best_cat = max(scores, key=scores.get)
    best_score = scores[best_cat]

    # 提取技术标签
    combined = f"{title} {abstract}"
    tags: List[str] = []
    for tag_name, pat in TECH_TAG_PATTERNS.items():
        if re.search(pat, combined):
            tags.append(tag_name)

    has_group = bool(paper.get("groups"))
    if best_score > 0:
        return best_cat, tags[:5], True

    # 轨道 B（顶尖课题组）跨界新作全部保留，归入“其他前沿”
    if has_group:
        return "其他前沿", tags[:5], True

    return "", [], False
