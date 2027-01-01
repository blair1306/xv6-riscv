// Offline cache for the static xv6 Internals Lab site.  The cache name is
// versioned by the buildId in assets/manifest.json so a complete bundle is
// cached for offline reload after first load.
const SHELL = [
  "./",
  "index.html",
  "app.js",
  "syntax.js",
  "disasm-explain.js",
  "styles.css",
  "terminal.js",
  "lessons.js",
  "course.js",
  "manifest.webmanifest",
  "worker/worker.js",
];
let CACHE_NAME = "xv6-lab-shell-v1";

async function buildCacheList() {
  const manifestUrl = new URL("assets/manifest.json", self.location);
  const res = await fetch(manifestUrl, { cache: "no-store" });
  const manifest = await res.json();
  CACHE_NAME = `xv6-lab-${manifest.buildId}`;
  const assets = [
    "assets/manifest.json",
    "assets/metadata.json",
    manifest.artifacts.kernel.path,
    manifest.artifacts.disk.path,
    manifest.engine.javascript,
    manifest.engine.wasm,
    "assets/logs/native-boot.log",
  ];
  return ["", ...SHELL.slice(1), ...assets];
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const list = await buildCacheList();
    const cache = await caches.open(CACHE_NAME);
    const base = new URL("./", self.location);
    await Promise.all(list.map(async (rel) => {
      try {
        const url = new URL(rel, base).href;
        const res = await fetch(url, { cache: "reload" });
        if (res.ok) await cache.put(url, res.clone());
      } catch {}
    }));
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith("xv6-lab-") && n !== CACHE_NAME).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "skip-waiting") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL("./", self.location).pathname)) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && CACHE_NAME) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(req, res.clone());
      }
      return res;
    } catch (e) {
      const cached = await caches.match(req);
      if (cached) return cached;
      const fallback = await caches.match(new URL("index.html", self.location).href);
      if (fallback) return fallback;
      throw e;
    }
  })());
});
