/**
 * OptoDaily 前端主逻辑
 * - 数据源：../data/papers.json + meta.json + groups.json（相对页面位置自适应）
 * - 两个视图：每日文献 / 我的收藏（均支持完整筛选链）
 * - 账号与收藏走 auth_bookmarks.js 的 AuthBookmarkManager（云端或本地降级）
 */
(function () {
  "use strict";

  const DATA_BASE = location.pathname.includes("/web/") ? "../data/" : "data/";
  const PAGE_SIZE = 40;
  const PAGE_SIZE_MOBILE = 60;

  // 手机端判定：窄屏（≤820px，含 iPad 竖屏）走紧凑布局，电脑端保持原样
  const MOBILE_MQ = window.matchMedia("(max-width: 820px)");
  const isMobile = () => MOBILE_MQ.matches;
  const pageSize = () => (isMobile() ? PAGE_SIZE_MOBILE : PAGE_SIZE);

  // ---------- 全局状态 ----------
  const state = {
    tab: "daily",            // daily | bookmarks
    group: "",               // groupId
    leadOnly: false,
    ifMode: "all",           // all | 30 | 15 | 10 | lt10 | preprint
    ifMin: null,             // 自定义最低 IF（优先于快捷 chips）
    dateMode: "all",         // all | 7 | 30 | exact
    dateExact: "",
    sort: "date",            // date | if
    query: "",
    category: "",
    shown: PAGE_SIZE,
    pendingPaper: null,      // 登录成功后待重试的收藏
  };

  let papers = [];
  let groups = [];
  let meta = {};
  let authManager = null;
  let searchTimer = null;
  let archivedCount = 0;
  let lastIsMobile = isMobile();

  // ---------- 小工具 ----------
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  function daysAgoISO(n) {
    const d = new Date(Date.now() - n * 86400000);
    return d.toISOString().slice(0, 10);
  }

  // ---------- 数据加载 ----------
  async function fetchJSON(path) {
    const resp = await fetch(path);
    if (!resp.ok) throw new Error(`${path} → HTTP ${resp.status}`);
    return resp.json();
  }

  async function loadAllData() {
    const [p, m, g] = await Promise.all([
      fetchJSON(DATA_BASE + "papers.json"),
      fetchJSON(DATA_BASE + "meta.json").catch(() => ({})),
      fetchJSON(DATA_BASE + "groups.json").catch(() => []),
    ]);
    papers = Array.isArray(p) ? p : [];
    meta = m || {};
    groups = Array.isArray(g) ? g : [];
    updateMetaLine();
  }

  // 历史归档合并：主列表 papers.json 只保留最近 180 天，
  // 更早的论文存放在 data/archive/<年>.json —— 合并后才是完整文献库。
  // 首屏先用主列表渲染（约 1 MB，秒开），归档在后台另起一路加载，回来后再静默刷新一次。
  async function mergeArchivePapers() {
    try {
      const archived = await loadArchivePapers();
      const seen = new Set(papers.map((x) => x.id));
      let added = 0;
      for (const rec of archived) {
        if (rec && rec.id && !seen.has(rec.id)) {
          papers.push(rec);
          seen.add(rec.id);
          added++;
        }
      }
      if (!added) return false;
      papers.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      archivedCount += added;
      updateMetaLine();
      return true;
    } catch (e) {
      /* 归档缺失或损坏时仅展示主列表，不影响使用 */
      return false;
    }
  }

  function updateMetaLine() {
    const el = $("meta-updated");
    if (!el) return;
    el.textContent = meta.lastUpdated
      ? `最近同步：${meta.lastUpdated} · 共 ${papers.length} 篇` +
        (archivedCount > 0 ? `（含历史归档 ${archivedCount} 篇）` : "")
      : `共 ${papers.length} 篇`;
  }

  // 读取全部年份归档：优先读 archive/index.json（{"years":[...]}），
  // 兼容探测当年±1（日常运行会把旧论文逐步滚入归档）；单文件 404 直接跳过。
  async function loadArchivePapers() {
    const yearSet = new Set();
    const cy = new Date().getFullYear();
    [cy + 1, cy, cy - 1].forEach((y) => yearSet.add(String(y)));
    try {
      const idx = await fetchJSON(DATA_BASE + "archive/index.json");
      (idx.years || []).forEach((y) => yearSet.add(String(y)));
    } catch (e) {
      /* 无索引文件：仅探测近期年份 */
    }
    const lists = await Promise.all(
      [...yearSet].map((y) =>
        fetchJSON(DATA_BASE + "archive/" + y + ".json").catch(() => null)
      )
    );
    return lists.filter(Boolean).flat();
  }

  // ---------- 筛选链 ----------
  function currentSourceList() {
    if (state.tab === "bookmarks" && authManager) {
      return authManager.getBookmarkedPapers();
    }
    return papers;
  }

  function applyFilters(returnPreCategory = false) {
    let list = currentSourceList();

    if (state.group) {
      list = list.filter((p) =>
        (p.groups || []).some(
          (g) => g.groupId === state.group && (!state.leadOnly || g.role === "本组主导")
        )
      );
    }

    if (state.ifMode === "preprint") {
      list = list.filter((p) => p.isPreprint);
    } else {
      const presetMin = { "30": 30, "15": 15, "10": 10 }[state.ifMode] ?? null;
      const min = state.ifMin != null && state.ifMin !== "" ? Number(state.ifMin) : presetMin;
      if (min != null && !Number.isNaN(min)) {
        list = list.filter((p) => typeof p.impactFactor === "number" && p.impactFactor >= min);
      } else if (state.ifMode === "lt10") {
        list = list.filter((p) => typeof p.impactFactor === "number" && p.impactFactor < 10);
      }
    }

    if (/^\d+$/.test(state.dateMode)) {
      const cutoff = daysAgoISO(Number(state.dateMode));
      list = list.filter((p) => (p.date || "") >= cutoff);
    } else if (state.dateMode === "exact" && state.dateExact) {
      list = list.filter((p) => (p.date || "") === state.dateExact);
    }

    if (state.query) {
      const tokens = state.query.toLowerCase().split(/\s+/).filter(Boolean);
      list = list.filter((p) => {
        const hay = `${p.title || ""} ${p.abstract || ""} ${p.authors || ""} ${p.journal || ""} ${p.tags ? p.tags.join(" ") : ""}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      });
    }

    if (returnPreCategory) return list;

    if (state.category) {
      list = list.filter((p) => (p.category || "其他前沿") === state.category);
    }

    list = [...list].sort((a, b) => {
      if (state.sort === "if") {
        const ia = typeof a.impactFactor === "number" ? a.impactFactor : -1;
        const ib = typeof b.impactFactor === "number" ? b.impactFactor : -1;
        if (ib !== ia) return ib - ia;
        return (b.date || "").localeCompare(a.date || "");
      }
      const d = (b.date || "").localeCompare(a.date || "");
      if (d !== 0) return d;
      const ia = typeof a.impactFactor === "number" ? a.impactFactor : -1;
      const ib = typeof b.impactFactor === "number" ? b.impactFactor : -1;
      return ib - ia;
    });

    return list;
  }

  // ---------- 渲染 ----------
  function render() {
    const preCat = applyFilters(true);
    renderCategoryCounts(preCat);
    const list = applyFilters();

    const listEl = $("paper-list");
    listEl.innerHTML = "";

    const emptyEl = $("empty-state");
    if (!list.length) {
      emptyEl.classList.remove("hidden");
      $("load-more").classList.add("hidden");
      renderTabs();
      syncMobileUI();
      return;
    }
    emptyEl.classList.add("hidden");

    const shown = list.slice(0, state.shown);
    const mobile = isMobile();
    for (const p of shown) listEl.appendChild(mobile ? renderCardMobile(p) : renderCard(p));

    const remain = list.length - shown.length;
    const moreEl = $("load-more");
    if (remain > 0) {
      moreEl.classList.remove("hidden");
      $("remain-count").textContent = remain;
    } else {
      moreEl.classList.add("hidden");
    }
    renderTabs();
    syncMobileUI();
  }

  function renderTabs() {
    const n = authManager ? authManager.bookmarksMap.size : 0;
    $("bookmark-count").textContent = n > 0 ? `(${n})` : "";
    $("tab-daily").classList.toggle("active", state.tab === "daily");
    $("tab-bookmarks").classList.toggle("active", state.tab === "bookmarks");
  }

  function renderCategoryCounts(preCatList) {
    const counts = {};
    for (const p of preCatList) {
      const cat = p.category || "其他前沿";
      counts[cat] = (counts[cat] || 0) + 1;
    }
    document.querySelectorAll(".cat-count, .m-cat-count").forEach((el) => {
      const cat = el.getAttribute("data-count-for");
      el.textContent = counts[cat] || 0;
    });
  }

  function ifBadge(p) {
    if (p.isPreprint) {
      return '<span class="badge badge-preprint">预印本</span>';
    }
    if (typeof p.impactFactor === "number") {
      return p.ifEstimated
        ? `<span class="badge badge-if-est" title="来自 OpenAlex 2 年篇均被引的估算值">IF ~${p.impactFactor} 估</span>`
        : `<span class="badge badge-if">IF ${p.impactFactor}</span>`;
    }
    return "";
  }

  function renderCard(p) {
    const card = document.createElement("div");
    card.className = "paper-card bg-white rounded-xl border border-slate-200 shadow-sm p-4 flex flex-col gap-2";

    const groupBadges = (p.groups || [])
      .map((g) =>
        g.role === "本组主导"
          ? `<span class="badge badge-lead">${esc(g.name)} · 本组主导</span>`
          : `<span class="badge badge-coop">${esc(g.name)} · 合作参与</span>`
      )
      .join("");

    const cat = p.category || "其他前沿";
    const tagLine = (p.tags && p.tags.length)
      ? `<div class="text-xs text-slate-400">🏷 ${p.tags.map(esc).join(" · ")}</div>`
      : "";

    // 有中文翻译时标题下方柔和展示一行小字
    const titleZhLine = (p.titleZh || "").trim()
      ? `<div class="card-title-zh" title="${esc(p.titleZh)}">${esc(p.titleZh)}</div>`
      : "";

    const isMarked = authManager ? authManager.isBookmarked(p.id) : false;

    card.innerHTML = `
      <div class="flex flex-wrap gap-1.5">
        ${groupBadges}
        ${ifBadge(p)}
        <span class="badge badge-cat">${esc(cat)}</span>
      </div>
      <div class="paper-title paper-title-click text-[15px] font-semibold leading-snug text-slate-900 hover:text-indigo-700"
           title="${esc(p.title)}">
        ${esc(p.title)}
      </div>
      ${titleZhLine}
      <div class="text-xs text-slate-500 flex flex-wrap items-center gap-x-1.5">
        <span class="badge-journal">${esc(p.journal || "")}</span>
        <span>·</span><span>${esc(p.date || "")}</span>
      </div>
      ${p.authors ? `<div class="text-xs text-slate-400 truncate" title="${esc(p.authors)}">${esc(p.authors)}</div>` : ""}
      ${tagLine}
      <div class="flex flex-wrap gap-1 mt-auto pt-1.5 border-t border-slate-100">
        <button data-act="mark" class="card-action${isMarked ? " bookmarked" : ""}">
          ${isMarked ? "★ 已收藏" : "☆ 收藏"}
        </button>
        <button data-act="bib" class="card-action">📋 复制 BibTeX</button>
        <button data-act="detail" class="card-action">查看详情 →</button>
      </div>
    `;

    // 整卡可点击进入站内详情子页面（不再直接跳外网）
    card.addEventListener("click", () => openPaperDetail(p.id));

    // 卡片按钮（全部阻止冒泡，避免误触进详情）
    card.querySelectorAll("button[data-act]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const act = btn.getAttribute("data-act");
        if (act === "mark") onToggleBookmark(p, btn);
        if (act === "bib") copyBibTeX(p, btn);
        if (act === "detail") openPaperDetail(p.id);
      });
    });

    return card;
  }

  // ---------- 手机端：紧凑卡片 / 工具栏 / 筛选抽屉 ----------
  function ifBadgeMobile(p) {
    if (p.isPreprint) return '<span class="m-badge m-badge-preprint">预印本</span>';
    if (typeof p.impactFactor === "number") {
      return p.ifEstimated
        ? `<span class="m-badge m-badge-if-est">IF ~${p.impactFactor}</span>`
        : `<span class="m-badge m-badge-if">IF ${p.impactFactor}</span>`;
    }
    return "";
  }

  // 手机端卡片：中文标题为主 + 期刊/日期一行 + 右侧星标收藏，整卡点开详情
  function renderCardMobile(p) {
    const card = document.createElement("article");
    card.className = "m-card";

    const badges = [ifBadgeMobile(p)];
    const lead = (p.groups || []).find((g) => g.role === "本组主导");
    if (lead) badges.push('<span class="m-badge m-badge-lead">本组主导</span>');
    else if ((p.groups || []).length) badges.push('<span class="m-badge m-badge-coop">合作参与</span>');
    badges.push(`<span class="m-badge m-badge-cat">${esc(p.category || "其他前沿")}</span>`);

    const title = (p.titleZh || "").trim() || p.title || "";
    const metaLine = [p.journal, p.date].filter(Boolean).join(" · ");
    const isMarked = authManager ? authManager.isBookmarked(p.id) : false;

    card.innerHTML = `
      <div class="m-card-body">
        <div class="m-card-badges">${badges.join("")}</div>
        <div class="m-card-title">${esc(title)}</div>
        <div class="m-card-meta">${esc(metaLine)}</div>
      </div>
      <button class="m-card-star${isMarked ? " bookmarked" : ""}" data-act="mark"
              aria-label="${isMarked ? "取消收藏" : "收藏"}">${isMarked ? "★" : "☆"}</button>
    `;

    card.addEventListener("click", (ev) => {
      const star = ev.target.closest("[data-act='mark']");
      if (star) {
        ev.stopPropagation();
        onToggleBookmark(p, star);
        return;
      }
      openPaperDetail(p.id);
    });

    return card;
  }

  // 统一刷新「收藏」按钮外观（卡片文字版 / 星标版 / 详情底部图标版都走这里）
  function paintMarkButton(btn, marked) {
    if (!btn) return;
    btn.classList.toggle("bookmarked", marked);
    const span = btn.querySelector("span");
    if (span) {
      span.textContent = marked ? "已收藏" : "收藏";
      return;
    }
    if (btn.classList.contains("m-card-star")) {
      btn.textContent = marked ? "★" : "☆";
      btn.setAttribute("aria-label", marked ? "取消收藏" : "收藏");
      return;
    }
    btn.textContent = marked ? "★ 已收藏" : "☆ 收藏";
  }

  // 当前生效的筛选项个数（手机端「筛选」按钮上的小红点数字）
  function activeFilterCount() {
    let n = 0;
    if (state.group) n++;
    if (state.ifMode !== "all" || state.ifMin != null) n++;
    if (state.dateMode !== "all") n++;
    if (state.sort !== "date") n++;
    return n;
  }

  function syncMobileUI() {
    if (!isMobile()) return;

    // 把顶栏实际高度写进 CSS 变量，搜索条才能严丝合缝地贴住顶栏
    const hdr = document.querySelector("header");
    if (hdr) document.documentElement.style.setProperty("--hdr-h", hdr.offsetHeight + "px");

    document.querySelectorAll("#m-cat-tabs .m-cat").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-cat") === state.category);
    });

    const ms = $("m-search");
    if (ms && document.activeElement !== ms && ms.value !== state.query) ms.value = state.query;

    const clearBtn = $("m-search-clear");
    if (clearBtn) clearBtn.classList.toggle("hidden", !state.query);

    const n = activeFilterCount();
    const badge = $("m-filter-count");
    const btn = $("m-filter-btn");
    if (badge) {
      badge.textContent = n;
      badge.classList.toggle("hidden", n === 0);
    }
    if (btn) btn.classList.toggle("active", n > 0);
  }

  const DATE_OPTIONS_M = [
    ["all", "全部时间"],
    ["7", "近 7 天"],
    ["30", "近 1 月"],
    ["90", "近 3 月"],
    ["182", "近半年"],
    ["365", "近 1 年"],
    ["1095", "近 3 年"],
  ];

  function renderMobileSheet() {
    const body = $("m-sheet-body");
    if (!body) return;

    // 课题组按篇数从多到少排，篇数来自「主列表 + 历史归档」
    const counts = {};
    for (const p of papers) {
      for (const g of p.groups || []) counts[g.groupId] = (counts[g.groupId] || 0) + 1;
    }
    const groupRows = groups
      .map((g) => ({ g, n: counts[g.groupId] || 0 }))
      .filter(({ n }) => n > 0)
      .sort((a, b) => b.n - a.n || String(a.g.name).localeCompare(String(b.g.name)))
      .map(
        ({ g, n }) => `
        <button class="m-opt${state.group === g.groupId ? " active" : ""}" data-gid="${esc(g.groupId)}">
          <span class="m-opt-name">${esc(g.name)}</span>
          <span class="m-opt-count">${n}</span>
        </button>`
      )
      .join("");

    const ifChips = [
      ["all", "不限"],
      ["30", "≥30"],
      ["15", "≥15"],
      ["10", "≥10"],
      ["lt10", "<10"],
      ["preprint", "预印本"],
    ]
      .map(
        ([v, label]) =>
          `<button class="m-chip${state.ifMode === v && state.ifMin == null ? " active" : ""}" data-if="${v}">${label}</button>`
      )
      .join("");

    const dateChips = DATE_OPTIONS_M.map(
      ([v, label]) =>
        `<button class="m-chip${state.dateMode === v ? " active" : ""}" data-date="${v}">${label}</button>`
    ).join("");

    const sortChips = [
      ["date", "最新优先"],
      ["if", "IF 从高到低"],
    ]
      .map(
        ([v, label]) =>
          `<button class="m-chip${state.sort === v ? " active" : ""}" data-sort="${v}">${label}</button>`
      )
      .join("");

    body.innerHTML = `
      <section class="m-sec">
        <div class="m-sec-title">课题组</div>
        <div class="m-group-search">
          <input id="m-group-search" class="m-input" type="search" placeholder="搜索课题组（学校 / 老师）" autocomplete="off">
        </div>
        <div class="m-opt-list" id="m-group-list">
          <button class="m-opt${state.group ? "" : " active"}" data-gid="">
            <span class="m-opt-name">全部课题组</span>
            <span class="m-opt-count">${currentSourceList().length}</span>
          </button>
          ${groupRows || '<div class="m-opt-empty">暂无课题组数据</div>'}
        </div>
        <label id="m-lead-wrap" class="m-check${state.group ? "" : " hidden"}">
          <input type="checkbox" id="m-lead-only"${state.leadOnly ? " checked" : ""}>
          <span>仅看本组主导</span>
        </label>
      </section>

      <section class="m-sec">
        <div class="m-sec-title">影响因子</div>
        <div class="m-chips" id="m-if-chips">${ifChips}</div>
        <div style="margin-top:10px">
          <input id="m-if-min" class="m-input" type="number" inputmode="decimal" min="0" step="0.5"
                 placeholder="自定义最低 IF，例如 8.5" value="${state.ifMin == null ? "" : esc(state.ifMin)}">
        </div>
      </section>

      <section class="m-sec">
        <div class="m-sec-title">时间范围</div>
        <div class="m-chips" id="m-date-chips">
          ${dateChips}
          <button class="m-chip${state.dateMode === "exact" ? " active" : ""}" data-date="exact">具体某天</button>
        </div>
        <div id="m-date-exact-wrap" style="margin-top:10px;${state.dateMode === "exact" ? "" : "display:none"}">
          <input id="m-date-exact" class="m-input" type="date" value="${esc(state.dateExact)}">
        </div>
      </section>

      <section class="m-sec">
        <div class="m-sec-title">排序</div>
        <div class="m-chips" id="m-sort-chips">${sortChips}</div>
        <p class="m-sec-note">${meta.lastUpdated ? `数据更新至 ${esc(meta.lastUpdated)}` : ""}${meta.lastUpdated ? " · " : ""}共 ${papers.length} 篇${
      archivedCount > 0 ? `（含历史归档 ${archivedCount} 篇）` : ""
    }${authManager && !authManager.isCloudEnabled ? " · 收藏仅存本机" : ""}</p>
      </section>
    `;

    updateSheetSummary();
  }

  function updateSheetSummary() {
    const applyBtn = $("m-sheet-apply");
    if (!applyBtn) return;
    const n = applyFilters().length;
    applyBtn.textContent = n ? `查看 ${n} 篇` : "没有符合条件的文献";
  }

  function openSheet() {
    const sheet = $("m-sheet");
    if (!sheet) return;
    renderMobileSheet();
    sheet.hidden = false;
    document.body.classList.add("sheet-open");
    requestAnimationFrame(() => sheet.classList.add("open"));
  }

  function closeSheet(immediate) {
    const sheet = $("m-sheet");
    if (!sheet || sheet.hidden) return;
    sheet.classList.remove("open");
    document.body.classList.remove("sheet-open");
    if (immediate) {
      sheet.hidden = true;
      return;
    }
    setTimeout(() => {
      if (!sheet.classList.contains("open")) sheet.hidden = true;
    }, 280);
  }

  // 抽屉里任何一次改动：立即更新列表并把选中态刷新到 DOM 上（不整块重渲染，避免丢焦点）
  function afterSheetChange() {
    state.shown = pageSize();
    render();
    renderTabs();
    updateSheetSummary();
    if (isMobile()) syncMobileUI();
  }

  function bindMobileUI() {
    const mSearch = $("m-search");
    if (mSearch) {
      mSearch.addEventListener("input", (e) => {
        clearTimeout(searchTimer);
        const v = e.target.value;
        searchTimer = setTimeout(() => {
          state.query = v.trim();
          state.shown = pageSize();
          render();
        }, 220);
      });
      mSearch.addEventListener("keydown", (e) => {
        if (e.key === "Enter") e.target.blur();
      });
    }

    const clearBtn = $("m-search-clear");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        const ms = $("m-search");
        if (ms) ms.value = "";
        state.query = "";
        state.shown = pageSize();
        render();
      });
    }

    const catTabs = $("m-cat-tabs");
    if (catTabs) {
      catTabs.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-cat]");
        if (!btn) return;
        state.category = btn.getAttribute("data-cat");
        state.shown = pageSize();
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    }

    const filterBtn = $("m-filter-btn");
    if (filterBtn) filterBtn.addEventListener("click", openSheet);
    const sheet = $("m-sheet");
    if (sheet) {
      sheet.addEventListener("click", (e) => {
        if (e.target.closest("[data-sheet-close]")) closeSheet();
      });
    }
    const doneBtn = $("m-sheet-done");
    if (doneBtn) doneBtn.addEventListener("click", () => closeSheet());
    const applyBtn = $("m-sheet-apply");
    if (applyBtn) applyBtn.addEventListener("click", () => closeSheet());
    const resetBtn = $("m-sheet-reset");
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        state.group = "";
        state.leadOnly = false;
        state.ifMode = "all";
        state.ifMin = null;
        state.dateMode = "all";
        state.dateExact = "";
        state.sort = "date";
        state.category = "";
        state.query = "";
        const ms = $("m-search");
        if (ms) ms.value = "";
        state.shown = pageSize();
        renderMobileSheet();
        afterSheetChange();
      });
    }

    const sheetBody = $("m-sheet-body");
    if (sheetBody) {
      sheetBody.addEventListener("click", (e) => {
        const opt = e.target.closest(".m-opt[data-gid]");
        if (opt) {
          state.group = opt.getAttribute("data-gid");
          if (!state.group) state.leadOnly = false;
          sheetBody.querySelectorAll(".m-opt[data-gid]").forEach((b) => {
            b.classList.toggle("active", b === opt);
          });
          const leadWrap = $("m-lead-wrap");
          if (leadWrap) leadWrap.classList.toggle("hidden", !state.group);
          const leadBox = $("m-lead-only");
          if (leadBox) leadBox.checked = state.leadOnly;
          afterSheetChange();
          return;
        }

        const ifChip = e.target.closest(".m-chip[data-if]");
        if (ifChip) {
          state.ifMode = ifChip.getAttribute("data-if");
          state.ifMin = null;
          const ifMin = $("m-if-min");
          if (ifMin) ifMin.value = "";
          sheetBody.querySelectorAll(".m-chip[data-if]").forEach((b) => {
            b.classList.toggle("active", b === ifChip);
          });
          afterSheetChange();
          return;
        }

        const dateChip = e.target.closest(".m-chip[data-date]");
        if (dateChip) {
          state.dateMode = dateChip.getAttribute("data-date");
          sheetBody.querySelectorAll(".m-chip[data-date]").forEach((b) => {
            b.classList.toggle("active", b === dateChip);
          });
          const wrap = $("m-date-exact-wrap");
          if (wrap) wrap.style.display = state.dateMode === "exact" ? "" : "none";
          // 选「具体某天」但还没填日期时，先默认今天，免得列表突然空掉
          if (state.dateMode === "exact" && !state.dateExact) {
            state.dateExact = new Date().toISOString().slice(0, 10);
            const di = $("m-date-exact");
            if (di) di.value = state.dateExact;
          }
          afterSheetChange();
          return;
        }

        const sortChip = e.target.closest(".m-chip[data-sort]");
        if (sortChip) {
          state.sort = sortChip.getAttribute("data-sort");
          sheetBody.querySelectorAll(".m-chip[data-sort]").forEach((b) => {
            b.classList.toggle("active", b === sortChip);
          });
          afterSheetChange();
        }
      });

      sheetBody.addEventListener("input", (e) => {
        const t = e.target;
        if (t.id === "m-group-search") {
          const q = t.value.trim().toLowerCase();
          sheetBody.querySelectorAll("#m-group-list .m-opt[data-gid]").forEach((b) => {
            const gid = b.getAttribute("data-gid");
            if (!gid) return; // 「全部课题组」常驻
            b.style.display = !q || b.textContent.toLowerCase().includes(q) ? "" : "none";
          });
        } else if (t.id === "m-if-min") {
          state.ifMin = t.value === "" ? null : Number(t.value);
          if (state.ifMin != null) {
            sheetBody.querySelectorAll(".m-chip[data-if]").forEach((b) => b.classList.remove("active"));
          } else {
            sheetBody.querySelectorAll(".m-chip[data-if]").forEach((b) => {
              b.classList.toggle("active", b.getAttribute("data-if") === state.ifMode);
            });
          }
          afterSheetChange();
        } else if (t.id === "m-date-exact") {
          state.dateExact = t.value;
          afterSheetChange();
        }
      });

      sheetBody.addEventListener("change", (e) => {
        if (e.target.id === "m-lead-only") {
          state.leadOnly = e.target.checked;
          afterSheetChange();
        }
      });
    }

    // 屏幕旋转 / 窗口拉伸跨过断点时，重排布局并刷新详情页（电脑↔手机两套版式）
    const onViewportChange = () => {
      const now = isMobile();
      if (now === lastIsMobile) return;
      lastIsMobile = now;
      if (!now) closeSheet(true);
      document.body.classList.toggle("detail-open", now && Boolean(detailState.currentPaperId));
      state.shown = pageSize();
      render();
      if (detailState.currentPaperId && detailPaper) renderDetailPage(detailPaper);
    };
    if (MOBILE_MQ.addEventListener) MOBILE_MQ.addEventListener("change", onViewportChange);
    else if (MOBILE_MQ.addListener) MOBILE_MQ.addListener(onViewportChange);

    // 地址栏收起/展开、横竖屏切换都会改变顶栏高度，重新量一次
    window.addEventListener("resize", () => {
      if (!isMobile()) return;
      const hdr = document.querySelector("header");
      if (hdr) document.documentElement.style.setProperty("--hdr-h", hdr.offsetHeight + "px");
    });
  }

  // ---------- 收藏 ----------
  async function onToggleBookmark(p, btn) {
    if (!authManager) return;
    try {
      await authManager.toggleBookmark(p);
      // onChange 回调会统一刷新；这里立即更新按钮手感
      paintMarkButton(btn, authManager.isBookmarked(p.id));
    } catch (err) {
      if (err && (err.code === "REQUIRE_LOGIN" || /REQUIRE_LOGIN/.test(err.message || ""))) {
        state.pendingPaper = p;
        openModal("login-modal");
      } else {
        alert("收藏操作失败：" + ((err && err.message) || err));
      }
    }
  }

  function onAuthChange() {
    renderAccount();
    render();
    // 登录成功后补执行刚才被拦下的收藏
    if (state.pendingPaper && authManager && authManager.user) {
      const p = state.pendingPaper;
      state.pendingPaper = null;
      authManager.toggleBookmark(p).catch(() => {});
    }
    // 正在详情页时，同步刷新收藏按钮状态
    if (detailState.currentPaperId && detailPaper) {
      renderDetailPage(detailPaper);
    }
  }

  // ---------- BibTeX ----------
  function toBibTeX(p) {
    const year = (p.date || "").slice(0, 4);
    const key = `optodaily_${year || "n.d."}_${String(p.id || "").replace(/\W/g, "")}`;
    const lines = [
      `@article{${key},`,
      `  title   = {${p.title || ""}},`,
    ];
    if (p.authors) {
      lines.push(`  author  = {${p.authors.replace(/ et al\.$/, "")}},`);
    }
    if (p.journal) lines.push(`  journal = {${p.journal}},`);
    if (year) lines.push(`  year    = {${year}},`);
    if (p.doi) lines.push(`  doi     = {${p.doi}},`);
    if (p.url) lines.push(`  url     = {${p.url}}`);
    return lines.join("\n") + "\n}";
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    }
  }

  function copyBibTeX(p, btn) {
    copyText(toBibTeX(p)).then((ok) => {
      // 手机端底部操作栏的按钮内部是 svg + span，只改文字那层，别把图标抹掉
      const label = btn.querySelector("span") || btn;
      const old = label.textContent;
      label.textContent = ok ? "✅ 已复制" : "❌ 复制失败";
      setTimeout(() => (label.textContent = old), 1200);
    });
  }

  // ---------- 详情子页面（Hash 路由 #/paper/<id>） ----------
  const detailState = {
    lastListScrollY: 0,       // 进入详情前的列表滚动位置，返回时恢复
    currentPaperId: null,
  };
  let detailPaper = null;

  // 找文献：优先主库（含历史归档合并），再兜底收藏快照（防止老收藏打不开）
  function findPaperById(paperId) {
    const inMain = papers.find((p) => p.id === paperId);
    if (inMain) return inMain;
    if (authManager) {
      const inSaved = authManager.getBookmarkedPapers().find((p) => p.id === paperId);
      if (inSaved) return inSaved;
    }
    return null;
  }

  function openPaperDetail(paperId) {
    detailState.lastListScrollY = window.scrollY || 0;
    window.location.hash = `#/paper/${encodeURIComponent(paperId)}`;
  }

  function closePaperDetail() {
    if ((window.location.hash || "").startsWith("#/paper/")) {
      window.location.hash = "#/";
    }
  }

  function handleRouteChange() {
    const hash = window.location.hash || "";
    const listView = $("list-view");
    const detailView = $("detail-view");
    if (!listView || !detailView) return;

    if (hash.startsWith("#/paper/")) {
      const paperId = decodeURIComponent(hash.slice("#/paper/".length));
      const paper = findPaperById(paperId);
      if (!paper) {
        window.location.hash = "#/";
        return;
      }
      detailState.currentPaperId = paperId;
      listView.classList.add("hidden");
      detailView.classList.remove("hidden");
      // 手机端进详情：隐藏顶栏（顶部空间全给正文），底部换成固定操作栏
      closeSheet(true);
      document.body.classList.toggle("detail-open", isMobile());
      renderDetailPage(paper);
      window.scrollTo({ top: 0, behavior: "instant" });
    } else {
      detailState.currentPaperId = null;
      detailPaper = null;
      document.body.classList.remove("detail-open");
      detailView.classList.add("hidden");
      listView.classList.remove("hidden");
      window.scrollTo({ top: detailState.lastListScrollY || 0, behavior: "instant" });
    }
  }

  // 详情页固定中英对照 —— 无翻译时温和回退英文并提示，绝不出空白
  function renderTranslatedBlocks(paper) {
    const hasZhTitle = Boolean((paper.titleZh || "").trim());
    const hasZhAbs = Boolean((paper.abstractZh || "").trim());
    const hasAnyZh = hasZhTitle || hasZhAbs;

    let titleHtml = "";
    let abstractHtml = "";

    if (hasAnyZh) {
      titleHtml = `<h1 class="detail-title">${esc(paper.titleZh || paper.title)}</h1>
                   <p class="detail-subtitle">${esc(paper.title)}</p>`;
      abstractHtml = `
        <div class="bilingual-block">
          <div class="bilingual-label">中文翻译</div>
          <p class="detail-abstract-text">${esc(paper.abstractZh || "暂无中文摘要翻译。")}</p>
        </div>
        <div class="bilingual-block">
          <div class="bilingual-label">English Abstract</div>
          <p class="detail-abstract-text">${esc(paper.abstract || "No abstract available.")}</p>
        </div>`;
    } else {
      titleHtml = `<h1 class="detail-title">${esc(paper.title)}</h1>`;
      abstractHtml = `<div class="detail-notice">该篇文献暂未生成中文翻译，当前显示英文原文。</div>
        <p class="detail-abstract-text">${esc(paper.abstract || "No abstract available.")}</p>`;
    }

    return { titleHtml, abstractHtml, hasAnyZh };
  }

  // 手机端摘要：中文整段优先，英文收进可点开的折叠块
  function mobileAbstractHtml(paper) {
    const hasZhAbs = Boolean((paper.abstractZh || "").trim());
    const en = (paper.abstract || "").trim();

    if (!hasZhAbs) {
      return `<div class="detail-notice">该篇文献暂未生成中文翻译，下面直接显示英文原文。</div>
        <p class="detail-abstract-text">${esc(en || "No abstract available.")}</p>`;
    }

    const cn = `<div class="bilingual-block">
        <div class="bilingual-label">中文翻译</div>
        <p class="detail-abstract-text">${esc(paper.abstractZh)}</p>
      </div>`;

    if (!en) return cn;

    return (
      cn +
      `<details class="m-abs-en">
        <summary>English Abstract</summary>
        <div class="m-abs-en-body">${esc(en)}</div>
      </details>`
    );
  }

  function renderDetailPage(paper) {
    detailPaper = paper;
    const body = $("detail-body");
    const marked = authManager ? authManager.isBookmarked(paper.id) : false;

    const groupBadges = (paper.groups || [])
      .map((g) =>
        g.role === "本组主导"
          ? `<span class="badge badge-lead">${esc(g.name)} · 本组主导</span>`
          : `<span class="badge badge-coop">${esc(g.name)} · 合作参与</span>`
      )
      .join("");

    const cat = paper.category || "其他前沿";
    const tags = (paper.tags || []).map((t) => `<span class="tag-pill">#${esc(t)}</span>`).join("");
    const { titleHtml, abstractHtml } = renderTranslatedBlocks(paper);
    // 手机端：中文整段在前，英文摘要收进「点开再看」，避免一屏全是英文
    const abstractBlock = isMobile() ? mobileAbstractHtml(paper) : abstractHtml;

    body.innerHTML = `
      <article class="detail-card">
        <div class="flex flex-wrap gap-1.5">
          ${groupBadges}
          ${ifBadge(paper)}
          <span class="badge badge-cat">${esc(cat)}</span>
        </div>
        <div id="detail-title-zone">${titleHtml}</div>

        <div class="detail-meta">
          ${paper.authors ? `<div class="detail-authors" title="${esc(paper.authors)}">👥 ${esc(paper.authors)}</div>` : ""}
          <div class="detail-meta-row">
            ${paper.journal ? `<span class="badge-journal">${esc(paper.journal)}</span>` : ""}
            ${paper.issn ? `<span class="detail-meta-item">ISSN ${esc(paper.issn)}</span>` : ""}
            ${paper.doi ? `<a class="detail-doi" href="https://doi.org/${esc(paper.doi)}" target="_blank" rel="noopener noreferrer">DOI: ${esc(paper.doi)}</a>` : ""}
            ${paper.date ? `<span class="detail-meta-item">📅 ${esc(paper.date)}</span>` : ""}
          </div>
        </div>

        <div class="detail-abstract" id="detail-abstract-zone">${abstractBlock}</div>

        ${tags ? `<div class="detail-tags">${tags}</div>` : ""}

        <div class="detail-actions">
          <a class="detail-primary-btn" href="${esc(paper.url || "#")}" target="_blank" rel="noopener noreferrer">
            前往文献原文 ↗
          </a>
          <button id="detail-mark" class="card-action detail-secondary-btn${marked ? " bookmarked" : ""}">
            ${marked ? "★ 已收藏" : "☆ 收藏"}
          </button>
          <button id="detail-bib" class="card-action detail-secondary-btn">📋 复制 BibTeX</button>
        </div>
      </article>
    `;

    const markBtn = $("detail-mark");
    if (markBtn) markBtn.addEventListener("click", () => onToggleBookmark(paper, markBtn));
    const bibBtn = $("detail-bib");
    if (bibBtn) bibBtn.addEventListener("click", () => copyBibTeX(paper, bibBtn));

    // 手机端底部固定栏：收藏状态 + 原文链接
    const barMark = $("m-detail-mark");
    if (barMark) paintMarkButton(barMark, marked);
    const barOrigin = $("m-detail-origin");
    if (barOrigin) barOrigin.href = paper.url || "#";
  }

  // 详情视图的返回按钮，只绑定一次
  function bindDetailControls() {
    const backBtn = $("detail-back");
    if (backBtn) backBtn.addEventListener("click", closePaperDetail);

    // 手机端底部固定操作栏（电脑端该栏隐藏，事件挂着也无害）
    const barMark = $("m-detail-mark");
    if (barMark) {
      barMark.addEventListener("click", () => {
        if (detailPaper) onToggleBookmark(detailPaper, barMark);
      });
    }
    const barCopy = $("m-detail-copy");
    if (barCopy) {
      barCopy.addEventListener("click", () => {
        if (detailPaper) copyBibTeX(detailPaper, barCopy);
      });
    }
  }

  window.addEventListener("hashchange", handleRouteChange);

  // ---------- 账号区 / 弹窗 ----------
  function renderAccount() {
    const area = $("account-area");
    const mobile = isMobile();
    if (!authManager || !authManager.isCloudEnabled) {
      area.innerHTML = mobile
        ? `<span class="text-xs text-slate-400 account-btn">💾 本地</span>`
        : `<span class="text-xs text-slate-400 account-btn">💾 本地模式 · 收藏存于浏览器</span>`;
      $("local-mode-tip").classList.remove("hidden");
      return;
    }
    $("local-mode-tip").classList.add("hidden");
    if (authManager.user) {
      const email = esc(authManager.user.email || "");
      area.innerHTML = mobile
        ? `<button id="btn-logout" class="account-btn border border-slate-300 rounded-lg">退出</button>`
        : `
        <span class="text-xs text-slate-500">📧 ${email}</span>
        <button id="btn-logout" class="account-btn border border-slate-300 rounded-lg hover:bg-slate-50">退出</button>`;
      $("btn-logout").addEventListener("click", () => authManager.signOut());
    } else {
      area.innerHTML = `<button id="btn-login" class="account-btn bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg hover:bg-indigo-100">${mobile ? "登录" : "受邀登录"}</button>`;
      $("btn-login").addEventListener("click", () => openModal("login-modal"));
    }
  }

  function openModal(id) {
    $(id).classList.remove("hidden");
  }
  function closeModal(id) {
    $(id).classList.add("hidden");
  }

  function bindAuthModals() {
    $("login-cancel").addEventListener("click", () => {
      closeModal("login-modal");
      state.pendingPaper = null;
    });
    $("login-submit").addEventListener("click", async () => {
      const errEl = $("login-error");
      errEl.classList.add("hidden");
      const email = $("login-email").value.trim();
      const password = $("login-password").value;
      if (!email || !password) {
        errEl.textContent = "请输入邮箱和密码";
        errEl.classList.remove("hidden");
        return;
      }
      try {
        await authManager.signIn(email, password);
        closeModal("login-modal");
        $("login-password").value = "";
      } catch (err) {
        errEl.textContent = "登录失败：" + ((err && err.message) || err);
        errEl.classList.remove("hidden");
      }
    });
    $("login-password").addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("login-submit").click();
    });
    $("forgot-password").addEventListener("click", async () => {
      const errEl = $("login-error");
      const email = $("login-email").value.trim();
      if (!email) {
        errEl.textContent = "请先在上方输入你的受邀邮箱，再点「忘记密码」";
        errEl.classList.remove("hidden");
        return;
      }
      try {
        await authManager.sendPasswordReset(email);
        errEl.textContent = "重置邮件已发送（若该邮箱为受邀账号，请查收）";
        errEl.classList.remove("hidden");
        errEl.classList.add("text-green-600");
      } catch (err) {
        errEl.textContent = "发送失败：" + ((err && err.message) || err);
        errEl.classList.remove("hidden");
      }
    });

    $("setup-cancel").addEventListener("click", () => closeModal("password-setup-modal"));
    $("setup-submit").addEventListener("click", async () => {
      const errEl = $("setup-error");
      errEl.classList.add("hidden");
      const pw = $("setup-password").value;
      const pw2 = $("setup-password-confirm").value;
      if (pw.length < 6) {
        errEl.textContent = "密码至少 6 位";
        errEl.classList.remove("hidden");
        return;
      }
      if (pw !== pw2) {
        errEl.textContent = "两次输入的密码不一致";
        errEl.classList.remove("hidden");
        return;
      }
      try {
        await authManager.setInitialOrNewPassword(pw);
        closeModal("password-setup-modal");
        $("setup-password").value = "";
        $("setup-password-confirm").value = "";
      } catch (err) {
        errEl.textContent = "设置失败：" + ((err && err.message) || err);
        errEl.classList.remove("hidden");
      }
    });

    // 点击遮罩关闭
    ["login-modal", "password-setup-modal"].forEach((id) => {
      $(id).addEventListener("click", (e) => {
        if (e.target === $(id)) {
          closeModal(id);
          if (id === "login-modal") state.pendingPaper = null;
        }
      });
    });
  }

  // ---------- 筛选控件事件 ----------
  function buildGroupOptions() {
    const sel = $("filter-group");
    // 归档补加载完成后会再跑一次：先清掉上次的分组，避免重复堆叠
    sel.querySelectorAll("optgroup").forEach((n) => n.remove());
    const counts = {};
    for (const p of papers) {
      for (const g of p.groups || []) {
        counts[g.groupId] = (counts[g.groupId] || 0) + 1;
      }
    }
    const byRegion = {};
    for (const g of groups) {
      const region = g.region || "其他";
      (byRegion[region] = byRegion[region] || []).push(g);
    }
    for (const region of Object.keys(byRegion).sort()) {
      const og = document.createElement("optgroup");
      og.label = region;
      for (const g of byRegion[region]) {
        const opt = document.createElement("option");
        opt.value = g.groupId;
        opt.textContent = counts[g.groupId]
          ? `${g.name} · ${counts[g.groupId]} 篇`
          : g.name;
        og.appendChild(opt);
      }
      sel.appendChild(og);
    }
    // 重建后把当前选中的课题组还原回去（后台补归档会重跑一次本函数）
    sel.value = state.group || "";
  }

  function bindFilters() {
    $("tab-daily").addEventListener("click", () => {
      state.tab = "daily";
      state.shown = pageSize();
      closePaperDetail();
      render();
      window.scrollTo({ top: 0, behavior: "instant" });
    });
    $("tab-bookmarks").addEventListener("click", () => {
      state.tab = "bookmarks";
      state.shown = pageSize();
      closePaperDetail();
      render();
      window.scrollTo({ top: 0, behavior: "instant" });
    });

    $("filter-group").addEventListener("change", (e) => {
      state.group = e.target.value;
      $("lead-only-wrap").classList.toggle("hidden", !state.group);
      if (!state.group) state.leadOnly = false;
      state.shown = pageSize();
      render();
    });
    $("filter-lead-only").addEventListener("change", (e) => {
      state.leadOnly = e.target.checked;
      state.shown = pageSize();
      render();
    });

    $("if-chips").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-if]");
      if (!btn) return;
      state.ifMode = btn.getAttribute("data-if");
      state.ifMin = null;
      $("filter-if-min").value = "";
      state.shown = pageSize();
      render();
    });
    $("filter-if-min").addEventListener("input", (e) => {
      state.ifMin = e.target.value === "" ? null : Number(e.target.value);
      state.shown = pageSize();
      render();
    });

    $("filter-date").addEventListener("change", (e) => {
      state.dateMode = e.target.value;
      $("exact-date-wrap").classList.toggle("hidden", state.dateMode !== "exact");
      state.shown = pageSize();
      render();
    });
    $("filter-date-exact").addEventListener("change", (e) => {
      state.dateExact = e.target.value;
      state.shown = pageSize();
      render();
    });

    $("filter-sort").addEventListener("change", (e) => {
      state.sort = e.target.value;
      state.shown = pageSize();
      render();
    });

    $("filter-search").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      const v = e.target.value;
      searchTimer = setTimeout(() => {
        state.query = v.trim();
        state.shown = pageSize();
        render();
      }, 300);
    });

    $("category-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cat]");
      if (!btn) return;
      state.category = btn.getAttribute("data-cat");
      state.shown = pageSize();
      render();
    });

    $("load-more").addEventListener("click", () => {
      state.shown += PAGE_SIZE;
      render();
    });
  }

  function refreshChipStates() {
    document.querySelectorAll("#if-chips .if-chip").forEach((b) => {
      const active = b.getAttribute("data-if") === state.ifMode && state.ifMin == null;
      b.classList.toggle("active", active);
    });
    document.querySelectorAll("#category-tabs .cat-tab").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-cat") === state.category);
    });
  }

  // 原始 render 调用前后统一同步 chips/tab 选中态
  const _render = render;
  render = function () {
    _render();
    refreshChipStates();
  };

  // ---------- 启动 ----------
  async function init() {
    try {
      await loadAllData();
      buildGroupOptions();
    } catch (err) {
      const el = $("load-error");
      el.textContent =
        "数据加载失败：" + err.message +
        "。请先在仓库根目录运行 python -m scripts.run_daily 生成 data/papers.json，并用静态服务器打开 web/index.html。";
      el.classList.remove("hidden");
    }

    state.shown = pageSize();

    authManager = new window.AuthBookmarkManager(window.OPTODAILY_CONFIG || {});
    renderAccount();
    await authManager.init({
      onChange: onAuthChange,
      onInvitePasswordSetup: () => openModal("password-setup-modal"),
    });

    bindFilters();
    bindAuthModals();
    bindDetailControls();
    bindMobileUI();
    render();

    // 支持直接以 #/paper/<id> 打开详情（如收藏过的链接）；否则显示列表
    handleRouteChange();
    registerServiceWorker();

    // 历史归档（约 18 MB）在后台补：首屏先只等主列表（约 1 MB），归档回来后静默刷新，
    // 手机上不会卡在「一片空白等十几兆」的状态。
    mergeArchivePapers().then((changed) => {
      if (!changed) return;
      buildGroupOptions();
      render();
      if (detailState.currentPaperId && detailPaper) renderDetailPage(detailPaper);
    });
  }

  // 注册离线缓存（PWA）：第二次打开即使没网也能看已缓存的文献
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (location.protocol !== "https:" && location.hostname !== "localhost") return;
    navigator.serviceWorker.register("sw.js").catch(() => {
      /* 注册失败不影响正常浏览 */
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
