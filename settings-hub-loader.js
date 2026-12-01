/**
 * settings-hub-loader.js: copy this file into an app once. Never edit it.
 *
 * It runs the Settings Hub library (settings-hub.js) from the hub, so sync and
 * its standard panel can be improved in one place for every app:
 * - Starts from a cached copy of the library, so it works offline and fast.
 * - Checks the hub for a newer library in the background; an update takes
 *   effect the next time the app is opened.
 * - SettingsHub.use(...) and SettingsHub.changed(...) can be called right away;
 *   calls made before the library has loaded are queued.
 *
 * <script src="settings-hub-loader.js"></script>
 * Optional: data-hub="https://other-hub.example" on the script tag.
 * Guide: https://markplaga-settings-hub.netlify.app/IMPLEMENTING.md
 */
(function () {
  if (globalThis.SettingsHub) return;
  const tag = document.currentScript;
  const HUB = ((tag && tag.dataset.hub) || "https://markplaga-settings-hub.netlify.app").replace(/\/+$/, "");
  const LIB = HUB + "/settings-hub.js";
  const CACHE = "settings-hub-lib";
  const pending = [];
  const UNAVAILABLE = "Sync across devices is unavailable right now. It needs a connection the first time; it will start when this device is back online.";
  let lib = null, unavailable = false, settle;

  function showUnavailable(cfg) {
    const el = typeof cfg?.panel === "string" ? document.querySelector(cfg.panel) : cfg?.panel;
    if (el && !el.shadowRoot) el.textContent = UNAVAILABLE;
  }

  const stub = {
    hub: HUB,
    loaderVersion: 1,
    /** Connect an app (see IMPLEMENTING.md). Resolves with the app's handle. */
    use(cfg) {
      if (lib) return Promise.resolve(lib.use(cfg));
      if (unavailable) showUnavailable(cfg);
      // Waits until the library loads (now, or after a retry when back online).
      return new Promise((resolve, reject) => pending.push({ cfg, resolve, reject }));
    },
    /** Call after every change to an app's synced settings. */
    changed(app) {
      // Before the library loads there is nothing to do: use() records the
      // app's current settings when it starts.
      if (lib) lib.changed(app);
    },
    /** Resolves when the library has loaded. */
    ready: new Promise((res) => { settle = { res }; }),
    _attach(api) {
      lib = api;
      unavailable = false;
      Object.assign(stub, api, { hub: HUB });
      for (const p of pending.splice(0)) {
        try { p.resolve(api.use(p.cfg)); } catch (e) { p.reject(e); }
      }
      settle.res(api);
    },
  };
  globalThis.SettingsHub = stub;

  function run(text) {
    const s = document.createElement("script");
    s.textContent = text + "\n//# sourceURL=" + LIB;
    (document.head || document.documentElement).appendChild(s);
    return !!lib;
  }

  function fail(err) {
    console.warn("Settings Hub unavailable:", err);
    unavailable = true;
    for (const p of pending) showUnavailable(p.cfg);
    // Try again when the device comes back online; queued use() calls then start.
    window.addEventListener("online", () => load().catch(fail), { once: true });
  }

  async function load() {
    let cache = null, cached = null;
    try { cache = await caches.open(CACHE); const r = await cache.match(LIB); if (r) cached = await r.text(); } catch { /* no Cache API */ }
    const fresh = fetch(LIB, { cache: "no-cache" }).then(async (r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      const text = await r.text();
      try { if (cache) await cache.put(LIB, new Response(text, { headers: { "Content-Type": "text/javascript" } })); } catch { /* cache full */ }
      return text;
    });
    if (cached && run(cached)) { fresh.catch(() => {}); return; }
    if (!run(await fresh)) throw new Error("library did not start");
  }

  load().catch(fail);
})();
