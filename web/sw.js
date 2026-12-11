/**
 * OptoDaily Service Worker
 * 目标：手机上第二次打开秒开、没网也能看已缓存的文献。
 *
 * 策略
 *  - 页面 / 样式 / 脚本（体积小）：先用网络，失败再回缓存（改了代码能立刻生效）
 *  - 数据 JSON（papers / archive / meta / groups）：先用缓存，同时后台悄悄更新
 *    （归档约 18 MB，绝不能每次打开都重下）
 *  - 跨域请求（doi.org、期刊官网）一律不拦
 */
const VERSION = "optodaily-v2026-12-11-1";
const SHELL_CACHE = VERSION + "-shell";
const DATA_CACHE = VERSION + "-data";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./tailwind.css",
  "./mobile.css",
  "./config.js",
  "./auth_bookmarks.js",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => !k.startsWith(VERSION))
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isDataRequest(url) {
  return /\/data\/(?:archive\/)?[^/]+\.json(?:\?.*)?$/.test(url.pathname);
}

function isShellRequest(request, url) {
  if (url.origin !== self.location.origin) return false;
  return (
    request.mode === "navigate" ||
    /\.(?:css|js|webmanifest|png|svg|ico)$/.test(url.pathname) ||
    url.pathname.endsWith("/")
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // 外链交给浏览器

  // 数据：缓存优先 + 后台刷新（stale-while-revalidate）
  if (isDataRequest(url)) {
    event.respondWith(
      caches.open(DATA_CACHE).then((cache) =>
        cache.match(request).then((cached) => {
          const network = fetch(request)
            .then((resp) => {
              if (resp && resp.ok) cache.put(request, resp.clone());
              return resp;
            })
            .catch(() => cached);
          return cached || network;
        })
      )
    );
    return;
  }

  // 页面与静态资源：网络优先，失败回缓存（离线可用）
  if (isShellRequest(request, url)) {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          }
          return resp;
        })
        .catch(() =>
          caches.match(request).then((cached) => {
            if (cached) return cached;
            if (request.mode === "navigate") return caches.match("./index.html");
            return Response.error();
          })
        )
    );
  }
});