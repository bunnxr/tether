(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const vis = (node, on) => node.toggleAttribute("hidden", !on);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- settings: kept in this browser only (localStorage may be unavailable) ----------
  const defaults = { vib: true, snd: true, flash: true, wake: true, pc: "", h24: true, theme: "dark", split: 50, songAlert: "popup" };
  let cfg = { ...defaults };
  try { cfg = { ...defaults, ...JSON.parse(localStorage.getItem("pcpanel") || "{}") }; } catch { }
  const save = () => { try { localStorage.setItem("pcpanel", JSON.stringify(cfg)); } catch { } };
  // what was last synced per PC, so Sync knows which side changed since
  let clipSync = {};
  try { clipSync = JSON.parse(localStorage.getItem("tether-clip") || "{}"); } catch { }
  const saveClipSync = () => { try { localStorage.setItem("tether-clip", JSON.stringify(clipSync)); } catch { } };

  // ---------- state ----------
  const pcs = new Map();     // pc -> { online, info, stats }
  const HIST = 60;           // chart points kept per PC (one every ~3 s while the panel is open)
  const hist = new Map();    // pc -> { cpu, ram, gpu, down, up }
  const media = new Map();   // pc -> { np, vol, mute, mic, at }
  const clips = new Map();   // pc -> { text, at }
  const power = new Map();   // pc -> pending { kind, at } | null
  const lastTrack = new Map(); // pc -> last seen track key for detecting song changes
  let notifs = [];
  let unread = 0;
  let freshNotifId = null;
  let peekTimer = 0, peekTarget = null, peekUntil = 0, returnTo = null;
  let npNewTimer = 0, alertsFreshTimer = 0;
  let current = cfg.pc;
  let page = "home";
  let sortBy = "cpu";
  let blocked = new Set();   // PC names the owner removed; ignored until allowed again

  // ---------- theme ----------
  function applyTheme() {
    document.documentElement.dataset.theme = cfg.theme;
    $("themeColor").content = { dark: "#050609", oled: "#000000", light: "#f4f5f9" }[cfg.theme] || "#050609";
    requestAnimationFrame(() => { drawCharts(); startWave(); });
  }

  // ---------- clock: every digit rolls when it changes ----------
  function setSlot(id, ch, animate) {
    const s = $(id);
    s.hidden = ch === "";
    const cur = [...s.children].filter((c) => !c.classList.contains("out")).pop();
    if (cur && cur.textContent === ch) return;
    s.querySelectorAll(".out").forEach((o) => o.remove());
    if (cur) {
      if (animate && !reduced) { cur.classList.add("out"); cur.addEventListener("animationend", () => cur.remove(), { once: true }); }
      else cur.remove();
    }
    s.append(el("span", "dg" + (animate && cur && !reduced ? " in" : ""), ch));
  }
  let firstTick = true;
  function tick() {
    const d = new Date();
    const h = d.getHours(), m = d.getMinutes(), s = d.getSeconds();
    const hs = cfg.h24 ? String(h).padStart(2, "0") : String(h % 12 || 12).padStart(2, " ");
    const ms = String(m).padStart(2, "0"), ss = String(s).padStart(2, "0");
    const anim = !firstTick && document.visibilityState === "visible";
    setSlot("h1", hs[0].trim(), anim); setSlot("h2", hs[1], anim);
    setSlot("m1", ms[0], anim); setSlot("m2", ms[1], anim);
    setSlot("s1", ss[0], anim); setSlot("s2", ss[1], anim);
    $("ampm").textContent = cfg.h24 ? "" : (h < 12 ? "AM" : "PM");
    const bar = $("minBar");
    if (s === 0 || firstTick) { bar.style.transition = "none"; bar.style.transform = `scaleX(${s / 60})`; void bar.offsetWidth; bar.style.transition = ""; }
    requestAnimationFrame(() => { bar.style.transform = `scaleX(${(s + 1) / 60})`; });
    const wd = d.toLocaleDateString(undefined, { weekday: "long" });
    const rest = d.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
    const date = $("date");
    if (date.dataset.v !== wd + rest) { date.dataset.v = wd + rest; date.replaceChildren(el("b", null, wd), document.createTextNode(" · " + rest)); }
    firstTick = false;
    everySecond();
  }

  // ---------- audio / wake lock (with iOS silent-video fallback) ----------
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const NOSLEEP_MP4 = "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAJYbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAeR0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAGAbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAD6AAAA+hVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABK21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOtzdGJsAAAAg3N0c2QAAAAAAAAAAQAAAHNhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAHWF2Y0MBQoAK/+EABmdCgAr7iAEABGjOOIAAAAAYc3R0cwAAAAAAAAABAAAAAQAAA+gAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAGHN0c3oAAAAAAAAAAAAAAAEAAAGKAAAAFHN0Y28AAAAAAAAAAQAAAoAAAAGSbWRhdAAAAYZliIQIaBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIA=";
  let audioCtx = null, wakeLock = null, noSleepVid = null, wakeBusy = false, wakeInteracted = false;

  function ensureNoSleepVideo() {
    if (noSleepVid) return noSleepVid;
    const v = document.createElement("video");
    v.setAttribute("playsinline", "");
    v.setAttribute("webkit-playsinline", "");
    v.setAttribute("muted", "");
    v.setAttribute("loop", "");
    v.setAttribute("aria-hidden", "true");
    v.playsInline = true;
    v.muted = true;
    v.loop = true;
    v.disablePictureInPicture = true;
    v.preload = "auto";
    v.style.cssText = "position:fixed;width:1px;height:1px;left:-9px;top:-9px;opacity:0;pointer-events:none";
    v.src = NOSLEEP_MP4;
    v.addEventListener("play", updateWakeLabel);
    v.addEventListener("pause", updateWakeLabel);
    document.body.append(v);
    noSleepVid = v;
    return v;
  }
  async function wakeVideo(on) {
    if (!on) {
      if (noSleepVid && !noSleepVid.paused) try { noSleepVid.pause(); } catch { }
      return false;
    }
    try {
      const v = ensureNoSleepVideo();
      if (v.paused) await v.play();
      return !v.paused;
    } catch { return false; }
  }
  function updateWakeLabel() {
    if (!cfg.wake) { $("wlState").textContent = "Off"; return; }
    const vidOn = !!(noSleepVid && !noSleepVid.paused);
    if (wakeLock || vidOn) $("wlState").textContent = "On";
    else if (isIOS || "wakeLock" in navigator) $("wlState").textContent = "Tap anywhere to keep screen on";
    else $("wlState").textContent = "Not supported in this browser";
  }
  function unlock() {
    wakeInteracted = true;
    if (!audioCtx) try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { }
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => { });
    if (cfg.wake) wake(true);
  }
  ["pointerdown", "touchend", "click", "keydown"].forEach((ev) => document.addEventListener(ev, unlock, { capture: true, passive: true }));

  async function wake(on) {
    if (!on) {
      if (wakeLock) { try { await wakeLock.release(); } catch { } wakeLock = null; }
      await wakeVideo(false);
      updateWakeLabel();
      return;
    }
    if (wakeBusy) return;
    wakeBusy = true;
    try {
      if ("wakeLock" in navigator && !wakeLock) {
        try {
          const wl = await navigator.wakeLock.request("screen");
          wakeLock = wl;
          wl.addEventListener("release", () => {
            if (wakeLock === wl) wakeLock = null;
            updateWakeLabel();
            if (cfg.wake && document.visibilityState === "visible" && wakeInteracted) {
              setTimeout(() => { if (cfg.wake && document.visibilityState === "visible") wake(true); }, 250);
            }
          });
        } catch { }
      }
      if (isIOS || !("wakeLock" in navigator) || !wakeLock) {
        await wakeVideo(true);
      }
    } finally {
      wakeBusy = false;
      updateWakeLabel();
    }
  }
  function onWakeVisible() {
    if (document.visibilityState !== "visible") return;
    firstTick = true; tick();
    if (cfg.wake) wake(true);
  }
  document.addEventListener("visibilitychange", onWakeVisible);
  addEventListener("pageshow", onWakeVisible);
  addEventListener("focus", onWakeVisible);
  function beep() {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    [0, 0.18].forEach((off, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = i ? 1046 : 784; o.type = "sine";
      g.gain.setValueAtTime(0.0001, t + off); g.gain.exponentialRampToValueAtTime(0.25, t + off + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.16);
      o.connect(g).connect(audioCtx.destination); o.start(t + off); o.stop(t + off + 0.2);
    });
  }
  function alertUser() {
    if (cfg.vib && navigator.vibrate) navigator.vibrate([220, 120, 220]);
    if (cfg.snd) beep();
    peekView("notif");
  }

  // ---------- toasts ----------
  function toast(msg, kind) {
    const t = el("div", "toast" + (kind ? " " + kind : ""), msg);
    const box = $("toasts");
    box.append(t);
    while (box.children.length > 3) box.firstChild.remove();
    requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add("in")));
    setTimeout(() => { t.classList.remove("in"); setTimeout(() => t.remove(), 350); }, 2800);
  }
  function showTrackPopup(np) {
    const box = $("toasts");
    box.querySelectorAll(".toast.song").forEach((old) => old.remove());
    const t = el("div", "toast song");
    const ic = el("span", "sicon");
    ic.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
    const body = el("div", "sbody");
    body.append(el("div", "stitle", np.title));
    const sub = [np.artist, np.app].filter(Boolean).join(" · ");
    if (sub) body.append(el("div", "ssub", sub));
    t.append(ic, body);
    const dismiss = () => {
      clearTimeout(t._hide);
      t.classList.remove("in");
      setTimeout(() => t.remove(), 350);
    };
    t.onclick = () => {
      dismiss();
      clearPeek();
      const target = sideways.matches ? $("duo") : $("mediaWrap");
      if (!target || target.hidden) return;
      if (page !== "home") goTo("home", true);
      homeSec = target; peekUntil = Date.now() + 1000; trackPause = Math.max(trackPause, peekUntil);
      homePage.scrollTo({ top: sideways.matches ? target.offsetTop : Math.max(0, target.offsetTop - 8), behavior: reduced ? "auto" : "smooth" });
    };
    box.append(t);
    while (box.children.length > 3) box.firstChild.remove();
    requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add("in")));
    t._hide = setTimeout(dismiss, 4500);
  }

  // ---------- websocket ----------
  let ws, retry = 0, pingT, fails = 0;
  function connect() {
    const url = location.origin.replace(/^http/, "ws") + "/ws/ui";
    $("srvInfo").textContent = url;
    ws = new WebSocket(url);
    ws.onopen = () => {
      retry = 0; fails = 0; setConn(true);
      clearInterval(pingT); pingT = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 30000);
    };
    ws.onmessage = (ev) => { if (ev.data === "pong") return; let m; try { m = JSON.parse(ev.data); } catch { return; } handle(m); };
    ws.onclose = () => {
      setConn(false); clearInterval(pingT);
      fails++;
      // After repeated failures the Access session has probably expired: reload to log in again.
      if (fails >= 6) { location.reload(); return; }
      setTimeout(connect, Math.min(30000, 1000 * 2 ** retry++));
    };
  }
  function send(obj) { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; } toast("Not connected to the server", "err"); return false; }
  const cmd = (name, extra) => send({ type: "cmd", pc: current, cmd: name, ...extra });
  function setConn(on) { $("srvDot").classList.toggle("on", on); $("srvTxt").textContent = on ? "live" : "reconnecting"; }
  $("reconn").onclick = () => { try { ws.close(); } catch { } };

  function handle(m) {
    switch (m.type) {
      case "snapshot":
        blocked = new Set(m.blocked || []);
        $("meInfo").textContent = m.me || "–";
        for (const v of pcs.values()) v.online = false;
        for (const p of m.pcs) pcs.set(p.pc, { ...(pcs.get(p.pc) || {}), online: true, info: p.info });
        for (const n of blocked) pcs.delete(n);
        notifs = m.notifs || [];
        renderPcs(); renderNotifs(); renderAll(); renderBlocked();
        break;
      case "pc-removed":
        blocked = new Set(m.blocked || []);
        pcs.delete(m.pc); hist.delete(m.pc); media.delete(m.pc); clips.delete(m.pc); power.delete(m.pc);
        if (current === m.pc) current = "";
        renderPcs(); renderAll(); renderBlocked();
        toast("Removed " + m.pc, "ok");
        break;
      case "blocked": blocked = new Set(m.blocked || []); renderBlocked(); break;
      case "pc": {
        if (blocked.has(m.pc)) break;
        const p = pcs.get(m.pc) || {};
        p.online = m.online; if (m.info) p.info = m.info;
        if (!m.online) { p.stats = null; media.delete(m.pc); power.delete(m.pc); }
        pcs.set(m.pc, p);
        renderPcs(); renderAll();
        break;
      }
      case "stats": {
        if (blocked.has(m.pc)) break;
        const p = pcs.get(m.pc) || { online: true, info: {} };
        p.stats = m; p.online = true; pcs.set(m.pc, p);
        const h = histFor(m.pc);
        h.cpu.push(clamp(m.cpu)); h.ram.push(clamp(m.ram && m.ram.percent));
        h.gpu.push(m.gpu ? clamp(m.gpu.load) : 0);
        h.down.push(m.net ? m.net.down : 0); h.up.push(m.net ? m.net.up : 0);
        for (const k in h) if (h[k].length > HIST) h[k].shift();
        if (!current) renderPcs();
        if (m.pc === current) { renderStats(); if (page === "procs") renderProcs(); }
        break;
      }
      case "media": {
        if (blocked.has(m.pc)) break;
        const np = m.np;
        const trackKey = np && np.title ? `${np.title}\0${np.artist || ""}\0${np.app || ""}` : "";
        const hadPrev = lastTrack.has(m.pc);
        const prevKey = lastTrack.get(m.pc);
        lastTrack.set(m.pc, trackKey);
        media.set(m.pc, { ...m, at: performance.now() });
        if (m.pc === current) {
          renderMedia();
          if (hadPrev && trackKey && prevKey !== trackKey && cfg.songAlert !== "off") {
            highlightNewTrack();
            if (cfg.songAlert === "switch") peekView("media");
            else showTrackPopup(np);
          }
        }
        break;
      }
      case "clip":
        if (blocked.has(m.pc)) break;
        clips.set(m.pc, { text: m.text, at: m.at });
        if (m.pc === current) renderClip();
        break;
      case "power":
        power.set(m.pc, m.pending);
        if (m.pc === current) renderPower();
        break;
      case "notif":
        notifs.push(m.n); if (notifs.length > 50) notifs.shift();
        freshNotifId = m.n.id;
        if (!isViewingAlerts()) { unread++; updateBadge(); }
        renderNotifs(); alertUser();
        break;
      case "notifs-cleared": notifs = []; unread = 0; freshNotifId = null; updateBadge(); renderNotifs(); break;
      case "result": if (m.msg) toast(m.msg, m.ok ? "ok" : "err"); break;
    }
  }
  const clamp = (v) => Math.max(0, Math.min(100, Number(v) || 0));
  function histFor(pc) { if (!hist.has(pc)) hist.set(pc, { cpu: [], ram: [], gpu: [], down: [], up: [] }); return hist.get(pc); }
  const cur = () => pcs.get(current);
  const caps = () => { const p = cur(); return (p && p.info && p.info.caps) || {}; };

  // ---------- PCs: top-bar name + the list on the last page ----------
  function renderPcs() {
    const names = [...pcs.keys()].sort();
    if (!names.length) current = "";
    else if (!current || !pcs.has(current)) current = names.find((n) => pcs.get(n).online) || names[0];
    const p = cur();
    $("curPcName").textContent = current || "No PC";
    $("pcDot").classList.toggle("on", !!(p && p.online));
    const box = $("pcList");
    if (!names.length) { box.replaceChildren(el("div", "empty", "No PC connected yet. Run the agent on a PC and enter your email.")); return; }
    box.replaceChildren(...names.map((n) => {
      const q = pcs.get(n), info = q.info || {};
      const r = el("div", "pcrow" + (n === current ? " cur" : ""));
      const tx = el("div", "tx");
      tx.append(el("b", null, n), el("small", null, [q.online ? "online" : "offline", info.ip, info.os].filter(Boolean).join(" · ")));
      const rm = el("button", "btn sm danger", "Remove"); rm.type = "button";
      rm.onclick = (ev) => { ev.stopPropagation(); armTap(rm, () => send({ type: "remove-pc", pc: n })); };
      r.append(el("span", "dot" + (q.online ? " on" : "")), tx);
      if (n === current) r.append(el("span", "pctag", "Showing"));
      r.append(rm);
      r.onclick = () => { if (current === n) return; current = n; cfg.pc = n; save(); clearTrackHighlight(); renderPcs(); renderAll(); toast("Showing " + n); };
      return r;
    }));
  }
  $("curPc").onclick = () => { $("pcPop").hidden ? openPcPop() : closePcPop(); };

  // generic two-tap confirm for text buttons
  function armTap(b, fn) {
    if (b.classList.contains("armed")) { clearTimeout(b._arm); b.classList.remove("armed"); b.textContent = b.dataset.label; fn(); return; }
    if (!b.dataset.label) b.dataset.label = b.textContent;
    b.classList.add("armed"); b.textContent = "Tap again";
    b._arm = setTimeout(() => { b.classList.remove("armed"); b.textContent = b.dataset.label; }, 3000);
  }

  function renderBlocked() {
    const box = $("blockedList");
    if (!blocked.size) { box.replaceChildren(el("div", "empty", "None")); return; }
    box.replaceChildren(...[...blocked].sort().map((n) => {
      const r = el("div", "row");
      const tx = el("div", "tx"); tx.append(el("b", null, n), el("small", null, "Can't connect until allowed"));
      const b = el("button", "btn sm", "Allow"); b.type = "button";
      b.onclick = () => send({ type: "allow-pc", pc: n });
      r.append(tx, b);
      return r;
    }));
  }

  // ---------- home ----------
  function renderAll() { renderStats(); renderMedia(); renderActions(); renderPower(); renderClip(); renderProcs(); }

  function tween(node, to, fmt) {
    cancelAnimationFrame(node._raf);
    if (to == null) { node._v = null; node.textContent = "–"; return; }
    const from = node._v == null ? to : node._v;
    node._v = to;
    if (reduced || from === to) { node.textContent = fmt(to); return; }
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 600), e = 1 - Math.pow(1 - k, 3);
      node.textContent = fmt(from + (to - from) * e);
      if (k < 1) node._raf = requestAnimationFrame(step);
    };
    node._raf = requestAnimationFrame(step);
  }
  function fmtRate(b) { b = Math.max(0, b || 0); return b < 1024 ? Math.round(b) + " B/s" : b < 1048576 ? (b / 1024).toFixed(b < 10240 ? 1 : 0) + " KB/s" : (b / 1048576).toFixed(1) + " MB/s"; }
  function fmtGB(g) { return g >= 1000 ? (g / 1024).toFixed(1) + " TB" : Math.round(g) + " GB"; }
  const timeOpts = () => ({ hour: cfg.h24 ? "2-digit" : "numeric", minute: "2-digit", hour12: !cfg.h24 });

  // the slim stat rows under the clock
  function renderStats() {
    const p = cur(), s = p && p.online && p.stats;
    const off = p && !p.online;
    const h = current ? histFor(current) : null;
    $("strips").classList.toggle("off", !s);
    tween($("cpu"), s ? clamp(s.cpu) : null, (v) => Math.round(v));
    tween($("ram"), s ? clamp(s.ram.percent) : null, (v) => Math.round(v));
    $("srCpu").classList.toggle("hot", !!s && s.cpu >= 85);
    $("srRam").classList.toggle("hot", !!s && s.ram.percent >= 90);
    $("cpuSub").textContent = s && h.cpu.length ? `peak ${Math.round(Math.max(...h.cpu))}%` : off ? "offline" : "";
    $("ramS").textContent = s ? `${s.ram.used.toFixed(1)} / ${Math.round(s.ram.total)} GB` : "";

    const g = s && s.gpu;
    $("srGpu").hidden = !g;
    if (g) {
      tween($("gpu"), clamp(g.load), (v) => Math.round(v));
      $("srGpu").classList.toggle("hot", g.load >= 95);
      $("gpuSub").textContent = `${Math.round(g.temp)}°C · ${(g.memUsed / 1024).toFixed(1)} GB`;
      $("gpuSub").classList.toggle("hotc", g.temp >= 83);
    }
    $("netDown").textContent = s && s.net ? fmtRate(s.net.down) : "–";
    $("netUp").textContent = s && s.net ? fmtRate(s.net.up) : "–";
    const ip = p && p.online && p.info && p.info.ip ? p.info.ip : "";
    $("srIp").hidden = !ip;
    $("ip").textContent = ip;

    const disks = (s && s.disks) || [];
    $("diskList").replaceChildren(...disks.map((d) => {
      const pct = d.total ? d.used / d.total * 100 : 0;
      const r = el("div", "sr" + (pct >= 90 ? " hot" : ""));
      r.title = (d.label ? d.label + " · " : "") + `${fmtGB(d.used)} used of ${fmtGB(d.total)}`;
      const sv = el("span", "sv"); sv.append(el("b", null, String(Math.round(pct))), el("small", null, "%"));
      const bar = el("div", "dbar"), i = el("i"); i.style.width = pct.toFixed(1) + "%"; i.classList.toggle("hot", pct >= 90); bar.append(i);
      r.append(el("span", "sk", d.name), sv, bar, el("span", "sx", fmtGB(d.total - d.used) + " free"));
      return r;
    }));
    drawCharts();
  }
  $("ip").onclick = () => {
    const ip = $("ip").textContent; if (!ip) return;
    (navigator.clipboard ? navigator.clipboard.writeText(ip) : Promise.reject()).then(() => toast("Copied " + ip, "ok"), () => toast(ip));
  };

  // ---------- sparklines: smooth area lines, newest point on the right ----------
  const varOf = (node, name) => getComputedStyle(node).getPropertyValue(name).trim();
  function drawChart(canvas, series, max) {
    const w = canvas.clientWidth, hgt = canvas.clientHeight;
    if (!w || !hgt) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hgt * dpr); }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const top = 3, bot = hgt - 1, Y = (v) => bot - Math.min(1, v / max) * (bot - top);
    const step = (w - 4) / (HIST - 1);
    for (const { data, color } of series) {
      if (data.length < 2) continue;
      const pts = data.map((v, i) => [w - 3 - (data.length - 1 - i) * step, Y(v)]);
      const path = () => {
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) {
          const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], mx = (x0 + x1) / 2;
          ctx.bezierCurveTo(mx, y0, mx, y1, x1, y1);
        }
      };
      const g = ctx.createLinearGradient(0, top, 0, bot);
      g.addColorStop(0, color + "45"); g.addColorStop(1, color + "00");
      ctx.beginPath(); path(); ctx.lineTo(pts[pts.length - 1][0], bot); ctx.lineTo(pts[0][0], bot); ctx.closePath();
      ctx.fillStyle = g; ctx.fill();
      ctx.beginPath(); path(); ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.lineJoin = "round"; ctx.stroke();
      const [ex, ey] = pts[pts.length - 1];
      ctx.fillStyle = color; ctx.beginPath(); ctx.arc(ex, ey, 2, 0, Math.PI * 2); ctx.fill();
    }
  }
  function drawCharts() {
    const p = cur(), live = p && p.online;
    const h = current && live ? histFor(current) : { cpu: [], ram: [], gpu: [], down: [], up: [] };
    const c = (id) => varOf($(id), "--c");
    drawChart($("cpuChart"), [{ data: h.cpu, color: c("srCpu") }], 100);
    drawChart($("ramChart"), [{ data: h.ram, color: c("srRam") }], 100);
    if (!$("srGpu").hidden) drawChart($("gpuChart"), [{ data: h.gpu, color: c("srGpu") }], 100);
    const peak = Math.max(64 * 1024, ...h.down, ...h.up) * 1.15;
    drawChart($("netChart"), [{ data: h.down, color: varOf(document.body, "--down") }, { data: h.up, color: varOf(document.body, "--up") }], peak);
  }
  new ResizeObserver(() => drawCharts()).observe($("cpuChart"));

  // ---------- now playing + volume ----------
  const fmtT = (s) => { s = Math.max(0, Math.floor(s || 0)); const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`; };
  let volDrag = 0, volSendT = 0, volPending = null;
  function renderMedia() {
    const p = cur(), c = caps();
    const show = !!(p && p.online && (c.media || c.audio));
    if ($("mediaWrap").hidden === show) { $("mediaWrap").hidden = !show; $("duo").classList.toggle("solo", !show); restoreHome(); }   // stay on the same screen
    if (!show) return;
    const st = media.get(current) || {};
    const np = st.np;
    $("npTitle").textContent = np ? (np.title || "Unknown title") : (c.media ? "Nothing playing" : "Media controls");
    $("npArtist").textContent = np ? [np.artist, np.album].filter(Boolean).join(" · ") : (c.media ? "Play something on the PC" : "Title and artist need Windows PowerShell 5.1 on the PC");
    $("npApp").textContent = np && np.app ? np.app : "";
    vis($("icPlay"), !(np && np.playing)); vis($("icPause"), !!(np && np.playing));
    $("npProg").hidden = !(np && np.dur > 0);
    tickMedia();
    const hasVol = c.audio && st.vol != null;
    $("volRow").hidden = !hasVol;
    if (hasVol) {
      if (!volDrag) setVolUi(st.vol);
      $("muteBtn").setAttribute("aria-pressed", String(!!st.mute));
      vis($("icWave"), !st.mute); vis($("icX"), !!st.mute);
      $("micBtn").hidden = st.mic == null;
      $("micBtn").setAttribute("aria-pressed", String(!!st.mic));
      vis($("icMicX"), !!st.mic);
    }
  }
  function setVolUi(v) { const r = $("volR"); r.value = v; r.style.setProperty("--p", v + "%"); $("volV").textContent = v; }
  const npPos = (st, np) => Math.min(np.dur, np.pos + (np.playing ? (performance.now() - st.at) / 1000 : 0));
  function tickMedia() {
    const st = media.get(current); const np = st && st.np;
    if (!np || !(np.dur > 0)) return;
    const pos = npPos(st, np);
    if (scrub == null) $("npPos").textContent = fmtT(pos);
    $("npDur").textContent = fmtT(np.dur);
    startWave();
  }

  // ---------- One UI-style filled wave progress bar ----------
  // Flat-bottomed pill bar with a circular thumb and a translucent unplayed track. While playing,
  // smooth organic wave swells rise along the top edge of the played bar and melt flat when paused.
  const WAVE_PAD = 10;
  const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  function pillRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  let waveRaf = 0, waveAmp = 0, wavePhase = 0, waveLast = 0, scrubEase = 0;
  function startWave() { if (!waveRaf) { waveLast = performance.now(); waveRaf = requestAnimationFrame(drawWave); } }
  function drawWave(now) {
    waveRaf = 0;
    const c = $("npWave"), w = c.clientWidth, h = c.clientHeight;
    const st = media.get(current), np = st && st.np;
    if (!w || !h || !np || !(np.dur > 0) || document.hidden) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const dt = Math.min(64, Math.max(0, now - waveLast)) / 1000; waveLast = now;
    const targetAmp = np.playing && scrub == null && !reduced ? 1 : 0;
    const targetScrub = scrub != null ? 1 : 0;
    waveAmp += (targetAmp - waveAmp) * (1 - Math.exp(-dt * 7));
    scrubEase += (targetScrub - scrubEase) * (1 - Math.exp(-dt * 14));
    if (np.playing && scrub == null && !reduced) wavePhase += dt * 2.1;

    const barH = Math.max(5.5, Math.min(7, h * 0.21));
    const barR = barH / 2;
    const thumbR = barH * (1.08 + 0.28 * scrubEase);
    const barY = h - Math.max(thumbR + 2.5, h * 0.34);
    const barTop = barY - barR;
    const maxRise = Math.max(5, Math.min(10, barTop - 2));

    const ratio = Math.min(1, Math.max(0, (scrub != null ? scrub : npPos(st, np)) / np.dur));
    const x = WAVE_PAD + (w - WAVE_PAD * 2) * ratio;

    const acc = varOf(document.body, "--acc-text"), track = varOf(document.body, "--track");
    const border = varOf(document.body, "--border2");

    // unplayed track capsule (from thumb to right edge)
    const trackEnd = w - WAVE_PAD + barR;
    const trackStart = Math.max(WAVE_PAD - barR, x);
    if (trackEnd > trackStart + 1) {
      ctx.fillStyle = track;
      pillRect(ctx, trackStart, barTop, trackEnd - trackStart, barH, barR);
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = 0.75;
      ctx.stroke();
    }

    // played bar (flat-bottomed rounded capsule + organic wave swells along the top)
    const playLeft = WAVE_PAD - barR;
    const playSpan = Math.max(0, x - playLeft);
    if (playSpan > 0.5) {
      const waveLeft = WAVE_PAD + barR * 0.5;
      const waveRight = x - thumbR * 0.75;
      const waveSpan = waveRight - waveLeft;
      const riseAmp = maxRise * waveAmp * Math.min(1, Math.max(0, waveSpan) / 28);
      if (riseAmp > 0.15 && waveSpan > 6) {
        const fadeIn = Math.min(26, waveSpan * 0.35);
        const fadeOut = Math.min(28, waveSpan * 0.4);
        ctx.save();
        ctx.globalAlpha = 0.82;
        ctx.fillStyle = acc;
        ctx.beginPath();
        ctx.moveTo(waveLeft, barTop + 0.5);
        for (let px = waveLeft; px <= waveRight; px += 0.75) {
          const u = px - WAVE_PAD;
          const s1 = 0.5 + 0.5 * Math.sin(u * 0.045 - wavePhase);
          const s2 = 0.5 + 0.5 * Math.sin(u * 0.088 - wavePhase * 1.6 + 1.2);
          const mod = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(u * 0.023 + wavePhase * 0.55 + 2.1));
          const env = smoothstep((px - waveLeft) / fadeIn) * smoothstep((waveRight - px) / fadeOut);
          const rise = Math.pow(0.58 * s1 + 0.42 * s2, 1.35) * mod * riseAmp * env;
          ctx.lineTo(px, barTop - rise);
        }
        ctx.lineTo(waveRight, barTop + 0.5);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      ctx.fillStyle = acc;
      pillRect(ctx, playLeft, barTop, playSpan + barR, barH, barR);
      ctx.fill();
    }

    // soft drag halo + circular thumb
    if (scrubEase > 0.01) {
      ctx.save();
      ctx.globalAlpha = 0.2 * scrubEase;
      ctx.fillStyle = acc;
      ctx.beginPath(); ctx.arc(x, barY, thumbR * 1.75, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    ctx.fillStyle = acc;
    ctx.beginPath(); ctx.arc(x, barY, thumbR, 0, Math.PI * 2); ctx.fill();

    if (np.playing || Math.abs(waveAmp - targetAmp) > 0.005 || Math.abs(scrubEase - targetScrub) > 0.005 || scrub != null) {
      waveRaf = requestAnimationFrame(drawWave);
    }
  }

    // Seeking: drag along the wave (or tap a spot). The pill and the time follow the finger; the jump is
    // sent when you let go. Needs the media session on the PC (Windows PowerShell 5.1).
    let scrub = null;   // seconds being dragged to, or null
    const waveEl = $("npWave");
    function scrubAt(e) {
      const st = media.get(current), np = st && st.np;
      if (!np || !(np.dur > 0)) return null;
      const r = waveEl.getBoundingClientRect();
      return Math.min(1, Math.max(0, (e.clientX - r.left - WAVE_PAD) / (r.width - WAVE_PAD * 2))) * np.dur;
    }
    waveEl.addEventListener("pointerdown", (e) => {
      if (!caps().media) { toast("Seeking needs Windows PowerShell 5.1 on the PC", "err"); return; }
      const t = scrubAt(e); if (t == null) return;
      scrub = t; $("npPos").textContent = fmtT(t);
      waveEl.setPointerCapture(e.pointerId); startWave(); e.preventDefault();
    });
    waveEl.addEventListener("pointermove", (e) => {
      if (scrub == null) return;
      const t = scrubAt(e); if (t == null) return;
      scrub = t; $("npPos").textContent = fmtT(t);
    });
    function endScrub(go) {
      if (scrub == null) return;
      const t = scrub; scrub = null;
      if (go && cmd("media", { action: "seek", value: Math.round(t * 10) / 10 })) {
        const st = media.get(current);
        if (st && st.np) { st.np.pos = t; st.at = performance.now(); }
      }
      tickMedia();
    }
    waveEl.addEventListener("pointerup", () => endScrub(true));
    waveEl.addEventListener("pointercancel", () => endScrub(false));
    new ResizeObserver(() => startWave()).observe(waveEl);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) startWave(); });
    document.querySelectorAll("[data-media]").forEach((b) => b.onclick = () => {
      const a = b.dataset.media;
      if (!cmd("media", { action: a })) return;
      const st = media.get(current);
      if (a === "toggle" && st && st.np) { st.np.playing = !st.np.playing; st.np.pos += (performance.now() - st.at) / 1000 * (st.np.playing ? 0 : 1); st.at = performance.now(); renderMedia(); }
    });
    $("volR").addEventListener("input", (e) => {
      const v = Number(e.target.value);
      volDrag = Date.now(); setVolUi(v); volPending = v;
      if (Date.now() - volSendT > 120) { volSendT = Date.now(); cmd("volume", { value: v }); volPending = null; }
    });
    $("volR").addEventListener("change", (e) => {
      const v = Number(e.target.value);
      cmd("volume", { value: v }); volPending = null;
      const st = media.get(current); if (st) { st.vol = v; if (v > 0) st.mute = false; }
      setTimeout(() => { volDrag = 0; }, 900);
    });
    $("muteBtn").onclick = () => { const st = media.get(current); if (!st) return; st.mute = !st.mute; cmd("mute", { on: st.mute }); renderMedia(); };
    $("micBtn").onclick = () => { const st = media.get(current); if (!st) return; st.mic = !st.mic; cmd("micmute", { on: st.mic }); renderMedia(); };

    // ---------- launch ----------
    function renderActions() {
      const box = $("actions"); box.replaceChildren();
      const p = cur();
      if (!p || !p.online) { box.append(el("div", "empty", p ? "This PC is offline" : "Select an online PC")); return; }
      const acts = (p.info && p.info.actions) || [];
      if (!acts.length) { box.append(el("div", "empty", "No launch buttons in the agent's config")); return; }
      // columns that fill the grid evenly (used on sideways phones): 6 buttons = 3 x 2, 8 = 4 x 2
      box.style.setProperty("--cols", acts.length <= 4 ? acts.length : Math.min(5, Math.ceil(acts.length / 2)));
      for (const a of acts) {
        const b = el("button", "act"); b.type = "button";
        const st = el("span", "st", "Open");
        b.append(el("span", "l", a.label || a.id), st);
        b.addEventListener("pointerdown", (e) => {
          const r = b.getBoundingClientRect();
          b.style.setProperty("--x", (e.clientX - r.left) + "px"); b.style.setProperty("--y", (e.clientY - r.top) + "px");
        });
        b.onclick = () => {
          if (!cmd("launch", { id: a.id })) return;
          b.classList.add("fire", "sent"); st.textContent = "Sent";
          requestAnimationFrame(() => requestAnimationFrame(() => b.classList.remove("fire")));
          clearTimeout(b._t); b._t = setTimeout(() => { b.classList.remove("sent"); st.textContent = "Open"; }, 1600);
        };
        box.append(b);
      }
    }

    // ---------- PC quick-actions popup & power ----------
    function openPcPop() {
      renderPower();
      $("pcPop").hidden = false;
    }
    function closePcPop() {
      $("pcPop").hidden = true;
    }
    $("pcPop").onclick = (e) => { if (e.target === $("pcPop")) closePcPop(); };
    $("popClose").onclick = closePcPop;
    $("popManage").onclick = () => { closePcPop(); goTo("settings"); };
    $("quitAgent").onclick = () => armTap($("quitAgent"), () => { if (cmd("quit")) closePcPop(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("pcPop").hidden) closePcPop(); });

    function renderPower() {
      const p = cur(), info = (p && p.info) || {}, online = !!(p && p.online);
      $("popPcName").textContent = current || "No PC";
      $("popPcDot").classList.toggle("on", online);
      $("popPcSub").textContent = !p ? "No PC connected" : [online ? "online" : "offline", info.ip, info.os].filter(Boolean).join(" · ");
      const allowed = !!(info.power);
      $("pOffline").hidden = online;
      $("pgrid").hidden = !online || !allowed;
      $("poff").hidden = !online || allowed;
      $("quitAgent").disabled = !online;
      tickPower();
    }
    function tickPower() {
      const pend = power.get(current);
      const left = pend ? Math.ceil((pend.at - Date.now()) / 1000) : 0;
      $("pend").hidden = !pend || left < -5;
      if (pend) $("pendTxt").textContent = left > 0 ? `${pend.kind === "restart" ? "Restarting" : "Shutting down"} in ${left} s` : (pend.kind === "restart" ? "Restarting…" : "Shutting down…");
    }
    document.querySelectorAll("[data-power]").forEach((b) => b.onclick = () => {
      const act = b.dataset.power;
      const go = () => {
        if (cmd("power", { action: act }) && (act === "lock" || act === "sleep")) closePcPop();
      };
      if (b.dataset.confirm) armTap(b, go); else go();
    });

    // ---------- clipboard sync ----------
    function relTime(ms) {
      if (!ms) return "";
      const s = (Date.now() - ms) / 1000;
      if (s < 45) return "just now"; if (s < 90) return "a minute ago";
      if (s < 3600) return Math.round(s / 60) + " min ago"; if (s < 86400) return Math.round(s / 3600) + " h ago";
      return new Date(ms).toLocaleDateString();
    }
    function renderClip() {
      const p = cur(), c = caps();
      const show = !!(p && p.online && c.clip);
      $("clipWrap").hidden = !show;
      if (!show) return;
      const cl = clips.get(current);
      const box = $("clipText");
      const txt = cl ? cl.text : "";
      box.textContent = txt || (cl ? "Empty, or not text" : "Waiting for the PC…");
      box.classList.toggle("none", !txt);
      $("clipMeta").textContent = cl && cl.at ? "copied " + relTime(cl.at) : "";
    }
    const markSynced = (text) => { clipSync[current] = text; saveClipSync(); $("clipBoth").hidden = true; };
    async function readPhone() {
      if (!navigator.clipboard || !navigator.clipboard.readText) return null;
      try { return await navigator.clipboard.readText(); } catch { return null; }
    }
    async function toPhone(text) {
      try { await navigator.clipboard.writeText(text); markSynced(text); toast("PC clipboard copied to this phone", "ok"); return true; }
      catch { toast("The browser blocked it. Tap “PC → phone” to finish.", "err"); return false; }
    }
    function toPc(text) { if (cmd("clip-set", { text })) markSynced(text); }
    let choice = null;
    $("clipSync").onclick = async () => {
      const cl = clips.get(current);
      const pcText = cl ? cl.text : null;
      const phone = await readPhone();
      const last = clipSync[current];
      if (phone === null && pcText === null) { toast("Couldn't read either clipboard", "err"); return; }
      if (phone !== null && phone === pcText) { markSynced(phone); toast("Already in sync", "ok"); return; }
      const phoneNew = phone !== null && phone !== "" && phone !== last;
      const pcNew = pcText !== null && pcText !== "" && pcText !== last;
      if (phoneNew && !pcNew) return toPc(phone);
      if (pcNew && !phoneNew) return toPhone(pcText);
      if (phoneNew && pcNew) { choice = { phone, pc: pcText }; $("clipBoth").hidden = false; return; }
      if (phone === null) { toast("Allow clipboard access in the browser so Tether can read the phone's clipboard", "err"); return; }
      toast("Nothing new to sync");
    };
    $("keepPhone").onclick = () => { if (choice) toPc(choice.phone); };
    $("keepPc").onclick = () => { if (choice) toPhone(choice.pc); };
    $("clipToPhone").onclick = () => { const cl = clips.get(current); if (!cl || !cl.text) { toast("The PC clipboard is empty", "err"); return; } toPhone(cl.text); };
    $("clipToPc").onclick = async () => {
      const phone = await readPhone();
      if (phone === null) { toast("Allow clipboard access in the browser to read the phone's clipboard", "err"); return; }
      if (!phone) { toast("The phone clipboard is empty", "err"); return; }
      toPc(phone);
    };

    // ---------- processes ----------
    const armed = new Set();
    function renderProcs() {
      const box = $("procs");
      const p = cur(), s = p && p.online && p.stats;
      if (!s || !s.procs) { box.replaceChildren(el("div", "empty", p && !p.online ? "This PC is offline" : "No data yet")); return; }
      const q = $("q").value.trim().toLowerCase();
      let list = s.procs.filter((x) => !q || x.name.toLowerCase().includes(q) || String(x.pid) === q);
      list.sort(sortBy === "name" ? (a, b) => a.name.localeCompare(b.name) : (a, b) => b[sortBy] - a[sortBy]);
      list = list.slice(0, 150);
      if (!list.length) { box.replaceChildren(el("div", "empty", "No matching process")); return; }
      const frag = document.createDocumentFragment();
      for (const x of list) {
        const r = el("div", "prow");
        const n = el("div", "n", x.name); n.append(el("small", null, x.pid));
        const c = el("div", "c", x.cpu.toFixed(1) + "%"); c.style.setProperty("--w", Math.min(100, x.cpu) + "%");
        const end = el("button", "btn sm danger", "End"); end.type = "button";
        end.onclick = () => {
          if (!end.classList.contains("armed")) {
            end.classList.add("armed"); end.textContent = "Sure?";
            armed.add(x.pid);
            setTimeout(() => { armed.delete(x.pid); end.classList.remove("armed"); end.textContent = "End"; }, 3000);
            return;
          }
          armed.delete(x.pid);
          cmd("kill", { pid: x.pid, name: x.name });
        };
        if (armed.has(x.pid)) { end.classList.add("armed"); end.textContent = "Sure?"; }
        r.append(n, c, el("div", "m", x.mem < 1024 ? Math.round(x.mem) + " MB" : (x.mem / 1024).toFixed(1) + " GB"), end);
        frag.append(r);
      }
      box.replaceChildren(frag);
    }
    $("q").oninput = renderProcs;

    function clearTrackHighlight() {
      clearTimeout(npNewTimer); npNewTimer = 0;
      $("npTitle").classList.remove("np-new");
    }
    function highlightNewTrack() {
      clearTimeout(npNewTimer);
      $("npTitle").classList.add("np-new");
      npNewTimer = setTimeout(() => { $("npTitle").classList.remove("np-new"); npNewTimer = 0; }, 6500);
    }
    function clearPeek() {
      clearTimeout(peekTimer); peekTimer = 0; peekTarget = null; returnTo = null;
    }
    function isViewingAlerts() {
      if (page === "notifs") return true;
      if (page !== "home" || peekTimer || Date.now() < peekUntil) return false;
      return homeSec === $("alertsWrap") || (sideways.matches && homeSec === $("duo"));
    }
    function peekView(kind) {
      if (kind === "notif" && (!cfg.flash || page === "notifs")) return;
      if (kind === "media" && cfg.songAlert !== "switch") return;
      const target = sideways.matches ? $("duo") : (kind === "media" ? $("mediaWrap") : $("alertsWrap"));
      if (!target || target.hidden) return;
      if (!peekTimer) returnTo = { page, sec: page === "home" ? homeSec : null };
      peekTarget = target;
      peekUntil = Date.now() + 1000;
      trackPause = Math.max(trackPause, peekUntil);
      if (page !== "home") goTo("home", true);
      homeSec = target;
      homePage.scrollTo({ top: sideways.matches ? target.offsetTop : Math.max(0, target.offsetTop - 8), behavior: reduced ? "auto" : "smooth" });
      clearTimeout(peekTimer);
      peekTimer = setTimeout(() => {
        const dest = returnTo;
        peekTimer = 0; peekTarget = null; returnTo = null;
        if (!dest) return;
        peekUntil = Date.now() + 1000;
        trackPause = Math.max(trackPause, peekUntil);
        if (dest.page !== "home") {
          homeSec = dest.sec;
          restoreHome();
          goTo(dest.page, true);
          return;
        }
        if (page !== "home") goTo("home", true);
        const s = dest.sec && !dest.sec.hidden ? dest.sec : $("clockSlot");
        homeSec = dest.sec && !dest.sec.hidden ? dest.sec : null;
        const top = s === $("clockSlot") && wide.matches ? 0 : (sideways.matches || s === $("clockSlot") ? s.offsetTop : Math.max(0, s.offsetTop - 8));
        homePage.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
      }, 6000);
    }

    // ---------- notifications ----------
    function notifEl(n) {
      const d = el("div", "notif" + (n.id && n.id === freshNotifId ? " fresh" : ""));
      const app = n.app || "App";
      const body = el("div");
      const meta = el("div", "nm");
      const left = el("span"); left.append(el("span", "app", app), document.createTextNode(pcs.size > 1 && n.pc ? "  · " + n.pc : ""));
      meta.append(left, el("span", null, new Date(n.ts).toLocaleTimeString([], timeOpts())));
      body.append(meta);
      if (n.title) body.append(el("div", "t", n.title));
      if (n.body) body.append(el("div", "b", n.body));
      d.append(el("div", "av", app.trim().charAt(0).toUpperCase() || "•"), body);
      return d;
    }
    function renderNotifs() {
      const rev = [...notifs].reverse();
      $("homeNotifs").replaceChildren(...(rev.length ? rev.slice(0, 4).map(notifEl) : [el("div", "empty", "Nothing yet")]));
      $("allNotifs").replaceChildren(...(rev.length ? rev.map(notifEl) : [el("div", "empty", "No alerts")]));
    }
    function markAlertsRead() {
      if (!unread && !freshNotifId) return;
      unread = 0; freshNotifId = null;
      updateBadge(); renderNotifs();
    }
    function updateBadge() {
      const b = $("badge"); b.textContent = unread > 99 ? "99+" : unread; b.hidden = !unread;
      const pill = $("notifPill");
      if (pill) {
        pill.hidden = !unread;
        $("notifPillTxt").textContent = unread === 1 ? "1 new" : `${unread} new`;
      }
      const cb = document.querySelector(".clockbox");
      if (cb) cb.classList.toggle("has-notif", unread > 0);
    }
    $("notifPill").onclick = () => {
      clearPeek(); markAlertsRead();
      if (sideways.matches) {
        if (page !== "home") goTo("home", true);
        const d = $("duo");
        homeSec = d; peekUntil = Date.now() + 750; trackPause = Math.max(trackPause, peekUntil);
        homePage.scrollTo({ top: d.offsetTop, behavior: reduced ? "auto" : "smooth" });
      } else {
        goTo("notifs");
      }
    };
    $("clearN").onclick = () => send({ type: "clear-notifs" });

    // ---------- once a second ----------
    let secN = 0;
    function everySecond() {
      tickMedia(); tickPower();
      if (++secN % 15 === 0) renderClip();
    }

    // ---------- pages: swipe or tap a tab ----------
    // The pages sit side by side in #pager and snap; the tab bar follows the swipe, and tapping a tab
    // slides to its page. Order: Home, Alerts, Processes, Settings & PCs.
    const PAGES = ["home", "notifs", "procs", "settings"];
    const pager = $("pager");
    let navLock = 0;
    function setPage(p) {
      if (page === p) return;
      if (Date.now() > peekUntil && p !== "home" && peekTimer) clearPeek();
      page = p;
      document.body.dataset.page = p;
      document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("on", x.dataset.p === p));
      if (p === "notifs") markAlertsRead();
      if (p === "procs") renderProcs(); else $("q").blur();
      if (p === "home") requestAnimationFrame(drawCharts);
      requestAnimationFrame(paintAllSegs);
    }
    function goTo(p, smooth = true) {
      const i = PAGES.indexOf(p);
      if (i < 0) return;
      navLock = Date.now() + 700;   // ignore the pages passed on the way
      pager.scrollTo({ left: i * pager.clientWidth, behavior: smooth && !reduced ? "smooth" : "auto" });
      setPage(p);
    }
    document.querySelectorAll("nav button").forEach((b) => b.onclick = () => goTo(b.dataset.p));
    pager.addEventListener("scroll", () => {
      if (Date.now() < navLock) return;
      const p = PAGES[Math.round(pager.scrollLeft / pager.clientWidth)];
      if (p) setPage(p);
    }, { passive: true });

    // the clock + stats sit in the sidebar on tablets (wide and tall) and at the top of Home on phones
    const wide = matchMedia("(orientation: landscape) and (min-width: 600px) and (min-height: 501px)");
    function placeClock() {
      const box = document.querySelector(".clockbox");
      const target = wide.matches ? $("sideClock") : $("clockSlot");
      if (box.parentElement !== target) { target.append(box); requestAnimationFrame(drawCharts); }
    }
    wide.addEventListener ? wide.addEventListener("change", placeClock) : wide.addListener(placeClock);
    placeClock();
    const sideways = matchMedia("(orientation: landscape) and (max-height: 500px)");
    // Home snaps one full-screen section at a time on sideways phones, with Now playing ABOVE the clock:
    // the page opens on the clock, swipe down for the player, swipe up for Launch and the rest.
    // The section showing is remembered as an element (not a position number), so the player
    // appearing or disappearing above the clock, or a rotation, never moves you off it.
    const homePage = $("p-home");
    // in screen order (sideways reorders them with CSS, so sort by position, not by the page source)
    const homeSections = () => [...homePage.querySelectorAll(".clockslot, .sect")]
      .filter((s) => !s.hidden && s.getClientRects().length && !(s.parentElement && s.parentElement.closest(".sect") && s.parentElement.closest(".sect").getClientRects().length))
      .sort((x, y) => x.offsetTop - y.offsetTop);

    // ---------- Now playing | Latest alerts divider (sideways phones) ----------
    // Drag to give the player 30-70 % of the width; saved on this device. Double-tap: back to 50 / 50.
    const duo = $("duo"), splitter = $("splitter");
    const setSplit = (pct, keep) => {
      cfg.split = Math.round(Math.min(70, Math.max(30, pct)));
      duo.style.setProperty("--split", cfg.split + "%");
      if (keep) save();
    };
    setSplit(cfg.split || 50);
    let dragging = false;
    splitter.addEventListener("pointerdown", (e) => { dragging = true; splitter.setPointerCapture(e.pointerId); splitter.classList.add("drag"); e.preventDefault(); });
    splitter.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const r = duo.getBoundingClientRect();
      setSplit((e.clientX - r.left) / r.width * 100);
    });
    const endDrag = () => { if (!dragging) return; dragging = false; splitter.classList.remove("drag"); save(); };
    splitter.addEventListener("pointerup", endDrag);
    splitter.addEventListener("pointercancel", endDrag);
    splitter.addEventListener("dblclick", () => setSplit(50, true));
    let lastTap = 0;
    splitter.addEventListener("touchend", () => { const t = Date.now(); if (t - lastTap < 320) setSplit(50, true); lastTap = t; });
    splitter.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") { setSplit(cfg.split - 5, true); e.preventDefault(); }
      if (e.key === "ArrowRight") { setSplit(cfg.split + 5, true); e.preventDefault(); }
    });
    let homeSec = null, trackPause = 0;   // null = the clock (the default screen)
    homePage.addEventListener("scroll", () => {
      if (Date.now() < trackPause) return;   // the browser re-snapping during a rotation
      const top = homePage.scrollTop + 40;
      let showing = null;
      for (const s of homeSections()) if (s.offsetTop <= top) showing = s;
      homeSec = showing;
      if (Date.now() > peekUntil) {
        if (peekTimer && showing !== peekTarget) clearPeek();
        if (!peekTimer && (showing === $("alertsWrap") || (sideways.matches && showing === $("duo")))) markAlertsRead();
      }
    }, { passive: true });

    // Sideways phones: iOS reports the same safe margin on both sides, but the Dynamic Island / notch
    // is only on the side the top of the phone points to. Keep the full margin there and a small one
    // on the other side. If the browser doesn't say which way the phone is turned, keep both.
    function fitSides() {
      const r = document.documentElement.style;
      r.removeProperty("--padL"); r.removeProperty("--padR");
      const o = typeof window.orientation === "number" ? window.orientation : null;
      if (!sideways.matches || (o !== 90 && o !== -90)) return;
      r.setProperty(o === 90 ? "--padR" : "--padL", "24px");   // 90: top of the phone (island) on the left
    }
    // Runs whenever the page area really changes size (rotation, address bar), after the browser has
    // laid out the new size, so the values are never the old orientation's.
    function restoreHome() {
      const clock = $("clockSlot");
      const s = homeSec && !homeSec.hidden ? homeSec : clock;
      trackPause = Math.max(trackPause, Date.now() + 250);
      homePage.scrollTop = s === clock || sideways.matches ? s.offsetTop : s.offsetTop - 8;
    }
    function relayout() {
      trackPause = Date.now() + 500;
      fitSides();
      pager.scrollLeft = PAGES.indexOf(page) * pager.clientWidth;
      restoreHome();
      setTimeout(restoreHome, 150);   // again after the browser's own re-snap
      paintAllSegs(); drawCharts();
    }
    // Rotation / resize: both the window event and a size observer schedule it (whichever comes first;
    // some browsers postpone one of them mid-rotation). Same size twice = nothing to do.
    let lastSize = "";
    function onResize() {
      const size = pager.clientWidth + "x" + pager.clientHeight;
      if (size === lastSize) return;
      lastSize = size;
      setTimeout(relayout, 60);
    }
    new ResizeObserver(onResize).observe(pager);
    addEventListener("resize", onResize);
    addEventListener("orientationchange", () => setTimeout(relayout, 300));

    // ---------- segmented controls with a sliding pill ----------
    function paintSeg(seg, value) {
      let pill = seg.querySelector(".pill");
      if (!pill) { pill = el("span", "pill"); seg.prepend(pill); }
      let on = null;
      seg.querySelectorAll("button").forEach((b) => { const yes = b.dataset.v === value; b.setAttribute("aria-pressed", String(yes)); if (yes) on = b; });
      if (on && on.offsetWidth) {
        const first = !pill.style.width;
        if (first) pill.style.transition = "none";
        pill.style.width = on.offsetWidth + "px"; pill.style.transform = `translateX(${on.offsetLeft}px)`;
        if (first) { void pill.offsetWidth; pill.style.transition = ""; }
      }
    }
    const segValue = (seg) => {
      if (!seg.dataset.key) return sortBy;
      const v = cfg[seg.dataset.key];
      return typeof v === "boolean" ? (v ? "1" : "0") : String(v);
    };
    function paintAllSegs() { document.querySelectorAll(".seg").forEach((s) => paintSeg(s, segValue(s))); }
    document.querySelectorAll(".seg").forEach((seg) => {
      seg.addEventListener("click", (e) => {
        const b = e.target.closest("button"); if (!b) return;
        const key = seg.dataset.key;
        if (key) {
          cfg[key] = typeof defaults[key] === "boolean" ? b.dataset.v === "1" : b.dataset.v; save();
          if (key === "wake") wake(cfg.wake);
          if (key === "h24") { firstTick = true; tick(); renderNotifs(); renderStats(); }
          if (key === "theme") applyTheme();
        } else { sortBy = b.dataset.v; renderProcs(); }
        paintSeg(seg, segValue(seg));
      });
    });
    addEventListener("resize", paintAllSegs);
    if (document.fonts) document.fonts.ready.then(() => { paintAllSegs(); drawCharts(); });
    $("testA").onclick = () => {
      unlock();
      unread++; updateBadge();
      clearTimeout(alertsFreshTimer);
      $("alertsWrap").classList.add("fresh");
      alertsFreshTimer = setTimeout(() => $("alertsWrap").classList.remove("fresh"), 6000);
      alertUser();
      toast("Test alert");
    };

    // ---------- start ----------
    applyTheme();
    (function loop() { tick(); setTimeout(loop, 1000 - (Date.now() % 1000) + 8); })();
    paintAllSegs();
    renderNotifs(); renderBlocked(); renderPcs(); renderAll();
    if (cfg.wake) wake(true);   // works without a tap on Chrome/Android; otherwise the first tap does it
    connect();
  }) ();
