// Novel Studio (iOS/Android PWA): đọc + nghe truyện đã dịch, đồng bộ qua Google Drive (thư mục ẩn appDataFolder).
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const DEFAULT_CLIENT_ID = "1026406418510-5vo4a44dbapdd7397gescniephptldei.apps.googleusercontent.com";
  const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  const CHUNK = 50;
  const PROGRESS_FILE = "gnes_progress.json";
  const MIME = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", avif: "image/avif" };

  // ---------- IndexedDB ----------
  const STORES = ["kv", "books", "chunks", "imgs"];
  const dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open("novel-studio", 1);
    req.onupgradeneeded = () => STORES.forEach((s) => req.result.createObjectStore(s));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = async (store, mode, fn) => {
    const db = await dbp;
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
      t.onerror = () => reject(t.error);
    });
  };
  const dbGet = (s, k) => tx(s, "readonly", (o) => o.get(k));
  const dbPut = (s, k, v) => tx(s, "readwrite", (o) => o.put(v, k));
  const dbAll = (s) => tx(s, "readonly", (o) => o.getAll());
  const dbClear = (s) => tx(s, "readwrite", (o) => o.clear());

  // ---------- Trạng thái ----------
  const st = {
    settings: { clientId: "", voice: "", rate: 1, autonext: true, wake: true, font: 18, fontFamily: "sans", theme: "auto", images: true },
    files: new Map(), // tên file trên Drive → id
    remote: {}, // id truyện → meta trên Drive
    books: {}, // id truyện → bản ghi đã tải
    progress: {}, // id → {chapter, para, ts}
    view: "library",
    prevView: "library",
    book: null,
    chapter: null, // { index, blocks, title }
    blobUrls: []
  };

  function toast(msg, ms = 3200) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast.t);
    toast.t = setTimeout(() => el.classList.add("hidden"), ms);
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const bookTitle = (m) => m.translatedTitle || m.title || "Truyện";

  async function saveSettings() { await dbPut("kv", "settings", st.settings); }
  async function saveProgress() { await dbPut("kv", "progress", st.progress); }

  // ---------- Đăng nhập Google (luồng chuyển hướng, trả token trên URL) ----------
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, "");

  async function consumeTokenFromHash() {
    if (!location.hash.includes("access_token=")) return;
    const p = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, "", location.pathname + location.search);
    if (p.get("state") !== localStorage.getItem("oauthState")) { toast("Phiên đăng nhập không khớp, hãy thử lại."); return; }
    await dbPut("kv", "token", { value: p.get("access_token"), exp: Date.now() + (Number(p.get("expires_in")) - 60) * 1000 });
    toast("Đã đăng nhập Google Drive.");
  }
  async function loginGoogle() {
    st.settings.clientId = $("set-client-id").value.trim() || DEFAULT_CLIENT_ID;
    await saveSettings();
    if (!st.settings.clientId) return toast("Hãy nhập OAuth Client ID.");
    const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem("oauthState", state);
    const q = new URLSearchParams({
      client_id: st.settings.clientId, redirect_uri: redirectUri(), response_type: "token", scope: SCOPE, state, include_granted_scopes: "true", prompt: "consent"
    });
    location.href = `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
  }
  async function getToken() {
    const t = await dbGet("kv", "token");
    if (!t || Date.now() > t.exp) throw new Error("Phiên Google đã hết hạn — vào ⚙ bấm “Đăng nhập Google”.");
    return t.value;
  }

  // ---------- Google Drive REST ----------
  async function dfetch(url, opts = {}) {
    const token = await getToken();
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } });
    if (res.status === 401) { await dbPut("kv", "token", null); throw new Error("Phiên Google đã hết hạn — đăng nhập lại trong ⚙."); }
    if (!res.ok) throw new Error(`Google Drive ${res.status}`);
    return res;
  }
  async function listFiles() {
    st.files.clear();
    let pageToken = "";
    do {
      const q = new URLSearchParams({ spaces: "appDataFolder", pageSize: "1000", fields: "nextPageToken,files(id,name)" });
      if (pageToken) q.set("pageToken", pageToken);
      const data = await (await dfetch(`https://www.googleapis.com/drive/v3/files?${q}`)).json();
      (data.files || []).forEach((f) => st.files.set(f.name, f.id));
      pageToken = data.nextPageToken || "";
    } while (pageToken);
  }
  const readFile = async (name) => {
    const id = st.files.get(name);
    return id ? (await dfetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).arrayBuffer() : null;
  };
  async function gunzipJson(buf) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
    return JSON.parse(await new Response(stream).text());
  }
  async function writeJson(name, obj) {
    const id = st.files.get(name);
    const body = JSON.stringify(obj);
    if (id) {
      await dfetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body });
      return;
    }
    const boundary = "gnes" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name, parents: ["appDataFolder"] });
    const payload = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n`, body, `\r\n--${boundary}--`]);
    const res = await dfetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
      method: "POST", headers: { "Content-Type": `multipart/related; boundary=${boundary}` }, body: payload
    });
    st.files.set(name, (await res.json()).id);
  }

  // ---------- Vị trí đọc/nghe ----------
  function mergeProgress(remote) {
    let changed = null;
    for (const [id, p] of Object.entries((remote && remote.books) || {})) {
      const cur = st.progress[id];
      if (!cur || (p.ts || 0) > (cur.ts || 0)) { st.progress[id] = { chapter: p.chapter, para: p.para, ts: p.ts }; changed = id; }
    }
    return changed;
  }
  async function pullProgress(announce) {
    const buf = await readFile(PROGRESS_FILE);
    if (!buf) return;
    const changed = mergeProgress(JSON.parse(new TextDecoder().decode(buf)));
    if (changed) {
      await saveProgress();
      if (announce) {
        const b = st.remote[changed] || (st.books[changed] && st.books[changed].meta);
        toast(`Vị trí mới nhất${b ? " của “" + bookTitle(b) + "”" : ""}: chương ${st.progress[changed].chapter + 1}.`);
      }
    }
  }
  let pushTimer = null;
  function schedulePush(now) {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushProgress, now ? 0 : 20000);
  }
  async function pushProgress() {
    try {
      await getToken();
      await listFiles();
      const buf = await readFile(PROGRESS_FILE);
      if (buf) mergeProgress(JSON.parse(new TextDecoder().decode(buf)));
      const books = {};
      for (const [id, p] of Object.entries(st.progress)) books[id] = { chapter: p.chapter, para: p.para, ts: p.ts, device: "phone" };
      await writeJson(PROGRESS_FILE, { updatedAt: Date.now(), books });
    } catch {} // chưa đăng nhập / offline: bỏ qua, lần sau gửi
  }
  function savePos(bookId, chapter, para) {
    st.progress[bookId] = { chapter, para, ts: Date.now() };
    saveProgress();
    schedulePush(false);
  }

  // ---------- Thư viện / tải truyện ----------
  async function loadLocal() {
    st.settings = { ...st.settings, ...((await dbGet("kv", "settings")) || {}) };
    if (!st.settings.clientId) st.settings.clientId = DEFAULT_CLIENT_ID;
    st.progress = (await dbGet("kv", "progress")) || {};
    st.remote = (await dbGet("kv", "remote")) || {};
    for (const b of await dbAll("books")) st.books[b.meta.id] = b;
  }

  async function refreshRemote() {
    $("lib-status").textContent = "Đang kết nối Drive…";
    try {
      await listFiles();
      const re = /^gnes_book_(.+)_meta\.json\.gz$/;
      const remote = {};
      for (const name of st.files.keys()) {
        const m = name.match(re);
        if (!m) continue;
        const buf = await readFile(name);
        if (buf) remote[m[1]] = await gunzipJson(buf);
      }
      st.remote = remote;
      await dbPut("kv", "remote", remote);
      await pullProgress(true);
      $("lib-status").textContent = `Đã cập nhật ${new Date().toLocaleTimeString("vi-VN")}`;
    } catch (e) {
      $("lib-status").textContent = "";
      toast(e.message, 5000);
    }
    renderLibrary();
  }

  async function downloadBook(id, btn) {
    const meta = st.remote[id];
    if (!meta) return toast("Hãy cập nhật từ Drive trước.");
    const rec = st.books[id] || { meta, hashes: {}, images: false };
    const setMsg = (m) => { if (btn) btn.textContent = m; };
    try {
      await getToken();
      if (!st.files.size) await listFiles();
      const total = meta.chunks.length;
      let n = 0;
      for (const c of meta.chunks) {
        n++;
        setMsg(`Tải ${n}/${total}…`);
        if (rec.hashes[c.k] === c.hash && (await dbGet("chunks", `${id}:${c.k}`))) continue;
        const buf = await readFile(`gnes_book_${id}_c${c.k}.json.gz`);
        if (!buf) continue;
        const chunk = await gunzipJson(buf);
        await dbPut("chunks", `${id}:${c.k}`, chunk);
        rec.hashes[c.k] = c.hash;
      }
      if (st.settings.images && meta.withImages) {
        const wanted = new Set();
        if (meta.coverKey) wanted.add(`${meta.coverKey}.${meta.coverExt}`);
        for (const c of meta.chunks) {
          const chunk = await dbGet("chunks", `${id}:${c.k}`);
          (chunk ? chunk.chapters : []).forEach((ch) => (ch.images || []).forEach((im) => im.ok && wanted.add(`${im.key}.${im.ext}`)));
        }
        let i = 0;
        for (const fn of wanted) {
          i++;
          if (await dbGet("imgs", `${id}:${fn}`)) continue;
          setMsg(`Ảnh ${i}/${wanted.size}…`);
          const buf = await readFile(`gnes_img_${id}_${fn}`);
          if (buf) await dbPut("imgs", `${id}:${fn}`, new Blob([buf], { type: MIME[fn.split(".").pop()] || "image/jpeg" }));
        }
        rec.images = true;
      }
      rec.meta = meta;
      st.books[id] = rec;
      await dbPut("books", id, rec);
      toast(`Đã tải “${bookTitle(meta)}”.`);
    } catch (e) {
      toast(e.message, 5000);
    }
    renderLibrary();
    if (st.view === "book" && st.book === id) renderBook();
  }

  async function coverUrl(id, meta) {
    if (!meta.coverKey) return "";
    const blob = await dbGet("imgs", `${id}:${meta.coverKey}.${meta.coverExt}`);
    if (!blob) return "";
    const u = URL.createObjectURL(blob);
    st.blobUrls.push(u);
    return u;
  }

  async function renderLibrary() {
    const list = $("lib-list");
    const ids = [...new Set([...Object.keys(st.books), ...Object.keys(st.remote)])];
    $("lib-empty").classList.toggle("hidden", ids.length > 0);
    list.innerHTML = "";
    for (const id of ids) {
      const local = st.books[id];
      const meta = (local && local.meta) || st.remote[id];
      const remote = st.remote[id];
      const outdated = local && remote && remote.chunks.some((c) => local.hashes[c.k] !== c.hash);
      const cover = await coverUrl(id, meta);
      const card = document.createElement("div");
      card.className = "card";
      const prog = st.progress[id];
      card.innerHTML = `${cover ? `<img class="cover" src="${cover}" alt="">` : '<div class="cover"></div>'}
        <div class="info"><div class="name">${esc(bookTitle(meta))}</div>
        <div class="sub">${meta.translatedCount || 0}/${meta.chaptersCount || 0} chương đã dịch${prog ? ` · nghe tới chương ${prog.chapter + 1}` : ""}</div></div>`;
      const btn = document.createElement("button");
      btn.className = "btn" + (local && !outdated ? "" : " primary");
      btn.textContent = !local ? "Tải về" : outdated ? "Cập nhật" : "Mở";
      btn.onclick = () => (local && !outdated ? openBook(id) : downloadBook(id, btn));
      card.appendChild(btn);
      if (local && !outdated) card.querySelector(".info").onclick = () => openBook(id);
      list.appendChild(card);
    }
  }

  // ---------- Mục lục ----------
  function openBook(id) {
    st.book = id;
    $("ch-search").value = "";
    show("book");
    renderBook();
  }
  function renderBook() {
    const rec = st.books[st.book];
    if (!rec) return show("library");
    $("title").textContent = bookTitle(rec.meta);
    const q = $("ch-search").value.trim().toLowerCase();
    const prog = st.progress[st.book];
    const list = $("ch-list");
    list.innerHTML = "";
    rec.meta.chapters.forEach((c) => {
      const name = c.translatedTitle || c.title || `Chương ${c.index + 1}`;
      if (q && !name.toLowerCase().includes(q) && String(c.index + 1) !== q) return;
      const row = document.createElement("div");
      row.className = "row" + (prog && prog.chapter === c.index ? " current" : "") + (c.translated ? "" : " off");
      row.innerHTML = `<span>${esc(name)}</span><span class="muted small">${c.index + 1}</span>`;
      if (c.translated) row.onclick = () => openChapter(c.index, 0);
      list.appendChild(row);
    });
    $("btn-continue").classList.toggle("hidden", !prog);
    const cur = list.querySelector(".current");
    if (cur && !q) cur.scrollIntoView({ block: "center" });
  }

  // ---------- Đọc chương ----------
  function blocksOf(text, images) {
    const out = [];
    for (const part of String(text).split(/(\[\[IMG_\d+\]\])/g)) {
      const m = part.match(/^\[\[IMG_(\d+)\]\]$/);
      if (m) {
        const img = images && images[Number(m[1])];
        if (img && img.ok) out.push({ type: "img", img });
        continue;
      }
      part.split(/\n+/).map((l) => l.trim()).filter(Boolean).forEach((t) => out.push({ type: "p", text: t }));
    }
    return out;
  }

  async function loadChapter(index) {
    const rec = st.books[st.book];
    const chunk = await dbGet("chunks", `${st.book}:${Math.floor(index / CHUNK)}`);
    const ch = chunk && chunk.chapters.find((c) => c.index === index);
    if (!ch) return null;
    const meta = rec.meta.chapters.find((c) => c.index === index) || {};
    return { index, title: ch.translatedTitle || meta.translatedTitle || meta.title || `Chương ${index + 1}`, blocks: blocksOf(ch.translatedText, ch.images) };
  }

  async function openChapter(index, para, autoplay) {
    tts.stopSpeech();
    const ch = await loadChapter(index);
    if (!ch) return toast("Chương này chưa được tải hoặc chưa dịch.");
    st.chapter = ch;
    st.blobUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
    const el = $("reader");
    el.innerHTML = `<h2>${esc(ch.title)}</h2>`;
    for (let i = 0; i < ch.blocks.length; i++) {
      const b = ch.blocks[i];
      let node;
      if (b.type === "p") {
        node = document.createElement("p");
        node.textContent = b.text;
      } else {
        node = document.createElement("figure");
        const blob = await dbGet("imgs", `${st.book}:${b.img.key}.${b.img.ext}`);
        if (blob) {
          const u = URL.createObjectURL(blob);
          st.blobUrls.push(u);
          node.innerHTML = `<img src="${u}" alt="${esc(b.img.alt || "")}">`;
        } else node.innerHTML = `<span class="muted small">🖼 ${esc(b.img.alt || "Ảnh minh họa")}</span>`;
      }
      node.dataset.i = i;
      el.appendChild(node);
    }
    show("reader");
    $("title").textContent = ch.title;
    tts.pos = Math.min(Math.max(0, para || 0), Math.max(0, ch.blocks.length - 1));
    tts.mark();
    savePos(st.book, index, tts.pos);
    window.scrollTo(0, 0);
    if (para) scrollToBlock(tts.pos);
    $("btn-prev-ch").disabled = !neighbor(index, -1);
    $("btn-next-ch").disabled = !neighbor(index, 1);
    $("player").classList.remove("hidden");
    $("player-title").textContent = `${bookTitle(st.books[st.book].meta)} · ${ch.title}`;
    if (autoplay) tts.play();
  }
  function neighbor(index, dir) {
    const list = st.books[st.book].meta.chapters;
    let i = index + dir;
    while (i >= 0 && i < list.length) {
      const c = list.find((x) => x.index === i);
      if (c && c.translated) return i;
      i += dir;
    }
    return null;
  }
  function scrollToBlock(i) {
    const n = $("reader").querySelector(`[data-i="${i}"]`);
    if (n) n.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  // ---------- Nghe (Web Speech API) ----------
  const tts = {
    active: false, pos: 0, segs: [], seg: 0, token: 0, wake: null,
    mark() {
      $("reader").querySelectorAll(".active").forEach((n) => n.classList.remove("active"));
      const n = $("reader").querySelector(`[data-i="${tts.pos}"]`);
      if (n) n.classList.add("active");
      tts.progress();
    },
    progress() {
      const total = st.chapter ? st.chapter.blocks.length : 0;
      const pct = total ? Math.round(((tts.pos + 1) / total) * 100) : 0;
      const fill = $("player-progress-fill");
      if (fill) fill.style.width = pct + "%";
      const bar = $("player-progress");
      if (bar) bar.setAttribute("aria-valuenow", String(pct));
    },
    voice() {
      const vs = speechSynthesis.getVoices();
      return vs.find((v) => v.voiceURI === st.settings.voice) || vs.find((v) => /^vi/i.test(v.lang)) || null;
    },
    split(text, max = 190) {
      const sentences = text.split(/(?<=[.!?…。！？])\s+/);
      const out = [];
      for (let s of sentences) {
        while (s.length > max) {
          let cut = s.lastIndexOf(",", max);
          if (cut < 40) cut = s.lastIndexOf(" ", max);
          if (cut < 40) cut = max;
          out.push(s.slice(0, cut + 1).trim());
          s = s.slice(cut + 1);
        }
        if (s.trim()) out.push(s.trim());
      }
      return out.length ? out : [text];
    },
    async play() {
      if (!st.chapter) return;
      tts.active = true;
      $("p-play").textContent = "⏸";
      if (st.settings.wake && navigator.wakeLock) navigator.wakeLock.request("screen").then((w) => (tts.wake = w)).catch(() => {});
      tts.speakBlock(tts.pos);
      tts.media();
    },
    pause() {
      tts.active = false;
      tts.stopSpeech();
      $("p-play").textContent = "▶";
      if (tts.wake) { tts.wake.release().catch(() => {}); tts.wake = null; }
      schedulePush(true);
    },
    stopSpeech() {
      tts.token++;
      speechSynthesis.cancel();
    },
    speakBlock(i) {
      const ch = st.chapter;
      if (!ch) return;
      if (i >= ch.blocks.length) return tts.nextChapter();
      tts.pos = i;
      tts.mark();
      scrollToBlock(i);
      savePos(st.book, ch.index, i);
      const b = ch.blocks[i];
      const my = ++tts.token;
      speechSynthesis.cancel();
      if (b.type === "img") {
        setTimeout(() => { if (tts.active && my === tts.token) tts.speakBlock(i + 1); }, 2500);
        return;
      }
      tts.segs = tts.split(b.text);
      tts.seg = 0;
      tts.speakSeg(my);
    },
    speakSeg(my) {
      if (!tts.active || my !== tts.token) return;
      if (tts.seg >= tts.segs.length) return tts.speakBlock(tts.pos + 1);
      const u = new SpeechSynthesisUtterance(tts.segs[tts.seg]);
      const v = tts.voice();
      if (v) { u.voice = v; u.lang = v.lang; } else u.lang = "vi-VN";
      u.rate = st.settings.rate;
      const next = () => { if (my === tts.token) { tts.seg++; tts.speakSeg(my); } };
      u.onend = next;
      u.onerror = (e) => { if (e.error !== "interrupted" && e.error !== "canceled") next(); };
      speechSynthesis.speak(u);
    },
    async nextChapter() {
      const to = st.settings.autonext ? neighbor(st.chapter.index, 1) : null;
      if (to === null) { tts.pause(); return toast("Hết chương."); }
      await openChapter(to, 0, true);
    },
    skip(d) {
      if (!st.chapter) return;
      const i = Math.min(Math.max(0, tts.pos + d), st.chapter.blocks.length - 1);
      if (tts.active) tts.speakBlock(i);
      else { tts.pos = i; tts.mark(); scrollToBlock(i); savePos(st.book, st.chapter.index, i); }
    },
    media() {
      if (!("mediaSession" in navigator)) return;
      const rec = st.books[st.book];
      navigator.mediaSession.metadata = new MediaMetadata({ title: st.chapter.title, artist: bookTitle(rec.meta), album: "Novel Studio" });
      navigator.mediaSession.setActionHandler("play", () => tts.play());
      navigator.mediaSession.setActionHandler("pause", () => tts.pause());
      navigator.mediaSession.setActionHandler("nexttrack", () => tts.skip(1));
      navigator.mediaSession.setActionHandler("previoustrack", () => tts.skip(-1));
    }
  };

  // ---------- Điều hướng ----------
  function show(view) {
    if (view !== st.view) st.prevView = st.view;
    st.view = view;
    for (const v of ["library", "book", "reader", "settings"]) $(`view-${v}`).classList.toggle("hidden", v !== view);
    $("btn-back").classList.toggle("hidden", view === "library");
    $("btn-settings").classList.toggle("hidden", view === "settings");
    $("player").classList.toggle("hidden", !(view === "reader" || (view === "book" && st.chapter && tts.active)));
    if (view === "library") $("title").textContent = "Novel Studio";
    if (view === "settings") { $("title").textContent = "Cài đặt"; fillSettings(); }
    if (view === "book") $("title").textContent = bookTitle(st.books[st.book].meta);
  }
  function back() {
    if (st.view === "reader") { tts.pause(); show("book"); renderBook(); }
    else if (st.view === "settings") show(st.prevView === "settings" ? "library" : st.prevView);
    else show("library");
  }

  // ---------- Cài đặt ----------
  function fillVoices() {
    const sel = $("set-voice");
    const vs = speechSynthesis.getVoices();
    const vi = vs.filter((v) => /^vi/i.test(v.lang));
    // Ưu tiên giọng Google / Enhanced / Premium / High quality
    const score = (v) => {
      const n = v.name.toLowerCase();
      let s = 0;
      if (/google/.test(n)) s += 100;
      if (/enhanced|premium|high.?quality|natural|wave(net)?/.test(n)) s += 50;
      if (/vi|vn/.test(v.lang)) s += 10;
      return s;
    };
    const list = (vi.length ? vi : vs).sort((a, b) => score(b) - score(a));
    sel.innerHTML = list.map((v) => `<option value="${esc(v.voiceURI)}">${esc(v.name)} (${esc(v.lang)})${score(v) > 100 ? " ⭐" : ""}</option>`).join("") || '<option value="">(Mặc định của máy)</option>';
    if (st.settings.voice) sel.value = st.settings.voice;
    if (!vi.length && vs.length) $("login-status").dataset.novi = "1";
  }
  async function fillSettings() {
    $("set-client-id").value = st.settings.clientId;
    $("set-redirect").textContent = redirectUri();
    $("set-rate").value = st.settings.rate;
    $("set-rate-val").textContent = Number(st.settings.rate).toFixed(2) + "x";
    $("set-autonext").checked = st.settings.autonext;
    $("set-wake").checked = st.settings.wake;
    $("set-font").value = st.settings.font;
    $("set-font-val").textContent = st.settings.font;
    $("set-font-family").value = st.settings.fontFamily || "sans";
    $("set-theme").value = st.settings.theme || "auto";
    $("set-images").checked = st.settings.images;
    fillVoices();
    const t = await dbGet("kv", "token");
    const ok = t && Date.now() < t.exp;
    $("login-status").textContent = ok ? `✓ Đã đăng nhập (còn khoảng ${Math.max(1, Math.round((t.exp - Date.now()) / 60000))} phút).` : "Chưa đăng nhập hoặc phiên đã hết hạn. Đọc/nghe truyện đã tải vẫn dùng bình thường khi không có mạng.";
  }
  const READER_FONTS = { sans: "var(--font-sans)", serif: "var(--font-serif)", mono: "var(--font-mono)" };
  function applyFont() {
    const root = document.documentElement;
    root.style.setProperty("--font-size", st.settings.font + "px");
    root.style.setProperty("--reader-font", READER_FONTS[st.settings.fontFamily] || "var(--font-sans)");
  }
  function applyTheme() {
    const root = document.documentElement;
    const t = st.settings.theme || "auto";
    if (t === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", t);
  }

  function bind() {
    $("btn-back").onclick = back;
    $("btn-settings").onclick = () => show("settings");
    $("btn-refresh").onclick = refreshRemote;
    $("btn-login").onclick = loginGoogle;
    $("btn-logout").onclick = async () => { await dbPut("kv", "token", null); fillSettings(); toast("Đã đăng xuất."); };
    $("btn-continue").onclick = () => {
      const p = st.progress[st.book];
      if (p) openChapter(p.chapter, p.para, true);
    };
    $("btn-update-book").onclick = async (e) => {
      try { await getToken(); await refreshRemote(); } catch (err) { return toast(err.message, 5000); }
      await downloadBook(st.book, e.target);
      e.target.textContent = "⟳ Cập nhật";
    };
    $("ch-search").oninput = renderBook;
    $("btn-prev-ch").onclick = () => { const n = neighbor(st.chapter.index, -1); if (n !== null) openChapter(n, 0, tts.active); };
    $("btn-next-ch").onclick = () => { const n = neighbor(st.chapter.index, 1); if (n !== null) openChapter(n, 0, tts.active); };
    $("p-play").onclick = () => (tts.active ? tts.pause() : tts.play());
    $("p-prev").onclick = () => tts.skip(-1);
    $("p-next").onclick = () => tts.skip(1);
    $("p-stop").onclick = () => { tts.pause(); tts.pos = 0; tts.mark(); };
    $("p-goto").onclick = () => scrollToBlock(tts.pos);
    $("reader").onclick = (e) => {
      const n = e.target.closest("[data-i]");
      if (!n) return;
      tts.pos = Number(n.dataset.i);
      tts.mark();
      if (tts.active) tts.speakBlock(tts.pos);
      else savePos(st.book, st.chapter.index, tts.pos);
    };
    const upd = () => { saveSettings(); applyFont(); };
    $("set-voice").onchange = () => { st.settings.voice = $("set-voice").value; upd(); };
    $("set-rate").oninput = () => { st.settings.rate = Number($("set-rate").value); $("set-rate-val").textContent = st.settings.rate.toFixed(2) + "x"; upd(); };
    $("set-autonext").onchange = () => { st.settings.autonext = $("set-autonext").checked; upd(); };
    $("set-wake").onchange = () => { st.settings.wake = $("set-wake").checked; upd(); };
    $("set-font").oninput = () => { st.settings.font = Number($("set-font").value); $("set-font-val").textContent = st.settings.font; upd(); };
    $("set-font-family").onchange = () => { st.settings.fontFamily = $("set-font-family").value; upd(); };
    $("set-theme").onchange = () => { st.settings.theme = $("set-theme").value; applyTheme(); upd(); };
    $("set-images").onchange = () => { st.settings.images = $("set-images").checked; upd(); };
    $("set-client-id").onchange = () => { st.settings.clientId = $("set-client-id").value.trim(); upd(); };
    $("btn-clear").onclick = async () => {
      if (!confirm("Xóa toàn bộ truyện đã tải trên máy này? (Dữ liệu trên Drive không mất.)")) return;
      for (const s of ["books", "chunks", "imgs"]) await dbClear(s);
      st.books = {};
      renderLibrary();
      toast("Đã xóa.");
    };
    $("btn-nuke").onclick = async () => {
      if (!confirm("⚠️ XÓA SẠCH HỆT: truyện, cài đặt, token, tiến độ đọc CỤC BỘ. Drive KHÔNG bị ảnh hưởng. Tiếp tục?")) return;
      if (!confirm("Xác nhận lần 2: Mọi thứ trên máy này sẽ mất. Bạn phải đăng nhập Drive lại.")) return;
      for (const s of ["books", "chunks", "imgs", "kv"]) await dbClear(s);
      st.books = {}; st.settings = {}; st.token = null;
      renderLibrary(); fillSettings();
      toast("Đã reset về mới cài. F5 để load lại.");
      setTimeout(() => location.reload(), 1500);
    };
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) schedulePush(true);
      else if (tts.active && st.settings.wake && navigator.wakeLock) navigator.wakeLock.request("screen").then((w) => (tts.wake = w)).catch(() => {});
    });
    window.addEventListener("pagehide", () => schedulePush(true));
    if ("speechSynthesis" in window) speechSynthesis.onvoiceschanged = fillVoices;
  }

  (async () => {
    await consumeTokenFromHash();
    await loadLocal();
    applyFont();
    applyTheme();
    bind();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
    renderLibrary();
    show("library");
    // có token còn hạn → tự lấy vị trí mới nhất
    try {
      await getToken();
      await listFiles();
      await pullProgress(true);
      renderLibrary();
    } catch {}
  })();

  window.__ns = { st, blocksOf, tts, mergeProgress }; // phục vụ kiểm thử
})();
