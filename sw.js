/* 同一オリジンは通信を優先し、失敗したらキャッシュ。フォントは取得後に保存。
   公開直後に古いファイルが残らないよう、取得はブラウザの HTTP キャッシュを経由せず、サーバーに確認する。 */
const CACHE = "genai-quiz-v10";
const SHELL = ["./", "index.html", "css/style.css", "js/data.js", "js/logic.js", "js/store.js", "js/study.js", "js/app.js", "css/cert.css", "js/cert-data.js", "js/cert.js", "icons/cert-mascot.webp", "content/index.json", "manifest.webmanifest", "icons/icon-192.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) => fetch(u, { cache: "reload" }).then((r) => { if (!r.ok) throw new Error(u); return c.put(u, r); }))))
      .then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === location.origin;
  const font = url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com";
  if (!sameOrigin && !font) return;
  if (font) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); return res; })));
    return;
  }
  e.respondWith(fetch(req, { cache: "no-cache" }).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); return res; }).catch(() => caches.match(req)));
});
