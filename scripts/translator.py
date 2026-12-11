"""
OptoDaily 学术翻译模块（基于 DeepSeek Flash）
- 仅做标题 + 摘要的专业中文翻译，不改动既有分类逻辑
- 使用标准 requests 调用，无需安装 openai SDK
- 严格防重复：已存在 titleZh 且 abstractZh 非空的文献直接跳过
- 无 DEEPSEEK_API_KEY 或单篇失败时静默回退，绝不中断每日抓取
"""

import json
import os
import time
from typing import List, Optional
import requests

SYSTEM_PROMPT = (
    "你是一名光电子与光伏领域的专业学术翻译（专精 QLED、OLED、Micro-LED、PeLED "
    "与各类太阳能电池）。请将英文论文标题和摘要准确、流畅地翻译为专业中文。\n"
    "翻译要求：\n"
    "1. 保留常见领域缩写与化学式原样不强行音译（如 QLED、OLED、PeLED、Micro-LED、"
    "TADF、MR-TADF、EQE、PCE、Voc、Jsc、FF、T50、SAM、OPV、PSC、ZnTeSe、InGaN）。\n"
    "2. 准确使用学科规范中文术语（如 efficiency roll-off 译为“效率滚降”，"
    "hole transport layer 译为“空穴传输层”，passivation 译为“钝化”，"
    "tandem solar cell 译为“叠层太阳能电池”）。\n"
    "3. 严格返回合法 JSON 对象，禁止输出任何额外说明或 Markdown 标记。"
)

USER_PROMPT_TEMPLATE = """请翻译以下学术文献的标题与摘要，返回严格 JSON：
- 英文标题：{title}
- 英文摘要：{abstract}

返回 JSON 格式（若摘要为空，abstractZh 返回空字符串）：
{{
  "titleZh": "专业中文标题",
  "abstractZh": "专业中文摘要"
}}"""


def _needs_translation(paper: dict) -> bool:
    if not (paper.get("title") or "").strip():
        return False
    has_title_zh = bool((paper.get("titleZh") or "").strip())
    has_abs_en = bool((paper.get("abstract") or "").strip())
    has_abs_zh = bool((paper.get("abstractZh") or "").strip())
    if not has_title_zh:
        return True
    if has_abs_en and not has_abs_zh:
        return True
    return False


def translate_single_paper(
    paper: dict,
    api_key: str,
    base_url: str,
    model: str,
    max_retries: int = 2,
) -> dict:
    title = (paper.get("title") or "").strip()
    abstract = (paper.get("abstract") or "").strip()[:2400]

    payload = {
        "model": model,
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": USER_PROMPT_TEMPLATE.format(
                    title=title,
                    abstract=abstract or "(无摘要)",
                ),
            },
        ],
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    for attempt in range(max_retries + 1):
        try:
            resp = requests.post(
                f"{base_url}/chat/completions",
                headers=headers,
                json=payload,
                timeout=35,
            )
            resp.raise_for_status()
            content = resp.json()["choices"][0]["message"]["content"]
            parsed: Optional[dict] = json.loads(content)
            if isinstance(parsed, dict):
                updated = dict(paper)
                if parsed.get("titleZh"):
                    updated["titleZh"] = str(parsed["titleZh"]).strip()
                if abstract and parsed.get("abstractZh"):
                    updated["abstractZh"] = str(parsed["abstractZh"]).strip()
                else:
                    updated.setdefault("abstractZh", "")
                return updated
        except Exception as exc:
            if attempt < max_retries:
                time.sleep(2 ** (attempt + 1))
            else:
                print(f"[WARN] Translation skipped for {paper.get('id')}: {exc}")

    return paper


def translate_new_papers(
    new_papers: List[dict],
    existing_by_id: dict,
    daily_limit: Optional[int] = None,
) -> List[dict]:
    """
    批量翻译尚未拥有中文翻译的文献：
    1. 先从 existing_by_id 继承已有翻译，避免重复花钱。
    2. 优先翻译重点课题组文章与高影响因子文章，受 daily_limit 上限保护。
    """
    # 1. 继承历史已翻译内容
    hydrated: List[dict] = []
    for p in new_papers:
        item = dict(p)
        old = existing_by_id.get(item.get("id"))
        if old:
            if not item.get("titleZh") and old.get("titleZh"):
                item["titleZh"] = old["titleZh"]
            if not item.get("abstractZh") and old.get("abstractZh"):
                item["abstractZh"] = old["abstractZh"]
        item.setdefault("titleZh", "")
        item.setdefault("abstractZh", "")
        hydrated.append(item)

    api_key = os.getenv("DEEPSEEK_API_KEY", "").strip()
    if not api_key:
        print("[INFO] DEEPSEEK_API_KEY not set; skipping translation.")
        return hydrated

    base_url = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
    model = os.getenv("DEEPSEEK_MODEL", "deepseek-flash").strip()
    limit = daily_limit if daily_limit is not None else int(os.getenv("TRANSLATE_DAILY_LIMIT", "80"))

    # 2. 挑出待翻译条目并按“本组主导 > 课题组 > 影响因子降序”排优先级
    pending_indices = [idx for idx, p in enumerate(hydrated) if _needs_translation(p)]
    pending_indices.sort(
        key=lambda idx: (
            1 if any(g.get("role") == "本组主导" for g in (hydrated[idx].get("groups") or [])) else 0,
            1 if (hydrated[idx].get("groups") or []) else 0,
            hydrated[idx].get("impactFactor") if hydrated[idx].get("impactFactor") is not None else -1.0,
        ),
        reverse=True,
    )

    targets = pending_indices[:limit]
    print(f"[INFO] Translating {len(targets)}/{len(pending_indices)} pending papers with {model}...")

    translated_count = 0
    for idx in targets:
        before = hydrated[idx].get("titleZh")
        hydrated[idx] = translate_single_paper(hydrated[idx], api_key, base_url, model)
        if hydrated[idx].get("titleZh") and hydrated[idx].get("titleZh") != before:
            translated_count += 1

    print(f"[INFO] Successfully translated {translated_count} papers.")
    return hydrated
