// Launch buttons, PC quick-actions popup (power + terminate app), clipboard sync, and processes list
import { $, el, cfg, clipSync, saveClipSync, clips, power, cur, caps, state, armTap, cmd, toast } from "./state.js";
import { goTo } from "./nav.js";

// ---------- launch (5x2 grid + button customizer) ----------
const MAX_LAUNCH = 10;
const DEFAULT_LAUNCH_IDS = ["explorer", "browser", "calc", "notepad", "downloads", "settings"];
const LAUNCH_PRESETS = [
  { id: "browser",    label: "Browser",     sub: "Default browser" },
  { id: "chrome",     label: "Chrome",      sub: "Google Chrome" },
  { id: "edge",       label: "Edge",        sub: "Microsoft Edge" },
  { id: "discord",    label: "Discord",     sub: "Discord app" },
  { id: "teams",      label: "Teams",       sub: "Microsoft Teams" },
  { id: "outlook",    label: "Outlook",     sub: "Outlook mail" },
  { id: "gmail",      label: "Gmail",       sub: "mail.google.com tab", st: "Web" },
  { id: "screenshot", label: "Screenshot",  sub: "Win + Shift + S",     st: "Snap" },
  { id: "tray",       label: "Hide / Tray", sub: "Hide script to tray", st: "Tray" },
  { id: "explorer",   label: "Explorer",    sub: "File Explorer" },
  { id: "calc",       label: "Calculator",  sub: "Calculator" },
  { id: "notepad",    label: "Notepad",     sub: "Notepad" },
  { id: "downloads",  label: "Downloads",   sub: "Downloads folder" },
  { id: "settings",   label: "Settings",    sub: "Windows Settings" },
];
const PRESET_MAP = new Map(LAUNCH_PRESETS.map((x) => [x.id, x]));

let siteCache = {};
try { siteCache = JSON.parse(localStorage.getItem("tether-launch-sites") || "{}"); } catch {}
const saveSiteCache = () => { try { localStorage.setItem("tether-launch-sites", JSON.stringify(siteCache)); } catch {} };

function normalizeSiteUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) return u.href;
  } catch {}
  return "";
}

function hydrateAction(a) {
  const pcSites = siteCache[state.current] || {};
  const preset = PRESET_MAP.get(a.id);
  const cached = pcSites[a.id];
  const url = a.url || (cached && cached.url) || "";
  const kind = a.kind || (url ? "site" : "");
  return {
    id: a.id,
    label: a.label || (preset && preset.label) || (cached && cached.label) || a.id,
    kind,
    url,
    sub: kind === "site" ? url : (preset ? preset.sub : a.id),
    st: kind === "site" ? "Web" : (preset && preset.st ? preset.st : "Open"),
  };
}

let lpDraft = [];

function renderLaunchEditor() {
  const activeBox = $("lpActive");
  const presetBox = $("lpPresets");
  $("lpCount").textContent = `${lpDraft.length} / ${MAX_LAUNCH}`;

  activeBox.replaceChildren();
  if (!lpDraft.length) {
    activeBox.append(el("div", "empty", "No buttons selected — pick presets or add a website below"));
  } else {
    lpDraft.forEach((item, idx) => {
      const row = el("div", "lprow");
      const meta = el("div", "lpmeta");
      meta.append(el("b", null, item.label), el("small", null, item.sub || item.id));

      const acts = el("div", "lpacts");
      const up = el("button", "lpibtn", "▲");
      up.type = "button"; up.title = "Move up"; up.disabled = idx === 0;
      up.onclick = () => {
        [lpDraft[idx - 1], lpDraft[idx]] = [lpDraft[idx], lpDraft[idx - 1]];
        renderLaunchEditor();
      };
      const dn = el("button", "lpibtn", "▼");
      dn.type = "button"; dn.title = "Move down"; dn.disabled = idx === lpDraft.length - 1;
      dn.onclick = () => {
        [lpDraft[idx], lpDraft[idx + 1]] = [lpDraft[idx + 1], lpDraft[idx]];
        renderLaunchEditor();
      };
      const del = el("button", "lpibtn del", "✕");
      del.type = "button"; del.title = "Remove button";
      del.onclick = () => {
        lpDraft.splice(idx, 1);
        renderLaunchEditor();
      };
      acts.append(up, dn, del);
      row.append(meta, acts);
      activeBox.append(row);
    });
  }

  const chosen = new Set(lpDraft.map((x) => x.id));
  presetBox.replaceChildren();
  for (const pre of LAUNCH_PRESETS) {
    const on = chosen.has(pre.id);
    const chip = el("button", "lppreset" + (on ? " on" : ""), (on ? "✓ " : "+ ") + pre.label);
    chip.type = "button";
    chip.title = pre.sub;
    chip.disabled = on;
    chip.onclick = () => {
      if (lpDraft.length >= MAX_LAUNCH) { toast(`Max ${MAX_LAUNCH} buttons (5 × 2 grid)`, "err"); return; }
      lpDraft.push(hydrateAction({ id: pre.id, label: pre.label }));
      renderLaunchEditor();
    };
    presetBox.append(chip);
  }
}

export function openLaunchPop() {
  const p = cur();
  if (!p || !p.online) { toast("Select an online PC first", "err"); return; }
  const acts = (p.info && p.info.actions) || [];
  lpDraft = acts.slice(0, MAX_LAUNCH).map(hydrateAction);
  $("lpSiteForm").hidden = true;
  $("lpSiteName").value = "";
  $("lpSiteUrl").value = "";
  renderLaunchEditor();
  $("launchPop").hidden = false;
}

export function closeLaunchPop() {
  $("launchPop").hidden = true;
}

export function renderActions() {
  const box = $("actions");
  const editBtn = $("editLaunch");
  box.replaceChildren();
  const p = cur();
  const online = !!(p && p.online);
  if (editBtn) editBtn.hidden = !online;
  if (!online) { box.append(el("div", "empty", p ? "This PC is offline" : "Select an online PC")); return; }
  const rawActs = (p.info && p.info.actions) || [];
  if (!rawActs.length) { box.append(el("div", "empty", "No launch buttons — tap Edit to add buttons")); return; }
  const acts = rawActs.slice(0, MAX_LAUNCH).map(hydrateAction);
  for (const a of acts) {
    const b = el("button", "act"); b.type = "button";
    const idleSt = a.st || "Open";
    const st = el("span", "st", idleSt);
    b.append(el("span", "l", a.label), st);
    b.addEventListener("pointerdown", (e) => {
      const r = b.getBoundingClientRect();
      b.style.setProperty("--x", (e.clientX - r.left) + "px");
      b.style.setProperty("--y", (e.clientY - r.top) + "px");
    });
    b.onclick = () => {
      const extra = { id: a.id };
      if (a.url) { extra.text = a.url; extra.name = a.label; }
      if (!cmd("launch", extra)) return;
      b.classList.add("fire", "sent"); st.textContent = "Sent";
      requestAnimationFrame(() => requestAnimationFrame(() => b.classList.remove("fire")));
      clearTimeout(b._t);
      b._t = setTimeout(() => { b.classList.remove("sent"); st.textContent = idleSt; }, 1600);
    };
    box.append(b);
  }
}

// ---------- PC quick-actions popup & power ----------
export function openPcPop() {
  renderPower();
  $("pcPop").hidden = false;
}

export function closePcPop() {
  $("pcPop").hidden = true;
}

export function renderPower() {
  const p = cur(), info = (p && p.info) || {}, online = !!(p && p.online);
  $("popPcName").textContent = state.current || "No PC";
  $("popPcDot").classList.toggle("on", online);
  $("popPcSub").textContent = !p ? "No PC connected" : [online ? "online" : "offline", info.ip, info.os].filter(Boolean).join(" · ");
  const allowed = !!(info.power);
  $("pOffline").hidden = online;
  $("pgrid").hidden = !online || !allowed;
  $("poff").hidden = !online || allowed;
  $("quitAgent").disabled = !online;
  tickPower();
}

export function tickPower() {
  const pend = power.get(state.current);
  const left = pend ? Math.ceil((pend.at - Date.now()) / 1000) : 0;
  $("pend").hidden = !pend || left < -5;
  if (pend) {
    $("pendTxt").textContent = left > 0
      ? `${pend.kind === "restart" ? "Restarting" : "Shutting down"} in ${left} s`
      : (pend.kind === "restart" ? "Restarting…" : "Shutting down…");
  }
}

// ---------- clipboard sync ----------
function relTime(ms) {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 45) return "just now"; if (s < 90) return "a minute ago";
  if (s < 3600) return Math.round(s / 60) + " min ago"; if (s < 86400) return Math.round(s / 3600) + " h ago";
  return new Date(ms).toLocaleDateString();
}

export function renderClip() {
  const p = cur(), c = caps();
  const show = !!(p && p.online && c.clip);
  $("clipWrap").hidden = !show;
  if (!show) return;
  const cl = clips.get(state.current);
  const box = $("clipText");
  const txt = cl ? cl.text : "";
  box.textContent = txt || (cl ? "Empty, or not text" : "Waiting for the PC…");
  box.classList.toggle("none", !txt);
  $("clipMeta").textContent = cl && cl.at ? "copied " + relTime(cl.at) : "";
}

// ---------- processes (Task Manager-style grouped parent + child tree) ----------
const armed = new Set();
const expanded = new Set();
const SHELL_ROOTS = new Set([
  "explorer", "services", "svchost", "sihost", "wininit", "smss", "csrss", "lsass",
  "runtimebroker", "taskhostw", "cmd", "powershell", "pwsh", "windowsterminal", "conhost",
]);
const NO_MERGE_NAMES = new Set(["svchost", "conhost", "runtimebroker", "dllhost", "taskhostw"]);

function buildGroups(procs) {
  const byPid = new Map();
  for (const x of procs) byPid.set(x.pid, x);

  const rootOf = (x) => {
    let curP = x;
    const seen = new Set([curP.pid]);
    while (curP.ppid && byPid.has(curP.ppid) && !seen.has(curP.ppid)) {
      const par = byPid.get(curP.ppid);
      if (SHELL_ROOTS.has((par.name || "").toLowerCase())) break;
      seen.add(par.pid);
      curP = par;
    }
    return curP;
  };

  // Merge by process tree root, and also combine detached same-name multi-process apps (e.g. Discord, Chrome, Edge)
  const rawBuckets = new Map();
  for (const x of procs) {
    const r = rootOf(x);
    const low = (r.name || "").toLowerCase();
    const key = !NO_MERGE_NAMES.has(low) ? ("n:" + low) : ("p:" + r.pid);
    if (!rawBuckets.has(key)) rawBuckets.set(key, []);
    rawBuckets.get(key).push(x);
  }

  const groups = [];
  for (const [key, items] of rawBuckets) {
    // Pick best representative parent: prefer one with window title & root (no in-group parent), else highest memory
    const pids = new Set(items.map((i) => i.pid));
    const sorted = [...items].sort((a, b) => {
      const aRoot = !pids.has(a.ppid) ? 1 : 0, bRoot = !pids.has(b.ppid) ? 1 : 0;
      const aTit = a.title ? 1 : 0, bTit = b.title ? 1 : 0;
      if (aTit !== bTit) return bTit - aTit;
      if (aRoot !== bRoot) return bRoot - aRoot;
      return b.mem - a.mem;
    });
    const parent = sorted[0];
    const children = sorted.slice(1).sort((a, b) =>
      state.sortBy === "name" ? (a.title || a.name).localeCompare(b.title || b.name) : b[state.sortBy] - a[state.sortBy]
    );
    let cpu = 0, mem = 0;
    for (const i of items) { cpu += i.cpu || 0; mem += i.mem || 0; }
    groups.push({
      key,
      name: parent.name,
      title: parent.title || "",
      parent,
      children,
      all: items,
      cpu,
      mem,
    });
  }
  return groups;
}

function fmtMem(mb) {
  return mb < 1024 ? Math.round(mb) + " MB" : (mb / 1024).toFixed(1) + " GB";
}

function makeEndBtn(armKey, label, onKill) {
  const end = el("button", "btn sm danger", "End");
  end.type = "button";
  if (armed.has(armKey)) { end.classList.add("armed"); end.textContent = "Sure?"; }
  end.onclick = (e) => {
    e.stopPropagation();
    if (!end.classList.contains("armed")) {
      end.classList.add("armed"); end.textContent = "Sure?";
      armed.add(armKey);
      setTimeout(() => { armed.delete(armKey); end.classList.remove("armed"); end.textContent = "End"; }, 3000);
      return;
    }
    armed.delete(armKey);
    onKill();
  };
  return end;
}

export function renderProcs() {
  const box = $("procs");
  const p = cur(), s = p && p.online && p.stats;
  if (!s || !s.procs) { box.replaceChildren(el("div", "empty", p && !p.online ? "This PC is offline" : "No data yet")); return; }
  const q = $("q").value.trim().toLowerCase();

  let groups = buildGroups(s.procs);
  if (q) {
    groups = groups.filter((g) =>
      g.name.toLowerCase().includes(q) ||
      g.title.toLowerCase().includes(q) ||
      g.all.some((x) => x.name.toLowerCase().includes(q) || (x.title && x.title.toLowerCase().includes(q)) || String(x.pid) === q)
    );
  }
  groups.sort(state.sortBy === "name" ? (a, b) => a.name.localeCompare(b.name) : (a, b) => b[state.sortBy] - a[state.sortBy]);
  groups = groups.slice(0, 120);
  if (!groups.length) { box.replaceChildren(el("div", "empty", "No matching process")); return; }

  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const hasKids = g.children.length > 0;
    const isOpen = hasKids && (q ? true : expanded.has(g.key));
    const r = el("div", "prow" + (hasKids ? " group" : "") + (isOpen ? " open" : ""));

    const n = el("div", "n");
    if (hasKids) {
      const tog = el("span", "ptog", "▸");
      n.append(tog);
    }
    n.append(document.createTextNode(g.name));
    if (hasKids) n.append(el("span", "pcnt", `(${g.all.length})`));
    n.append(el("small", null, hasKids ? (g.title || String(g.parent.pid)) : String(g.parent.pid)));

    const c = el("div", "c", g.cpu.toFixed(1) + "%");
    c.style.setProperty("--w", Math.min(100, g.cpu) + "%");
    const m = el("div", "m", fmtMem(g.mem));
    const allPids = g.all.map((i) => i.pid).slice(0, 80).join(",");
    const end = makeEndBtn("g:" + g.key, g.name, () => {
      cmd("kill", { pid: g.parent.pid, name: g.parent.name, on: true, text: allPids });
    });

    r.append(n, c, m, end);
    if (hasKids) {
      r.onclick = () => {
        if (expanded.has(g.key)) expanded.delete(g.key);
        else expanded.add(g.key);
        renderProcs();
      };
    }
    frag.append(r);

    if (isOpen) {
      for (const ch of g.all) {
        const cr = el("div", "prow child");
        const cn = el("div", "n", ch.title || ch.name);
        cn.append(el("small", null, String(ch.pid)));
        const cc = el("div", "c", ch.cpu.toFixed(1) + "%");
        cc.style.setProperty("--w", Math.min(100, ch.cpu) + "%");
        const cm = el("div", "m", fmtMem(ch.mem));
        const cend = makeEndBtn("p:" + ch.pid, ch.name, () => {
          cmd("kill", { pid: ch.pid, name: ch.name, on: false });
        });
        cr.append(cn, cc, cm, cend);
        frag.append(cr);
      }
    }
  }
  box.replaceChildren(frag);
}

export function initActions() {
  $("curPc").onclick = () => { $("pcPop").hidden ? openPcPop() : closePcPop(); };
  $("pcPop").onclick = (e) => { if (e.target === $("pcPop")) closePcPop(); };
  $("popClose").onclick = closePcPop;
  $("popManage").onclick = () => { closePcPop(); goTo("settings"); };
  $("quitAgent").onclick = () => armTap($("quitAgent"), () => { if (cmd("quit")) closePcPop(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("pcPop").hidden) closePcPop();
      if (!$("launchPop").hidden) closeLaunchPop();
    }
  });

  $("editLaunch").onclick = openLaunchPop;
  $("launchPop").onclick = (e) => { if (e.target === $("launchPop")) closeLaunchPop(); };
  $("lpClose").onclick = closeLaunchPop;
  $("lpCancel").onclick = closeLaunchPop;
  $("lpReset").onclick = () => {
    lpDraft = DEFAULT_LAUNCH_IDS.map((id) => hydrateAction({ id }));
    renderLaunchEditor();
  };
  $("lpSiteTog").onclick = () => {
    const f = $("lpSiteForm");
    f.hidden = !f.hidden;
    if (!f.hidden) $("lpSiteName").focus();
  };
  const addDraftSite = () => {
    if (lpDraft.length >= MAX_LAUNCH) { toast(`Max ${MAX_LAUNCH} buttons (5 × 2 grid)`, "err"); return false; }
    const url = normalizeSiteUrl($("lpSiteUrl").value);
    if (!url) { toast("Enter a valid website URL (e.g. youtube.com)", "err"); return false; }
    let name = $("lpSiteName").value.trim();
    if (!name) { try { name = new URL(url).hostname.replace(/^www\./, ""); } catch { name = "Website"; } }
    if (name.length > 30) name = name.slice(0, 30);
    const id = "site_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    lpDraft.push(hydrateAction({ id, label: name, kind: "site", url }));
    $("lpSiteName").value = "";
    $("lpSiteUrl").value = "";
    $("lpSiteForm").hidden = true;
    return true;
  };
  $("lpSiteForm").onsubmit = (e) => {
    e.preventDefault();
    if (addDraftSite()) renderLaunchEditor();
  };
  $("lpSave").onclick = () => {
    if (!$("lpSiteForm").hidden && ($("lpSiteName").value.trim() || $("lpSiteUrl").value.trim())) {
      if (!addDraftSite()) return;
    }
    const p = cur();
    if (!p || !p.online) { closeLaunchPop(); return; }
    const payload = lpDraft.slice(0, MAX_LAUNCH).map((x) => {
      const out = { id: x.id, label: x.label };
      if (x.kind === "site" && x.url) { out.kind = "site"; out.url = x.url; }
      return out;
    });
    const pcSites = {};
    for (const x of payload) { if (x.kind === "site") pcSites[x.id] = { label: x.label, url: x.url }; }
    siteCache[state.current] = pcSites;
    saveSiteCache();
    if (!cmd("actions-set", { text: JSON.stringify(payload) })) return;
    p.info = { ...(p.info || {}), actions: payload };
    renderActions();
    closeLaunchPop();
  };

  document.querySelectorAll("[data-power]").forEach((b) => {
    b.onclick = () => {
      const act = b.dataset.power;
      const go = () => {
        if (cmd("power", { action: act }) && (act === "lock" || act === "sleep")) closePcPop();
      };
      if (b.dataset.confirm) armTap(b, go); else go();
    };
  });

  const markSynced = (text) => { clipSync[state.current] = text; saveClipSync(); $("clipBoth").hidden = true; };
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
    const cl = clips.get(state.current);
    const pcText = cl ? cl.text : null;
    const phone = await readPhone();
    const last = clipSync[state.current];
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
  $("clipToPhone").onclick = () => { const cl = clips.get(state.current); if (!cl || !cl.text) { toast("The PC clipboard is empty", "err"); return; } toPhone(cl.text); };
  $("clipToPc").onclick = async () => {
    const phone = await readPhone();
    if (phone === null) { toast("Allow clipboard access in the browser to read the phone's clipboard", "err"); return; }
    if (!phone) { toast("The phone clipboard is empty", "err"); return; }
    toPc(phone);
  };

  $("q").oninput = renderProcs;
}

