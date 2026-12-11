"""
[RESERVED / 预留项 — 当前阶段严禁启用]

OptoDaily 可选 AI 分类与中文亮点提取模块（兼容 DeepSeek / 阿里云百炼 / OpenAI 协议）。
特点：
1. 直接使用标准 requests 调用 /chat/completions，无需额外安装 openai SDK。
2. 支持三种运行模式（环境变量 LLM_MODE）：
   - off（默认）：完全不调用大模型
   - threshold：仅对 IF >= LLM_IF_THRESHOLD（默认 10）或本组主导文章调用
   - all：对所有新文献调用
3. 任意异常自动静默回退，绝不阻塞每日抓取主流程。
"""

import json
import os
import time
from typing import Optional
import requests

SYSTEM_PROMPT = (
    "你是一名光电子与光伏领域的资深科研编辑，擅长阅读 QLED、OLED、Micro-LED、PeLED "
    "及各类太阳能电池英文论文。请严格返回合法 JSON 对象，禁止输出任何额外说明文本，"
    "严禁编造摘要中未出现的数值指标。"
)

USER_PROMPT_TEMPLATE = """请分析以下论文并返回严格 JSON：
- 标题：{title}
- 期刊：{journal}
- 摘要：{abstract}

JSON 结构要求：
{{
  "category": "QLED | OLED | LED | 太阳能电池 | 其他前沿",
  "subCategory": "2-8字细分方向",
  "titleZh": "专业准确的中文标题翻译",
  "summaryZh": "60-110字中文核心亮点（痛点+方法+结果）",
  "highlights": ["要点1", "要点2", "要点3"],
  "metrics": ["摘要中出现的真实性能数值，如 EQE 24.8%、PCE 34.6%，无则空数组"],
  "tags": ["3-5个中英文技术标签"]
}}"""


def should_call_llm(paper: dict) -> bool:
    mode = os.getenv("LLM_MODE", "off").strip().lower()
    api_key = os.getenv("LLM_API_KEY", "").strip()
    if mode == "off" or not api_key:
        return False
    if mode == "all":
        return True
    # threshold 模式：达到 IF 门槛，或属于重点课题组本组主导
    threshold = float(os.getenv("LLM_IF_THRESHOLD", "10"))
    imp = paper.get("impactFactor")
    if imp is not None and imp >= threshold:
        return True
    for g in paper.get("groups") or []:
        if g.get("role") == "本组主导":
            return True
    return False


def enrich_paper_with_llm(paper: dict, max_retries: int = 2) -> dict:
    """[预留函数] 为单篇论文补充中文标题、亮点与指标，失败时原样返回。"""
    if not should_call_llm(paper):
        return paper

    api_key = os.getenv("LLM_API_KEY", "").strip()
    base_url = os.getenv("LLM_BASE_URL", "https://api.deepseek.com").rstrip("/")
    model = os.getenv("LLM_MODEL", "deepseek-flash")

    payload = {
        "model": model,
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": USER_PROMPT_TEMPLATE.format(
                    title=paper.get("title", ""),
                    journal=paper.get("journal", ""),
                    abstract=(paper.get("abstract") or "")[:2000],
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
                timeout=30,
            )
            resp.raise_for_status()
            content = resp.json()["choices"][0]["message"]["content"]
            parsed: Optional[dict] = json.loads(content)
            if isinstance(parsed, dict):
                enriched = dict(paper)
                if parsed.get("category") in {"QLED", "OLED", "LED", "太阳能电池", "其他前沿"}:
                    enriched["category"] = parsed["category"]
                enriched["subCategory"] = parsed.get("subCategory", "")
                enriched["titleZh"] = parsed.get("titleZh", "")
                enriched["summaryZh"] = parsed.get("summaryZh", "")
                enriched["highlights"] = parsed.get("highlights") or []
                enriched["metrics"] = parsed.get("metrics") or []
                if parsed.get("tags"):
                    enriched["tags"] = parsed["tags"][:6]
                enriched["aiProcessed"] = True
                return enriched
        except Exception as exc:
            if attempt < max_retries:
                time.sleep(2 ** (attempt + 1))
            else:
                print(f"[WARN] LLM enrich skipped for {paper.get('id')}: {exc}")

    return paper
