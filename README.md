# OptoDaily

零 AI 成本的光电领域（QLED / OLED / LED / 太阳能电池）每日文献聚合与追踪系统。
每天自动从 OpenAlex、Crossref、arXiv、期刊官网 RSS 四路并发抓取，纯规则分类打标，
生成静态网页，支持课题组追踪、影响因子筛选与跨设备云端收藏。

## 目录结构

```
optodaily/
├── README.md                    # 本文件
├── requirements.txt             # Python 依赖（仅 requests + feedparser）
├── .github/workflows/daily_fetch.yml   # GitHub Actions 每日自动抓取
├── scripts/                     # 后端脚本（核心管线，勿随意改动）
│   ├── run_daily.py             # 主入口：五路并发抓取 → 分类 → 去重合并 → 落盘
│   ├── config.py                # 全部可调配置（路径/期刊表/关键词/超时）
│   ├── storage.py               # 去重合并、180 天归档、papers/meta 落盘
│   ├── rule_classifier.py       # 零成本纯规则分类器（标题×3/摘要×1/topics×2）
│   ├── if_resolver.py           # 期刊影响因子：本地 JCR 表精准查 + OpenAlex 兜底
│   ├── translator.py            # DeepSeek 学术中翻（可选，无 key 自动跳过）
│   ├── find_author_id.py        # 工具：按姓名反查 OpenAlex Author ID
│   ├── llm_classifier.py        # [预留] 未来 AI 深度分类挂载点（当前未启用）
│   └── fetchers/
│       ├── openalex_fetcher.py  # 课题组定向 + 领域关键词两路
│       ├── crossref_fetcher.py  # 18 本核心期刊逐本扫描
│       ├── arxiv_fetcher.py     # 材料/光学大类预印本检索
│       └── rss_fetcher.py       # Nature 系 + LSA 官方 RSS
├── data/                        # 抓取产物（git 提交，前端直接读）
│   ├── papers.json              # 主列表（最近 180 天）
│   ├── meta.json                # 最近同步时间/篇数统计
│   ├── archive/<年份>.json      # 180 天前的历史归档
│   ├── groups.json              # 课题组配置（ID + 单位关键词）
│   ├── journals_if.json         # 89 本期刊 ISSN→IF 参考表
│   └── if_cache.json            # OpenAlex 兜底 IF 缓存（运行时生成）
├── supabase/schema.sql          # 云端收藏表结构（Supabase）
└── web/                         # 静态前端（无构建，样式已本地化）
    ├── index.html               # 主页（Tailwind 本地化 + 可选 supabase-js CDN）
    ├── config.js                # Supabase 配置（留空=本地模式）
    ├── auth_bookmarks.js        # 账号与收藏核心模块
    ├── app.js                   # 页面主逻辑
    ├── style.css                # 自定义样式
    └── tailwind.css             # 预编译 Tailwind（v3.4.17，离线可用）
```

## 快速开始（本地运行）

### 1. 安装依赖

```bash
pip install -r requirements.txt
```

### 2. 抓取文献

```bash
# 试运行（不写文件，检查五路抓取是否正常）
python -m scripts.run_daily --dry-run --days 7

# 正式抓取（默认动态回溯窗口，首次建议指定天数）
python -m scripts.run_daily --days 7
```

产物写入 `data/papers.json` 与 `data/meta.json`。

> **OpenAlex 限流说明**：OpenAlex 免费接口按出口 IP 共享每日额度，校园网/公司
> 共享出口容易被占满，报 `Rate limit exceeded` 时可换个网络（如手机热点）稍后
> 重试；也可在运行前设置环境变量 `CONTACT_EMAIL=你的邮箱` 进入礼貌池。

### 3. 打开网页

前端是纯静态页面，用任意静态服务器把仓库根目录起起来即可：

```bash
# 在仓库根目录（optodaily/）执行
python -m http.server 8000
```

浏览器访问 `http://localhost:8000/web/`。

> 不要直接双击 index.html 用 file:// 打开——浏览器禁止 file:// 发 fetch，
> 数据会加载失败。

## 云端收藏（Supabase，可选）

默认 `web/config.js` 留空，收藏保存在浏览器 localStorage（换浏览器即丢）。
要启用跨设备云端收藏：

1. 注册 [Supabase](https://supabase.com)（免费档够用）；
2. 在 SQL Editor 执行 `supabase/schema.sql` 建 `bookmarks` 表；
3. 在 Authentication 设置里创建受邀用户（邮箱邀请，不开公开注册）；
4. 把项目 URL 和 anon key 填入 `web/config.js`。

## 论文中文翻译（DeepSeek，可选）

每日流程抓完新文献后，会自动把**新增的英文标题与摘要**翻译成中文
（`titleZh` / `abstractZh` 字段，写入 papers.json），网页详情页固定
**中英对照**显示（无翻译的旧文献自动回退英文原文并提示）。

- **必须配置** `DEEPSEEK_API_KEY` 才启用；**不配置则完全跳过**，日志一行
  `[INFO] DEEPSEEK_API_KEY not set; skipping translation.`，其余流程不受影响。
- 可选环境变量：`DEEPSEEK_MODEL`（默认 `deepseek-flash`，便宜且够用）、
  `DEEPSEEK_BASE_URL`（默认 `https://api.deepseek.com`）、
  `TRANSLATE_DAILY_LIMIT`（默认 80 篇/天，控制费用上限）。
- 已翻译过的论文不会重复调用（按 id 去重），重复抓取直接继承旧翻译。
- 翻译顺序按优先级：本组主导 > 有课题组 > 影响因子降序。
- 费用量级：deepseek-flash 翻译一篇摘要约几厘钱，每天 80 篇上限约几分钱。
- 没有翻译的旧论文（180 天前归档部分）详情页会自动回退英文原文，不空白。
- 一次性补齐主列表翻译可参考仓库外的 `translate_fill.py` 联调工具。

## GitHub Actions 自动化（部署阶段配置）

推送到 GitHub 后，`.github/workflows/daily_fetch.yml` 每天 UTC 22:00
（北京时间 06:00，命中 DeepSeek 错峰半价时段）自动抓取并提交 data/ 更新。
在仓库 Settings → Secrets and variables → Actions 配置：

- `CONTACT_EMAIL`：请求联系邮箱（进 OpenAlex 礼貌池）
- `SUPABASE_URL` / `SUPABASE_ANON_KEY`：保活云端收藏库（可选）
- `DEEPSEEK_API_KEY`：启用论文中文翻译（可选，不配则跳过）

配合 GitHub Pages（目录选 `/ (root)`，前端入口 `/web/`）即可获得公网访问地址。

**线上地址（已部署）**：<https://mr-prjt.github.io/PR-MIRROR2/>（根路径自动跳转到 `web/`）。

## 维护指南

- **加/改课题组**：编辑 `data/groups.json`（一个组一条：groupId、piName、
  openalexIds、单位关键词）。OpenAlex Author ID 可用
  `python -m scripts.find_author_id` 查询。
- **调领域关键词**：改 `scripts/config.py` 的 `CATEGORY_KEYWORDS` / `TECH_TAG_PATTERNS`。
- **调核心期刊**：改 `scripts/config.py` 的 `CORE_JOURNAL_ISSNS`；
  影响因子参考表在 `data/journals_if.json`（手工可改，`if` 为 2023 JCR 量级
  近似值，缺失时自动用 OpenAlex 2 年篇均被引兜底并标注「估」）。
- **RSS 源**：改 `scripts/fetchers/rss_fetcher.py` 顶部的 `RSS_FEEDS`。
- **历史归档与全量回填**：主列表 `data/papers.json` 只保留最近 180 天，
  更早的论文按年份存放在 `data/archive/<年>.json`，前端会自动合并两边的
  数据（依赖 `data/archive/index.json` 里的年份清单）。如需一次性回填
  某课题组的全部历史论文（不限领域关键词，按 OpenAlex Author ID 拉取），
  参见仓库外的 `backfill_groups.py` 联调工具；回填完成后运行
  `py gen_archive_index.py` 刷新年份索引。日常 `run_daily` 无需手动干预，
  旧论文会随时间自动滚入归档。

## 设计原则

- **零 API 成本可回退**：四路数据源全部免费；DeepSeek 翻译是唯一可选的
  付费项（不配 key 即零成本运行），GitHub Actions 免费额度内轻松运行。
- **去重合并**：同一篇文章以 DOI 优先生成稳定 id，多门户数据自动合并
  （摘要取长、分类可升级、课题组取并集、主导身份优先、翻译字段只增不清）。
- **可回退**：`llm_classifier.py` 是预留挂载点，未来若要 AI 深度分类，
  在 `run_daily.py` 解除注释接入即可，不影响现有管线。
