/**
 * settings-sync.js: keep an app's settings in the central settings hub.
 *
 * Load it as a plain script (<script src="settings-sync.js">) or import it as
 * a module (import "./settings-sync.js"); either way it defines
 * globalThis.SettingsSync.createSettingsSync.
 *
 *   const sync = SettingsSync.createSettingsSync({ app: "my-app", hub: "https://<hub>.netlify.app" });
 *   let settings = sync.load({ theme: "dark" });   // instant, from this device
 *   sync.onRemote((s) => applySettings(s));        // newer copy from another device
 *   sync.save(settings);                           // local now, pushed to the hub shortly
 *
 * - Works offline: every save goes to localStorage first; unsent changes are
 *   pushed when the device is back online or the app is next opened.
 * - Without `merge`, the newest change wins, by the time it was made.
 * - With `merge(local, remote, { joining })`, both copies are combined instead
 *   (useful for lists such as saved items). It must be deterministic.
 * - First connection: if the hub has nothing for this app yet, this device's
 *   settings are uploaded as they are. If the hub already has settings (from
 *   another device), the hub's copy wins on this device's first sync:
 *   without merge it replaces the local settings; with merge, `joining` is
 *   true and merge should prefer `remote` wherever the two disagree.
 * - The access token is entered once per device and site (sync.setToken) and is
 *   shared by every app served from the same origin.
 * - Version history: the hub keeps the 5 previous versions of each app's
 *   settings (sync.historyUrl opens the hub's history page). Restoring a
 *   version replaces the settings on every device, discarding changes that
 *   were not yet sent; the replaced version stays in history.
 * - Don't call sync.save from inside onRemote: that would push the same data back.
 */
(function () {
  const TOKEN_KEY = "settingsHub.token";
  const PUSH_DELAY_MS = 800;

  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
  };

  /** JSON with object keys sorted, so equal data always compares equal. */
  const stable = (v) => JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x);
  const same = (a, b) => stable(a) === stable(b);

  /** A short label for this device, e.g. "iPhone · Safari", stored with each save. */
  function deviceLabel() {
    try {
      const ua = navigator.userAgent;
      const os = /iPhone/.test(ua) ? "iPhone"
        : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad"
        : /Android/.test(ua) ? "Android" : /CrOS/.test(ua) ? "Chromebook"
        : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Device";
      const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox"
        : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
      const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
      return `${os} · ${browser}${installed ? " (app)" : ""}`;
    } catch { return "Device"; }
  }

  // Connect link: opening an app as .../#settings-token=<token> stores the
  // token for this site and removes it from the address bar. The part after
  // "#" is never sent to the web server.
  try {
    const m = /(?:^#|&)settings-token=([^&]+)/.exec(location.hash);
    if (m) {
      ls.set(TOKEN_KEY, decodeURIComponent(m[1]).trim());
      const rest = location.hash.replace(/(^#|&)settings-token=[^&]+/, "$1").replace(/^#&/, "#").replace(/^#$/, "");
      history.replaceState(null, "", location.pathname + location.search + rest);
    }
  } catch { /* not in a browser page */ }

  function createSettingsSync({ app, hub, defaults = {}, merge = null }) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(app)) throw new Error(`settings-sync: invalid app name "${app}"`);
    const base = hub.replace(/\/+$/, "") + "/api/settings/" + app;
    const localKey = `settingsHub.app.${app}`;
    const listeners = { remote: new Set(), status: new Set() };
    let pushTimer = null, pushing = null;
    let status = { state: "off", message: "Not connected" };

    /**
     * Local record: { data, updatedAt, dirty, base, reset }
     * base: savedAt of the hub copy last synced with (null until the first sync).
     * reset: resetAt of the last restore seen (null if none).
     */
    const readLocal = () => {
      try { return JSON.parse(ls.get(localKey)) || null; } catch { return null; }
    };
    const writeLocal = (rec) => ls.set(localKey, JSON.stringify(rec));

    function setStatus(state, message) {
      status = { state, message };
      listeners.status.forEach((cb) => cb(status));
    }

    const token = () => ls.get(TOKEN_KEY);
    const notify = (data) => { const s = { ...defaults, ...data }; listeners.remote.forEach((cb) => cb(s)); };

    async function request(method, body) {
      const res = await fetch(base, {
        method,
        headers: { Authorization: `Bearer ${token()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
      let payload = null;
      try { payload = await res.json(); } catch { /* empty body */ }
      return { status: res.status, payload };
    }

    function failed(res) {
      if (res.status === 401) setStatus("unauthorized", "The hub rejected this token.");
      else if (res.status === 403 && res.payload?.error === "origin not allowed") {
        setStatus("error", `The hub doesn't accept this site (${location.origin}). Add it to ALLOWED_ORIGINS.`);
      } else setStatus("error", `Hub error ${res.status}: ${res.payload?.error || "unknown"}`);
    }

    /**
     * Bring the local copy in line with the hub's record.
     * Returns true when the local copy now holds something the hub lacks.
     */
    function reconcile(remote) {
      const local = readLocal();
      const base = remote.savedAt;
      const reset = remote.resetAt ?? null;
      // Never synced this app on this device: the hub's copy takes priority.
      const joining = !local || local.base == null;
      // A version was restored from history since this device last synced:
      // the restored settings replace this device's, unsent changes included.
      const restored = !!local && !joining && reset !== (local.reset ?? null);
      if (!local || restored || (joining && !merge)) {
        writeLocal({ data: remote.data, updatedAt: remote.updatedAt, dirty: false, base, reset });
        notify(remote.data);
        return false;
      }
      if (!merge) {
        if (remote.updatedAt > local.updatedAt) {
          writeLocal({ data: remote.data, updatedAt: remote.updatedAt, dirty: false, base, reset });
          notify(remote.data);
          return false;
        }
        writeLocal({ ...local, reset });
        return local.dirty || local.updatedAt > remote.updatedAt;
      }
      const merged = merge(local.data, remote.data, { joining });
      if (!same(merged, local.data)) notify(merged);
      if (same(merged, remote.data)) {
        writeLocal({ data: merged, updatedAt: remote.updatedAt, dirty: false, base, reset });
        return false;
      }
      writeLocal({ data: merged, updatedAt: Math.max(Date.now(), remote.updatedAt + 1), dirty: true, base, reset });
      return true;
    }

    /** Get the hub copy and reconcile; push if ours has something the hub lacks. */
    async function pull() {
      if (!token()) return setStatus("off", "Not connected");
      if (typeof navigator !== "undefined" && navigator.onLine === false) return setStatus("offline", "Offline; changes kept on this device");
      setStatus("syncing", "Syncing…");
      try {
        const res = await request("GET");
        if (res.status === 404) {
          if (readLocal()) return push();
          return setStatus("ok", "Synced");
        }
        if (res.status !== 200) return failed(res);
        if (reconcile(res.payload)) return push();
        setStatus("ok", "Synced");
      } catch {
        setStatus("offline", "Can't reach the hub; changes kept on this device");
      }
    }

    function push() {
      if (!readLocal() || !token()) return Promise.resolve();
      if (pushing) return pushing;
      pushing = (async () => {
        setStatus("syncing", "Saving…");
        try {
          for (let attempt = 0; attempt < 3; attempt++) {
            const local = readLocal();
            const res = await request("PUT", {
              data: local.data, updatedAt: local.updatedAt, device: deviceLabel(),
              // The hub refuses the save if a version was restored that we haven't seen.
              reset: local.reset ?? null,
              // With merge, the hub refuses the save if anyone saved since we last merged.
              ...(merge ? { base: local.base ?? null } : {}),
            });
            if (res.status === 409) {
              // The hub has a newer copy from another device.
              if (reconcile(res.payload)) continue;
              return setStatus("ok", "Synced (with changes from another device)");
            }
            if (res.status !== 200) return failed(res);
            const now = readLocal();
            if (now) writeLocal({ ...now, dirty: now.updatedAt === local.updatedAt ? false : now.dirty, base: res.payload.savedAt, reset: res.payload.resetAt ?? null });
            return setStatus("ok", "Synced");
          }
          setStatus("error", "Could not settle changes with the hub; will retry");
        } catch {
          setStatus("offline", "Can't reach the hub; will retry");
        } finally {
          pushing = null;
        }
      })();
      return pushing;
    }

    if (typeof window !== "undefined") {
      window.addEventListener("online", () => pull());
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") pull();
        else if (readLocal()?.dirty) { clearTimeout(pushTimer); push(); }
      });
    }

    return {
      /** Settings from this device right away, then checks the hub in the background. */
      load(extraDefaults = {}) {
        Object.assign(defaults, extraDefaults);
        const local = readLocal();
        setTimeout(pull, 0);
        return { ...defaults, ...(local?.data || {}) };
      },
      /** The data last saved or synced on this device, or null. */
      current() { return readLocal()?.data ?? null; },
      /** Save locally now and push to the hub shortly after. */
      save(data) {
        const prev = readLocal();
        writeLocal({ data, updatedAt: Date.now(), dirty: true, base: prev?.base ?? null, reset: prev?.reset ?? null });
        if (!token()) return;
        clearTimeout(pushTimer);
        pushTimer = setTimeout(push, PUSH_DELAY_MS);
      },
      pull,
      /** The hub's version-history page for this app. */
      historyUrl: hub.replace(/\/+$/, "") + "/#app=" + encodeURIComponent(app),
      onRemote(cb) { listeners.remote.add(cb); return () => listeners.remote.delete(cb); },
      onStatus(cb) { listeners.status.add(cb); cb(status); return () => listeners.status.delete(cb); },
      get status() { return status; },
      hasToken: () => !!token(),
      /** Store the hub token for this device (all apps on this origin share it). */
      async setToken(t) {
        ls.set(TOKEN_KEY, t.trim());
        await pull();
        return status.state === "ok";
      },
      clearToken() { ls.del(TOKEN_KEY); setStatus("off", "Not connected"); },
    };
  }

  globalThis.SettingsSync = { createSettingsSync };
})();
