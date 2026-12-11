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

    // 历史归档合并：主列表 papers.json 只保留最近 180 天，
    // 更早的论文存放在 data/archive/<年>.json —— 合并后才是完整文献库。
    let archivedAdded = 0;
    try {
      const archived = await loadArchivePapers();
      const seen = new Set(papers.map((x) => x.id));
      for (const rec of archived) {
        if (rec && rec.id && !seen.has(rec.id)) {
          papers.push(rec);
          seen.add(rec.id);
          archivedAdded++;
        }
      }
      if (archivedAdded) {
        papers.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      }
    } catch (e) {
      /* 归档缺失或损坏时仅展示主列表，不影响使用 */
    }

    $("meta-updated").textContent = meta.lastUpdated
      ? `最近同步：${meta.lastUpdated} · 共 ${papers.length} 篇` +
        (archivedAdded > 0 ? `（含历史归档 ${archivedAdded} 篇）` : "")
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
      return;
    }
    emptyEl.classList.add("hidden");

    const shown = list.slice(0, state.shown);
    for (const p of shown) listEl.appendChild(renderCard(p));

    const remain = list.length - shown.length;
    const moreEl = $("load-more");
    if (remain > 0) {
      moreEl.classList.remove("hidden");
      $("remain-count").textContent = remain;
    } else {
      moreEl.classList.add("hidden");
    }
    renderTabs();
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
    document.querySelectorAll(".cat-count").forEach((el) => {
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

  // ---------- 收藏 ----------
  async function onToggleBookmark(p, btn) {
    if (!authManager) return;
    try {
      await authManager.toggleBookmark(p);
      // onChange 回调会统一刷新；这里立即更新按钮手感
      const marked = authManager.isBookmarked(p.id);
      btn.textContent = marked ? "★ 已收藏" : "☆ 收藏";
      btn.classList.toggle("bookmarked", marked);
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
      const old = btn.textContent;
      btn.textContent = ok ? "✅ 已复制" : "❌ 复制失败";
      setTimeout(() => (btn.textContent = old), 1200);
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
      renderDetailPage(paper);
      window.scrollTo({ top: 0, behavior: "instant" });
    } else {
      detailState.currentPaperId = null;
      detailPaper = null;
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

        <div class="detail-abstract" id="detail-abstract-zone">${abstractHtml}</div>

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
  }

  // 详情视图的返回按钮，只绑定一次
  function bindDetailControls() {
    const backBtn = $("detail-back");
    if (backBtn) backBtn.addEventListener("click", closePaperDetail);
  }

  window.addEventListener("hashchange", handleRouteChange);

  // ---------- 账号区 / 弹窗 ----------
  function renderAccount() {
    const area = $("account-area");
    if (!authManager || !authManager.isCloudEnabled) {
      area.innerHTML = `<span class="text-xs text-slate-400 account-btn">💾 本地模式 · 收藏存于浏览器</span>`;
      $("local-mode-tip").classList.remove("hidden");
      return;
    }
    $("local-mode-tip").classList.add("hidden");
    if (authManager.user) {
      const email = esc(authManager.user.email || "");
      area.innerHTML = `
        <span class="text-xs text-slate-500">📧 ${email}</span>
        <button id="btn-logout" class="account-btn border border-slate-300 rounded-lg hover:bg-slate-50">退出</button>`;
      $("btn-logout").addEventListener("click", () => authManager.signOut());
    } else {
      area.innerHTML = `<button id="btn-login" class="account-btn bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg hover:bg-indigo-100">受邀登录</button>`;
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
    // 组下拉的篇数来自「主列表 + 历史归档」合并后的完整库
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
  }

  function bindFilters() {
    $("tab-daily").addEventListener("click", () => {
      state.tab = "daily";
      state.shown = PAGE_SIZE;
      closePaperDetail();
      render();
    });
    $("tab-bookmarks").addEventListener("click", () => {
      state.tab = "bookmarks";
      state.shown = PAGE_SIZE;
      closePaperDetail();
      render();
    });

    $("filter-group").addEventListener("change", (e) => {
      state.group = e.target.value;
      $("lead-only-wrap").classList.toggle("hidden", !state.group);
      if (!state.group) state.leadOnly = false;
      state.shown = PAGE_SIZE;
      render();
    });
    $("filter-lead-only").addEventListener("change", (e) => {
      state.leadOnly = e.target.checked;
      state.shown = PAGE_SIZE;
      render();
    });

    $("if-chips").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-if]");
      if (!btn) return;
      state.ifMode = btn.getAttribute("data-if");
      state.ifMin = null;
      $("filter-if-min").value = "";
      state.shown = PAGE_SIZE;
      render();
    });
    $("filter-if-min").addEventListener("input", (e) => {
      state.ifMin = e.target.value === "" ? null : Number(e.target.value);
      state.shown = PAGE_SIZE;
      render();
    });

    $("filter-date").addEventListener("change", (e) => {
      state.dateMode = e.target.value;
      $("exact-date-wrap").classList.toggle("hidden", state.dateMode !== "exact");
      state.shown = PAGE_SIZE;
      render();
    });
    $("filter-date-exact").addEventListener("change", (e) => {
      state.dateExact = e.target.value;
      state.shown = PAGE_SIZE;
      render();
    });

    $("filter-sort").addEventListener("change", (e) => {
      state.sort = e.target.value;
      state.shown = PAGE_SIZE;
      render();
    });

    $("filter-search").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      const v = e.target.value;
      searchTimer = setTimeout(() => {
        state.query = v.trim();
        state.shown = PAGE_SIZE;
        render();
      }, 300);
    });

    $("category-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cat]");
      if (!btn) return;
      state.category = btn.getAttribute("data-cat");
      state.shown = PAGE_SIZE;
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

    authManager = new window.AuthBookmarkManager(window.OPTODAILY_CONFIG || {});
    renderAccount();
    await authManager.init({
      onChange: onAuthChange,
      onInvitePasswordSetup: () => openModal("password-setup-modal"),
    });

    bindFilters();
    bindAuthModals();
    bindDetailControls();
    render();

    // 支持直接以 #/paper/<id> 打开详情（如收藏过的链接）；否则显示列表
    handleRouteChange();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
