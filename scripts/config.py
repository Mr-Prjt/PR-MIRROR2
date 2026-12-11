from pathlib import Path
import os

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
ARCHIVE_DIR = DATA_DIR / "archive"

GROUPS_FILE = DATA_DIR / "groups.json"
JOURNALS_IF_FILE = DATA_DIR / "journals_if.json"
IF_CACHE_FILE = DATA_DIR / "if_cache.json"
PAPERS_FILE = DATA_DIR / "papers.json"
META_FILE = DATA_DIR / "meta.json"

# OpenAlex 礼貌池请求头（建议替换为你的真实邮箱）
CONTACT_EMAIL = os.getenv("CONTACT_EMAIL", "optodaily-bot@example.com")
HTTP_HEADERS = {
    "User-Agent": f"OptoDailyBot/2.0 (mailto:{CONTACT_EMAIL})",
    "Accept": "application/json",
}

# 并发与超时配置
MAX_WORKERS = 6
REQUEST_TIMEOUT = 25
DEFAULT_LOOKBACK_DAYS = 3
OVERLAP_BUFFER_DAYS = 2
KEEP_MAIN_DAYS = 180

# OpenAlex 领域广撒网检索式
OPENALEX_DOMAIN_QUERY = (
    '"quantum dot light-emitting" OR "QLED" OR "QD-LED" OR '
    '"organic light-emitting" OR "OLED" OR "MR-TADF" OR '
    '"Micro-LED" OR "perovskite light-emitting" OR "PeLED" OR '
    '"perovskite solar cell" OR "organic solar cell" OR "tandem solar cell"'
)

# 重点期刊 ISSN 列表（供 Crossref 补充抓取使用）
CORE_JOURNAL_ISSNS = [
    "0028-0836",  # Nature
    "0036-8075",  # Science
    "1749-4885",  # Nature Photonics
    "2058-7546",  # Nature Energy
    "1476-1122",  # Nature Materials
    "1748-3387",  # Nature Nanotechnology
    "2520-1131",  # Nature Electronics
    "2041-1723",  # Nature Communications
    "2375-2548",  # Science Advances
    "2542-4351",  # Joule
    "1754-5692",  # Energy & Environmental Science
    "0935-9648",  # Advanced Materials
    "1614-6832",  # Advanced Energy Materials
    "1616-301X",  # Advanced Functional Materials
    "1936-0851",  # ACS Nano
    "2380-8195",  # ACS Energy Letters
    "1530-6984",  # Nano Letters
    "2047-7538",  # Light: Science & Applications
]

# 领域纯规则关键词（供 rule_classifier.py 使用）
CATEGORY_KEYWORDS = {
    "QLED": [
        r"\bqled\b", r"\bqd-?led\b", r"quantum[- ]dot light[- ]emitting",
        r"quantum[- ]dot electroluminescen", r"\bzntese\b", r"\binp/znse\b",
        r"cadmium[- ]free quantum dot",
    ],
    "OLED": [
        r"\boled\b", r"\boleds\b", r"organic light[- ]emitting",
        r"\btadf\b", r"\bmr-?tadf\b", r"thermally activated delayed fluorescence",
        r"phosphorescent oled", r"hyperfluorescen",
    ],
    "LED": [
        r"\bmicro-?led\b", r"\bmini-?led\b", r"\bpeled\b", r"\bpeleds\b",
        r"perovskite light[- ]emitting", r"ingan light[- ]emitting",
        r"\buv-?led\b", r"\bnir-?led\b", r"light[- ]emitting diode",
        r"electroluminescent diode",
    ],
    "太阳能电池": [
        r"solar cell", r"photovoltaic", r"\bopv\b", r"\bpsc\b",
        r"perovskite solar", r"organic solar", r"tandem solar",
        r"power conversion efficiency", r"silicon heterojunction",
        r"\btopcon\b", r"dye[- ]sensitized solar",
    ],
}

# 技术标签提取词表（命中即附加为文章 tags）
TECH_TAG_PATTERNS = {
    "QLED": r"\bqled\b|quantum[- ]dot light[- ]emitting",
    "OLED": r"\boled\b|organic light[- ]emitting",
    "TADF": r"\btadf\b|delayed fluorescence",
    "Micro-LED": r"\bmicro-?led\b",
    "PeLED": r"\bpeled\b|perovskite light[- ]emitting",
    "Perovskite Solar": r"perovskite solar|perovskite photovoltaic",
    "Tandem": r"\btandem\b|multi[- ]junction",
    "OPV": r"\bopv\b|organic solar|organic photovoltaic",
    "SAM": r"self[- ]assembled monolayer|\bsam\b",
    "Passivation": r"passivat",
    "Flexible": r"flexible|stretchable|wearable",
    "Blue Emission": r"deep[- ]blue|blue[- ]emitting|blue qled|blue oled",
    "Stability": r"operational stability|lifetime|\bt50\b|\bt95\b|damp[- ]heat",
}
