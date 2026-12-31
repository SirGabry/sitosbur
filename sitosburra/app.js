/* =====================================================================
   Contatore — Logica applicativa (Supabase Realtime + fallback demo)
   - Ricorda il nome per sempre su questo dispositivo (localStorage +
     cookie a lunga durata + IndexedDB)
   - Nessuna password, nessun annulla/reset, massimo 3 utenti
   - Sincronizzazione in tempo reale tra 3 iPhone
   ===================================================================== */

(function () {
  "use strict";

  const IDENTITY_KEY = "contatore3_identity_v1";
  const IDENTITY_COOKIE = "contatore3_id";
  const QUEUE_KEY = "contatore3_offline_queue_v1";
  const DEMO_DB_KEY = "contatore3_demo_players_v1";
  const IDB_NAME = "contatore3_store";
  const IDB_STORE = "kv";
  const MAX_USERS = 3;
  const COOKIE_MAX_AGE = 34560000; // ~400 giorni (massimo consentito da browser moderni)

  const config = window.APP_CONFIG || {};
  const SUPABASE_URL = String(config.SUPABASE_URL || "").trim();
  const SUPABASE_ANON_KEY = String(config.SUPABASE_ANON_KEY || "").trim();
  const IS_SUPABASE_CONFIGURED = Boolean(
    SUPABASE_URL &&
      SUPABASE_ANON_KEY &&
      /^https?:\/\//i.test(SUPABASE_URL) &&
      typeof window.supabase !== "undefined" &&
      typeof window.supabase.createClient === "function"
  );

  // Stato applicativo
  let db = null;
  let realtimeChannel = null;
  let fallbackPollTimer = null;
  let isRealtimeConnected = false;
  let isFlushingQueue = false;
  let isSubmittingName = false;
  let retryTimer = null;

  let identity = null; // { deviceToken, playerId, name, slot }
  let players = [];    // array pubblico [{ id, name, slot, count, created_at }]
  let myServerCount = 0;
  let myLocalCount = 0;
  let inFlightTaps = 0;
  let offlineQueue = 0; // tap falliti o ancora da salvare (persistiti)
  let showPendingWarning = false;
  let pendingNoticeTimer = null;
  const lastRenderedCounts = new Map();

  // Elementi DOM
  const rootEl = document.documentElement;
  const onboardingForm = document.getElementById("onboardingForm");
  const nameInput = document.getElementById("nameInput");
  const startBtn = document.getElementById("startBtn");
  const onboardingError = document.getElementById("onboardingError");
  const onboardingDemoHint = document.getElementById("onboardingDemoHint");

  const headerPlayerName = document.getElementById("headerPlayerName");
  const statusPill = document.getElementById("statusPill");
  const statusText = document.getElementById("statusText");
  const totalCountEl = document.getElementById("totalCount");
  const slotsBadge = document.getElementById("slotsBadge");
  const leaderboardList = document.getElementById("leaderboardList");

  const tapBtn = document.getElementById("tapBtn");
  const myBigCount = document.getElementById("myBigCount");
  const tapName = document.getElementById("tapName");
  const fxLayer = document.getElementById("fxLayer");
  const syncNotice = document.getElementById("syncNotice");

  // ---------------------------------------------------------------------
  // Utility generali
  // ---------------------------------------------------------------------
  function generateToken() {
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(24);
      window.crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    return (
      Date.now().toString(36) +
      Math.random().toString(36).slice(2) +
      Math.random().toString(36).slice(2)
    );
  }

  function sanitizeName(raw) {
    return String(raw || "")
      .replace(/[\u0000-\u001F\u007F\s]+/g, " ")
      .trim()
      .slice(0, 20);
  }

  function formatNumber(n) {
    try {
      return Number(n || 0).toLocaleString("it-IT");
    } catch (_) {
      return String(n || 0);
    }
  }

  function setView(viewName) {
    rootEl.setAttribute("data-view", viewName);
  }

  function setSlotAccent(slot) {
    if (slot >= 1 && slot <= 3) {
      rootEl.setAttribute("data-slot", String(slot));
    }
  }

  function setStatus(state, label) {
    statusPill.setAttribute("data-state", state);
    statusText.textContent = label;
  }

  function showOnboardingError(msg) {
    onboardingError.textContent = msg;
    onboardingError.hidden = false;
  }

  function clearOnboardingError() {
    onboardingError.textContent = "";
    onboardingError.hidden = true;
  }

  function updateSyncNotice() {
    if (offlineQueue > 0 && (showPendingWarning || !navigator.onLine)) {
      syncNotice.textContent =
        "In attesa di rete… (+" + offlineQueue + " da salvare)";
      syncNotice.hidden = false;
      return;
    }
    if (!IS_SUPABASE_CONFIGURED) {
      syncNotice.textContent =
        "Modalità demo locale · configura Supabase in config.js per il multiplayer";
      syncNotice.hidden = false;
      return;
    }
    syncNotice.textContent = "";
    syncNotice.hidden = true;
  }

  function schedulePendingNotice() {
    if (pendingNoticeTimer || showPendingWarning) return;
    pendingNoticeTimer = window.setTimeout(() => {
      pendingNoticeTimer = null;
      if (offlineQueue > 0) {
        showPendingWarning = true;
        updateSyncNotice();
      }
    }, 1500);
  }

  function clearPendingNotice() {
    if (pendingNoticeTimer) {
      window.clearTimeout(pendingNoticeTimer);
      pendingNoticeTimer = null;
    }
    showPendingWarning = false;
  }

  // ---------------------------------------------------------------------
  // Persistenza robusta per iPhone Safari (localStorage + cookie + IDB)
  // ---------------------------------------------------------------------
  function readCookieIdentity() {
    try {
      const m = document.cookie.match(
        new RegExp("(?:^|;\\s*)" + IDENTITY_COOKIE + "=([^;]+)")
      );
      if (!m) return null;
      const parsed = JSON.parse(decodeURIComponent(m[1]));
      return isValidIdentity(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function writeCookieIdentity(data) {
    try {
      const encoded = encodeURIComponent(JSON.stringify(data));
      const secure = location.protocol === "https:" ? "; Secure" : "";
      document.cookie =
        IDENTITY_COOKIE +
        "=" +
        encoded +
        "; path=/; max-age=" +
        COOKIE_MAX_AGE +
        "; SameSite=Lax" +
        secure;
    } catch (_) {}
  }

  function clearCookieIdentity() {
    try {
      document.cookie =
        IDENTITY_COOKIE + "=; path=/; max-age=0; SameSite=Lax";
    } catch (_) {}
  }

  function openIDB() {
    return new Promise((resolve) => {
      if (!("indexedDB" in window)) return resolve(null);
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const idb = req.result;
          if (!idb.objectStoreNames.contains(IDB_STORE)) {
            idb.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function readIDBIdentity() {
    const idb = await openIDB();
    if (!idb) return null;
    return new Promise((resolve) => {
      try {
        const tx = idb.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(IDENTITY_KEY);
        req.onsuccess = () => {
          resolve(isValidIdentity(req.result) ? req.result : null);
        };
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function writeIDBIdentity(data) {
    const idb = await openIDB();
    if (!idb) return;
    try {
      const tx = idb.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(data, IDENTITY_KEY);
    } catch (_) {}
  }

  async function clearIDBIdentity() {
    const idb = await openIDB();
    if (!idb) return;
    try {
      const tx = idb.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(IDENTITY_KEY);
    } catch (_) {}
  }

  function isValidIdentity(obj) {
    return Boolean(
      obj &&
        typeof obj.deviceToken === "string" &&
        obj.deviceToken.length >= 16 &&
        typeof obj.playerId === "string" &&
        obj.playerId.length > 0 &&
        typeof obj.name === "string" &&
        obj.name.trim().length > 0
    );
  }

  function readLocalIdentity() {
    try {
      const raw = localStorage.getItem(IDENTITY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (isValidIdentity(parsed)) return parsed;
      }
    } catch (_) {}
    return readCookieIdentity();
  }

  function saveIdentity(data) {
    identity = data;
    try {
      localStorage.setItem(IDENTITY_KEY, JSON.stringify(data));
    } catch (_) {}
    writeCookieIdentity(data);
    writeIDBIdentity(data);
    setSlotAccent(data.slot);
  }

  function clearIdentity() {
    identity = null;
    try {
      localStorage.removeItem(IDENTITY_KEY);
    } catch (_) {}
    clearCookieIdentity();
    clearIDBIdentity();
  }

  function readOfflineQueue() {
    try {
      const n = parseInt(localStorage.getItem(QUEUE_KEY) || "0", 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch (_) {
      return 0;
    }
  }

  function saveOfflineQueue(n) {
    offlineQueue = Math.max(0, n | 0);
    try {
      if (offlineQueue === 0) {
        localStorage.removeItem(QUEUE_KEY);
        clearPendingNotice();
      } else {
        localStorage.setItem(QUEUE_KEY, String(offlineQueue));
        schedulePendingNotice();
      }
    } catch (_) {}
    updateSyncNotice();
  }

  // ---------------------------------------------------------------------
  // Modalità demo locale (quando Supabase non è ancora configurato)
  // ---------------------------------------------------------------------
  function readDemoPlayers() {
    try {
      const raw = localStorage.getItem(DEMO_DB_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function writeDemoPlayers(list) {
    try {
      localStorage.setItem(DEMO_DB_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  function demoRegister(name, deviceToken) {
    const list = readDemoPlayers();
    const existing = list.find((p) => p.deviceToken === deviceToken);
    if (existing) return existing;

    const nameKey = name.toLowerCase();
    if (list.some((p) => String(p.name).trim().toLowerCase() === nameKey)) {
      throw new Error("NAME_TAKEN");
    }

    const usedSlots = new Set(list.map((p) => p.slot));
    let nextSlot = null;
    for (let s = 1; s <= MAX_USERS; s += 1) {
      if (!usedSlots.has(s)) {
        nextSlot = s;
        break;
      }
    }
    if (!nextSlot) throw new Error("LIMIT_REACHED");

    const created = {
      id: "demo-" + nextSlot,
      name,
      slot: nextSlot,
      count: 0,
      created_at: new Date().toISOString(),
      deviceToken,
    };
    list.push(created);
    writeDemoPlayers(list);
    return created;
  }

  function demoIncrement(playerId) {
    const list = readDemoPlayers();
    const target = list.find((p) => p.id === playerId);
    if (!target) return null;
    target.count = Number(target.count || 0) + 1;
    target.last_pressed_at = new Date().toISOString();
    writeDemoPlayers(list);
    return target;
  }

  function stripDemoSecrets(list) {
    return list.map(({ id, name, slot, count, created_at }) => ({
      id,
      name,
      slot,
      count: Number(count || 0),
      created_at,
    }));
  }

  // ---------------------------------------------------------------------
  // Normalizzazione & Rendering UI
  // ---------------------------------------------------------------------
  function normalizePlayerRow(row) {
    return {
      id: row.id,
      name: String(row.name || ""),
      slot: Number(row.slot || 1),
      count: Number(row.count || 0),
      created_at: row.created_at || "",
    };
  }

  function upsertPlayer(row) {
    if (!row || !row.id) return;
    const normalized = normalizePlayerRow(row);
    const idx = players.findIndex((p) => p.id === normalized.id);
    if (idx >= 0) {
      // I conteggi sono solo incrementali: non tornare mai indietro per eventi fuori ordine
      const mergedCount = Math.max(players[idx].count, normalized.count);
      players[idx] = { ...normalized, count: mergedCount };
    } else {
      players.push(normalized);
    }

    if (identity && normalized.id === identity.playerId) {
      myServerCount = Math.max(myServerCount, normalized.count);
      myLocalCount = Math.max(myLocalCount, myServerCount);
      if (normalized.name !== identity.name || normalized.slot !== identity.slot) {
        saveIdentity({
          ...identity,
          name: normalized.name,
          slot: normalized.slot,
        });
      }
    }
  }

  function getSortedPlayers() {
    return players
      .map((p) => {
        if (identity && p.id === identity.playerId) {
          return { ...p, count: Math.max(p.count, myLocalCount) };
        }
        return p;
      })
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        if (a.created_at && b.created_at && a.created_at !== b.created_at) {
          return a.created_at < b.created_at ? -1 : 1;
        }
        return a.slot - b.slot;
      });
  }

  function renderMainHeader() {
    if (!identity) return;
    headerPlayerName.textContent = identity.name;
    tapName.textContent = identity.name;
    tapBtn.setAttribute(
      "aria-label",
      "Premi per aumentare il contatore di " + identity.name
    );
    setSlotAccent(identity.slot);
  }

  function renderMyButtonCount(animate) {
    const formatted = formatNumber(myLocalCount);
    myBigCount.textContent = formatted;
    myBigCount.classList.toggle("is-compact", formatted.length >= 5);
    if (animate) {
      myBigCount.classList.remove("is-bump");
      void myBigCount.offsetWidth;
      myBigCount.classList.add("is-bump");
    }
  }

  function renderLeaderboard() {
    const sorted = getSortedPlayers();
    const total = sorted.reduce((sum, p) => sum + p.count, 0);
    const maxCount = sorted.reduce((max, p) => Math.max(max, p.count), 0);

    totalCountEl.textContent = formatNumber(total);
    slotsBadge.textContent = Math.min(sorted.length, MAX_USERS) + "/" + MAX_USERS;

    const fragment = document.createDocumentFragment();
    let lastCount = null;
    let currentRank = 0;

    for (let i = 0; i < MAX_USERS; i += 1) {
      const player = sorted[i];
      const li = document.createElement("li");

      if (!player) {
        li.className = "lb-row is-empty";

        const rank = document.createElement("span");
        rank.className = "lb-rank";
        rank.textContent = "—";

        const avatar = document.createElement("span");
        avatar.className = "lb-avatar";
        avatar.textContent = "?";

        const info = document.createElement("div");
        info.className = "lb-info";
        const nameSpan = document.createElement("span");
        nameSpan.className = "lb-name";
        nameSpan.textContent = "Posto libero";
        info.appendChild(nameSpan);

        const score = document.createElement("span");
        score.className = "lb-score";
        score.textContent = "0";

        li.append(rank, avatar, info, score);
        fragment.appendChild(li);
        continue;
      }

      if (lastCount === null || player.count < lastCount) {
        currentRank = i + 1;
        lastCount = player.count;
      }

      const isMe = Boolean(identity && player.id === identity.playerId);
      const pct = maxCount > 0 ? Math.round((player.count / maxCount) * 100) : 0;

      li.className = "lb-row" + (isMe ? " is-me" : "");
      li.setAttribute("data-slot", String(player.slot));

      const progress = document.createElement("div");
      progress.className = "lb-progress";
      progress.style.width = pct + "%";

      const rank = document.createElement("span");
      const rankClass =
        player.count > 0 && currentRank <= 3 ? " rank-" + currentRank : "";
      rank.className = "lb-rank" + rankClass;
      rank.textContent = currentRank + "°";

      const avatar = document.createElement("span");
      avatar.className = "lb-avatar";
      avatar.textContent = (player.name.charAt(0) || "?").toUpperCase();

      const info = document.createElement("div");
      info.className = "lb-info";

      const nameSpan = document.createElement("span");
      nameSpan.className = "lb-name";
      nameSpan.textContent = player.name;
      info.appendChild(nameSpan);

      if (isMe) {
        const tag = document.createElement("span");
        tag.className = "me-tag";
        tag.textContent = "tu";
        info.appendChild(tag);
      }

      const score = document.createElement("span");
      score.className = "lb-score";
      score.textContent = formatNumber(player.count);

      const prevCount = lastRenderedCounts.get(player.id);
      if (prevCount !== undefined && player.count > prevCount) {
        score.classList.add("score-pop");
      }
      lastRenderedCounts.set(player.id, player.count);

      li.append(progress, rank, avatar, info, score);
      fragment.appendChild(li);
    }

    leaderboardList.replaceChildren(fragment);
  }

  function renderAll(animateMyCount) {
    renderMainHeader();
    renderMyButtonCount(animateMyCount);
    renderLeaderboard();
    updateSyncNotice();
  }

  // Effetti tattili sul pulsante (+1 flottante + onda)
  function spawnTapEffects() {
    const ring = document.createElement("span");
    ring.className = "fx-ring";
    ring.addEventListener("animationend", () => ring.remove(), { once: true });

    const plus = document.createElement("span");
    plus.className = "fx-plus";
    plus.textContent = "+1";
    const drift = Math.round((Math.random() - 0.5) * 64);
    plus.style.setProperty("--drift", drift + "px");
    plus.addEventListener("animationend", () => plus.remove(), { once: true });

    fxLayer.append(ring, plus);

    // Feedback vibrazione (se supportato dal dispositivo)
    if (navigator.vibrate) {
      try {
        navigator.vibrate(10);
      } catch (_) {}
    }
  }

  // ---------------------------------------------------------------------
  // Operazioni Supabase + Realtime
  // ---------------------------------------------------------------------
  function translateServerError(err) {
    const raw = String((err && (err.message || err.details || err.hint)) || err || "");
    if (raw.includes("NAME_TAKEN")) {
      return "Questo nome è già usato da un altro iPhone.";
    }
    if (raw.includes("LIMIT_REACHED")) {
      return "Tutti e 3 i posti sono già occupati.";
    }
    if (raw.includes("INVALID_NAME")) {
      return "Inserisci un nome valido (da 1 a 20 caratteri).";
    }
    return "Connessione assente. Controlla la rete e riprova.";
  }

  function isMissingPlayerError(err) {
    const raw = String((err && err.message) || err || "");
    return raw.includes("PLAYER_NOT_FOUND");
  }

  async function fetchLeaderboard() {
    if (!db) return;
    const { data, error } = await db
      .from("players")
      .select("id, name, slot, count, created_at")
      .order("count", { ascending: false })
      .order("created_at", { ascending: true });

    if (error) throw error;
    if (Array.isArray(data)) {
      const normalized = data.map(normalizePlayerRow);
      // Unisci con cura mantenendo eventuali tap locali ancora in coda
      const byId = new Map();
      for (const row of normalized) {
        byId.set(row.id, row);
      }
      players = Array.from(byId.values());
      if (identity) {
        const me = players.find((p) => p.id === identity.playerId);
        if (me) {
          myServerCount = Math.max(myServerCount, me.count);
          myLocalCount = Math.max(myLocalCount, myServerCount + offlineQueue);
        }
      }
      renderAll(false);
    }
  }

  async function verifyExistingIdentity() {
    if (!identity) return false;

    if (!IS_SUPABASE_CONFIGURED) {
      const list = readDemoPlayers();
      let me = list.find((p) => p.id === identity.playerId);
      if (!me) {
        // Se la demo storage è stata pulita, ricrea il record locale dallo stato salvato
        me = {
          id: identity.playerId,
          name: identity.name,
          slot: identity.slot || 1,
          count: 0,
          created_at: new Date().toISOString(),
          deviceToken: identity.deviceToken,
        };
        list.push(me);
        writeDemoPlayers(list);
      }
      players = stripDemoSecrets(list);
      myServerCount = Number(me.count || 0);
      myLocalCount = myServerCount;
      setStatus("demo", "Demo");
      renderAll(false);
      return true;
    }

    try {
      const { data, error } = await db.rpc("get_my_player", {
        p_device_token: identity.deviceToken,
      });
      if (error) throw error;

      // PostgREST restituisce campi null se la funzione SQL returns tabella -> null
      if (!data || !data.id) {
        // Il DB è stato resettato: riporta l'utente alla scelta nome
        clearIdentity();
        saveOfflineQueue(0);
        players = [];
        myServerCount = 0;
        myLocalCount = 0;
        setView("onboarding");
        setStatus("offline", "Offline");
        return false;
      }

      const me = normalizePlayerRow(data);
      saveIdentity({
        deviceToken: identity.deviceToken,
        playerId: me.id,
        name: me.name,
        slot: me.slot,
      });
      myServerCount = me.count;
      myLocalCount = Math.max(myLocalCount, me.count + offlineQueue);
      upsertPlayer(me);
      await fetchLeaderboard();
      return true;
    } catch (_) {
      // Se offline, mostra comunque l'app usando l'identità memorizzata
      setStatus("offline", "Offline");
      renderAll(false);
      return true;
    }
  }

  function startFallbackPolling() {
    if (fallbackPollTimer) return;
    fallbackPollTimer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || !db || !identity) return;
      if (!isRealtimeConnected) {
        fetchLeaderboard().catch(() => {});
      }
    }, 8000);
  }

  function subscribeRealtime() {
    if (!db || !IS_SUPABASE_CONFIGURED) return;

    if (realtimeChannel) {
      try {
        db.removeChannel(realtimeChannel);
      } catch (_) {}
      realtimeChannel = null;
    }

    setStatus("connecting", "Connessione");
    realtimeChannel = db
      .channel("players-live")
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "players",
        },
        (payload) => {
          if (payload.eventType === "DELETE" && payload.old && payload.old.id) {
            players = players.filter((p) => p.id !== payload.old.id);
            renderAll(false);
            return;
          }
          if (payload.new && payload.new.id) {
            upsertPlayer(payload.new);
            renderAll(false);
          }
        }
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          isRealtimeConnected = true;
          setStatus("live", "Live");
          fetchLeaderboard().catch(() => {});
        } else if (
          status === "CHANNEL_ERROR" ||
          status === "TIMED_OUT" ||
          status === "CLOSED"
        ) {
          isRealtimeConnected = false;
          setStatus("offline", "Offline");
        }
      });

    startFallbackPolling();
  }

  function scheduleQueueRetry() {
    if (retryTimer) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      flushIncrementQueue();
    }, 2500);
  }

  async function sendOneIncrement() {
    inFlightTaps += 1;
    try {
      const { data, error } = await db.rpc("increment_player", {
        p_device_token: identity.deviceToken,
      });
      if (error) throw error;
      if (data && data.id) {
        const updated = normalizePlayerRow(data);
        myServerCount = Math.max(myServerCount, updated.count);
        upsertPlayer(updated);
      }
      if (!isRealtimeConnected) {
        setStatus("live", "Live");
      }
      return { ok: true };
    } catch (err) {
      if (isMissingPlayerError(err)) {
        clearIdentity();
        saveOfflineQueue(0);
        setView("onboarding");
        showOnboardingError(
          "Il tuo profilo non è più presente nel database. Reinserisci il nome."
        );
        return { ok: false, fatal: true };
      }
      return { ok: false, fatal: false };
    } finally {
      inFlightTaps = Math.max(0, inFlightTaps - 1);
    }
  }

  async function flushIncrementQueue() {
    if (
      isFlushingQueue ||
      !IS_SUPABASE_CONFIGURED ||
      !db ||
      !identity ||
      offlineQueue <= 0
    ) {
      return;
    }

    isFlushingQueue = true;
    try {
      while (offlineQueue > 0 && identity) {
        const res = await sendOneIncrement();
        if (res.fatal) break;
        if (!res.ok) {
          showPendingWarning = true;
          setStatus("offline", "Offline");
          updateSyncNotice();
          scheduleQueueRetry();
          break;
        }
        saveOfflineQueue(offlineQueue - 1);
        if (offlineQueue === 0) {
          clearPendingNotice();
        }
      }
      renderAll(false);
    } finally {
      isFlushingQueue = false;
    }
  }

  // ---------------------------------------------------------------------
  // Azioni utente: Registrazione + Tap "+1"
  // ---------------------------------------------------------------------
  async function handleOnboardingSubmit(e) {
    e.preventDefault();
    if (isSubmittingName) return;

    const cleanName = sanitizeName(nameInput.value);
    if (!cleanName) {
      showOnboardingError("Inserisci il tuo nome.");
      return;
    }

    clearOnboardingError();
    isSubmittingName = true;
    startBtn.disabled = true;
    const labelEl = startBtn.querySelector(".start-btn-label");
    if (labelEl) labelEl.textContent = "Salvataggio…";

    const deviceToken = generateToken();

    try {
      if (!IS_SUPABASE_CONFIGURED) {
        const created = demoRegister(cleanName, deviceToken);
        saveIdentity({
          deviceToken,
          playerId: created.id,
          name: created.name,
          slot: created.slot,
        });
        players = stripDemoSecrets(readDemoPlayers());
        myServerCount = Number(created.count || 0);
        myLocalCount = myServerCount;
        setStatus("demo", "Demo");
        setView("app");
        renderAll(false);
        return;
      }

      const { data, error } = await db.rpc("register_player", {
        p_name: cleanName,
        p_device_token: deviceToken,
      });
      if (error) throw error;
      if (!data || !data.id) throw new Error("UNKNOWN_ERROR");

      const created = normalizePlayerRow(data);
      saveIdentity({
        deviceToken,
        playerId: created.id,
        name: created.name,
        slot: created.slot,
      });
      myServerCount = created.count;
      myLocalCount = created.count;
      upsertPlayer(created);

      setView("app");
      renderAll(false);
      subscribeRealtime();
      fetchLeaderboard().catch(() => {});
    } catch (err) {
      showOnboardingError(translateServerError(err));
    } finally {
      isSubmittingName = false;
      if (labelEl) labelEl.textContent = "Inizia";
      startBtn.disabled = sanitizeName(nameInput.value).length === 0;
    }
  }

  function handleTap() {
    if (!identity) return;

    // Aggiornamento ottimistico immediato (zero latenza percepita su iPhone)
    myLocalCount += 1;
    const myRow = players.find((p) => p.id === identity.playerId);
    if (myRow) {
      myRow.count = Math.max(myRow.count, myLocalCount);
    } else {
      players.push({
        id: identity.playerId,
        name: identity.name,
        slot: identity.slot || 1,
        count: myLocalCount,
        created_at: new Date().toISOString(),
      });
    }

    spawnTapEffects();
    renderAll(true);

    if (!IS_SUPABASE_CONFIGURED) {
      const updated = demoIncrement(identity.playerId);
      if (updated) {
        myServerCount = updated.count;
        myLocalCount = Math.max(myLocalCount, updated.count);
      }
      return;
    }

    // Accoda e salva su Supabase (in ordine, zero tap persi)
    saveOfflineQueue(offlineQueue + 1);
    flushIncrementQueue();
  }

  // ---------------------------------------------------------------------
  // Collegamento eventi UI + ciclo di vita iOS Safari
  // ---------------------------------------------------------------------
  nameInput.addEventListener("input", () => {
    clearOnboardingError();
    startBtn.disabled = sanitizeName(nameInput.value).length === 0;
  });

  onboardingForm.addEventListener("submit", handleOnboardingSubmit);

  // Risposta istantanea su pointerdown (niente ritardo tap / doppio conteggio)
  tapBtn.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    tapBtn.classList.add("is-pressed");
    handleTap();
  });

  const releasePressed = () => tapBtn.classList.remove("is-pressed");
  tapBtn.addEventListener("pointerup", releasePressed);
  tapBtn.addEventListener("pointercancel", releasePressed);
  tapBtn.addEventListener("pointerleave", releasePressed);

  // Accessibilità tastiera / VoiceOver (e.detail === 0 -> attivazione non pointer)
  tapBtn.addEventListener("click", (e) => {
    if (e.detail === 0) {
      handleTap();
    }
  });

  // Quando si riapre la web app su iPhone dal background
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (identity) {
      // Rinnova i backup storage ad ogni riapertura (utile contro scadenza Safari ITP)
      saveIdentity(identity);
      if (IS_SUPABASE_CONFIGURED && db) {
        fetchLeaderboard().catch(() => {});
        if (!isRealtimeConnected) {
          subscribeRealtime();
        }
        flushIncrementQueue();
      }
    }
  });

  window.addEventListener("online", () => {
    if (IS_SUPABASE_CONFIGURED && db && identity) {
      subscribeRealtime();
      flushIncrementQueue();
    }
  });

  window.addEventListener("offline", () => {
    isRealtimeConnected = false;
    if (IS_SUPABASE_CONFIGURED) {
      setStatus("offline", "Offline");
    }
  });

  // ---------------------------------------------------------------------
  // Avvio
  // ---------------------------------------------------------------------
  async function init() {
    if (IS_SUPABASE_CONFIGURED) {
      db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });
    } else {
      onboardingDemoHint.hidden = false;
      setStatus("demo", "Demo");
    }

    offlineQueue = readOfflineQueue();
    if (offlineQueue > 0 && !navigator.onLine) {
      showPendingWarning = true;
    }

    // Recupera identità da localStorage/cookie, oppure fallback IndexedDB
    identity = readLocalIdentity();
    if (!identity) {
      const fromIDB = await readIDBIdentity();
      if (fromIDB) {
        identity = fromIDB;
        saveIdentity(fromIDB);
      }
    }

    if (identity) {
      // Ripristina e rinnova la persistenza su ogni visita
      saveIdentity(identity);
      setView("app");
      renderAll(false);

      const stillValid = await verifyExistingIdentity();
      if (stillValid && IS_SUPABASE_CONFIGURED) {
        subscribeRealtime();
        flushIncrementQueue();
      }
    } else {
      setView("onboarding");
      updateSyncNotice();
    }
  }

  init();
})();
