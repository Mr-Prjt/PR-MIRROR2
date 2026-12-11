/**
 * OptoDaily 邀请制邮箱账号 + 云端收藏核心模块（Supabase v2）
 * - 仅支持受邀登录与受邀邮件首次设密（无公开注册）
 * - 收藏时自动保存 paper_snapshot，防止 180 天归档后失效
 * - 未配置 SUPABASE_URL / SUPABASE_ANON_KEY 时自动降级为 localStorage 本地收藏
 */
(function (global) {
  const LOCAL_KEY = "optodaily_local_bookmarks_v2";

  class AuthBookmarkManager {
    constructor(config = {}) {
      this.url = (config.SUPABASE_URL || "").trim();
      this.anonKey = (config.SUPABASE_ANON_KEY || "").trim();
      this.client = null;
      this.user = null;
      this.bookmarksMap = new Map(); // paper_id -> { paper_id, paper_snapshot, created_at }
      this.onChange = null;
      this.onInvitePasswordSetup = null;

      if (this.url && this.anonKey && global.supabase && global.supabase.createClient) {
        this.client = global.supabase.createClient(this.url, this.anonKey);
      }
    }

    get isCloudEnabled() {
      return Boolean(this.client);
    }

    async init({ onChange, onInvitePasswordSetup } = {}) {
      this.onChange = onChange || (() => {});
      this.onInvitePasswordSetup = onInvitePasswordSetup || (() => {});

      if (!this.isCloudEnabled) {
        this._loadLocal();
        this.onChange();
        return;
      }

      // 监听认证状态变化（包括受邀邮件点击跳转后的 PASSWORD_RECOVERY / SIGNED_IN）
      this.client.auth.onAuthStateChange(async (event, session) => {
        this.user = session ? session.user : null;
        if (event === "PASSWORD_RECOVERY" || this._isInviteRedirect()) {
          this.onInvitePasswordSetup();
        }
        await this.refreshBookmarks();
        this.onChange();
      });

      const { data } = await this.client.auth.getSession();
      this.user = data && data.session ? data.session.user : null;
      if (this._isInviteRedirect() && this.user) {
        this.onInvitePasswordSetup();
      }
      await this.refreshBookmarks();
      this.onChange();
    }

    _isInviteRedirect() {
      const hash = global.location ? global.location.hash || "" : "";
      return hash.includes("type=invite") || hash.includes("type=recovery");
    }

    async signIn(email, password) {
      if (!this.isCloudEnabled) throw new Error("未配置 Supabase 云端服务");
      const { error } = await this.client.auth.signInWithPassword({ email, password });
      if (error) throw error;
    }

    async setInitialOrNewPassword(newPassword) {
      if (!this.isCloudEnabled) throw new Error("未配置 Supabase 云端服务");
      const { error } = await this.client.auth.updateUser({ password: newPassword });
      if (error) throw error;
    }

    async sendPasswordReset(email) {
      if (!this.isCloudEnabled) throw new Error("未配置 Supabase 云端服务");
      const { error } = await this.client.auth.resetPasswordForEmail(email, {
        redirectTo: global.location.origin + global.location.pathname,
      });
      if (error) throw error;
    }

    async signOut() {
      if (!this.isCloudEnabled) return;
      await this.client.auth.signOut();
      this.user = null;
      this.bookmarksMap.clear();
      this.onChange();
    }

    async refreshBookmarks() {
      if (!this.isCloudEnabled) {
        this._loadLocal();
        return;
      }
      if (!this.user) {
        this.bookmarksMap.clear();
        return;
      }
      const { data, error } = await this.client
        .from("bookmarks")
        .select("paper_id, paper_snapshot, created_at")
        .order("created_at", { ascending: false });
      if (error) {
        console.error("[OptoDaily] Failed to load bookmarks:", error);
        return;
      }
      this.bookmarksMap.clear();
      (data || []).forEach((row) => {
        this.bookmarksMap.set(row.paper_id, row);
      });
    }

    isBookmarked(paperId) {
      return this.bookmarksMap.has(paperId);
    }

    getBookmarkedPapers() {
      return Array.from(this.bookmarksMap.values()).map((row) => row.paper_snapshot);
    }

    async toggleBookmark(paper) {
      const pid = paper.id;
      const already = this.isBookmarked(pid);

      if (!this.isCloudEnabled) {
        if (already) {
          this.bookmarksMap.delete(pid);
        } else {
          this.bookmarksMap.set(pid, {
            paper_id: pid,
            paper_snapshot: this._buildSnapshot(paper),
            created_at: new Date().toISOString(),
          });
        }
        this._saveLocal();
        this.onChange();
        return !already;
      }

      if (!this.user) {
        const err = new Error("REQUIRE_LOGIN");
        err.code = "REQUIRE_LOGIN";
        throw err;
      }

      if (already) {
        const { error } = await this.client
          .from("bookmarks")
          .delete()
          .eq("user_id", this.user.id)
          .eq("paper_id", pid);
        if (error) throw error;
        this.bookmarksMap.delete(pid);
      } else {
        const snapshot = this._buildSnapshot(paper);
        const { error } = await this.client.from("bookmarks").upsert(
          {
            user_id: this.user.id,
            paper_id: pid,
            paper_snapshot: snapshot,
          },
          { onConflict: "user_id,paper_id" }
        );
        if (error) throw error;
        this.bookmarksMap.set(pid, {
          paper_id: pid,
          paper_snapshot: snapshot,
          created_at: new Date().toISOString(),
        });
      }
      this.onChange();
      return !already;
    }

    _buildSnapshot(p) {
      return {
        id: p.id,
        title: p.title,
        journal: p.journal,
        impactFactor: p.impactFactor ?? null,
        ifEstimated: Boolean(p.ifEstimated),
        quartile: p.quartile || "",
        isPreprint: Boolean(p.isPreprint),
        date: p.date || "",
        category: p.category || "其他前沿",
        groups: p.groups || [],
        authors: p.authors || "",
        abstract: p.abstract || "",
        titleZh: p.titleZh || "",
        abstractZh: p.abstractZh || "",
        tags: p.tags || [],
        doi: p.doi || "",
        url: p.url || "",
      };
    }

    _loadLocal() {
      try {
        const raw = localStorage.getItem(LOCAL_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        this.bookmarksMap.clear();
        arr.forEach((row) => this.bookmarksMap.set(row.paper_id, row));
      } catch (e) {
        this.bookmarksMap.clear();
      }
    }

    _saveLocal() {
      try {
        localStorage.setItem(LOCAL_KEY, JSON.stringify(Array.from(this.bookmarksMap.values())));
      } catch (e) {
        // ignore storage quota errors
      }
    }
  }

  global.AuthBookmarkManager = AuthBookmarkManager;
})(window);
