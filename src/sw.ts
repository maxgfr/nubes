/**
 * Offline-first service worker. Precaches the hashed build (the list and the
 * version are injected at build time) and serves it cache-first. A new
 * version installs in the background and waits: the page shows "A new
 * version is ready" and only then asks it to take over, so an upload is
 * never interrupted by an update. GitHub API calls are never cached here;
 * the files of folders kept offline are, by the page (src/store/offline.ts).
 */

// A module: these interfaces stay local rather than merge with the DOM's.
export {};

interface SwScope {
  addEventListener(type: "install", fn: (e: ExtendableEvent) => void): void;
  addEventListener(type: "activate", fn: (e: ExtendableEvent) => void): void;
  addEventListener(type: "fetch", fn: (e: FetchEvent) => void): void;
  addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  location: Location;
}

interface ExtendableEvent extends Event {
  waitUntil(p: Promise<unknown>): void;
}

interface FetchEvent extends ExtendableEvent {
  request: Request;
  respondWith(r: Promise<Response> | Response): void;
}

const sw = self as unknown as SwScope;
const CACHE = `nubes-${__SW_VERSION__}`;
const PRECACHE = __PRECACHE__;
/** Pages and files outside the app (moving old data, what search engines read): always from the network. */
const APART = /^(?:move\.html|robots\.txt|sitemap\.xml|og\.png|about(?:\/.*)?)$/;
const BASE = new URL("./", sw.location.href).pathname;

sw.addEventListener("install", (e) => {
  // Past the HTTP cache: a shell cached minutes earlier names scripts the new deploy removed.
  const fresh = PRECACHE.map((url) => new Request(url, { cache: "reload" }));
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(fresh)));
});

sw.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      // Old versions of the app go; the folders kept offline (nubes-pins:*) stay.
      for (const key of await caches.keys())
        if (key.startsWith("nubes-") && key !== CACHE && !key.startsWith("nubes-pins"))
          await caches.delete(key);
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener("message", (e) => {
  if ((e.data as { type?: string } | null)?.type === "skip-waiting") void sw.skipWaiting();
});

sw.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== sw.location.origin) return;
  if (url.pathname.startsWith(BASE) && APART.test(url.pathname.slice(BASE.length))) return;
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      if (req.mode === "navigate") {
        const shell = (await cache.match("./")) ?? (await cache.match("./index.html"));
        if (shell) return shell;
      }
      const hit = await cache.match(req, { ignoreSearch: true });
      return hit ?? fetch(req);
    })(),
  );
});
