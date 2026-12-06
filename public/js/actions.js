// Launch buttons, PC quick-actions popup (power + terminate app), clipboard sync, and processes list
import { $, el, cfg, clipSync, saveClipSync, clips, power, cur, caps, state, armTap, cmd, toast } from "./state.js";
import { goTo } from "./nav.js";

// ---------- launch ----------
export function renderActions() {
  const box = $("actions");
  box.replaceChildren();
  const p = cur();
  if (!p || !p.online) { box.append(el("div", "empty", p ? "This PC is offline" : "Select an online PC")); return; }
  const acts = (p.info && p.info.actions) || [];
  if (!acts.length) { box.append(el("div", "empty", "No launch buttons in the agent's config")); return; }
  box.style.setProperty("--cols", acts.length <= 4 ? acts.length : Math.min(5, Math.ceil(acts.length / 2)));
  for (const a of acts) {
    const b = el("button", "act"); b.type = "button";
    const st = el("span", "st", "Open");
    const lbl = a.id === "chrome" ? "Browser" : (a.label || a.id);
    b.append(el("span", "l", lbl), st);
    b.addEventListener("pointerdown", (e) => {
      const r = b.getBoundingClientRect();
      b.style.setProperty("--x", (e.clientX - r.left) + "px");
      b.style.setProperty("--y", (e.clientY - r.top) + "px");
    });
    b.onclick = () => {
      if (!cmd("launch", { id: a.id })) return;
      b.classList.add("fire", "sent"); st.textContent = "Sent";
      requestAnimationFrame(() => requestAnimationFrame(() => b.classList.remove("fire")));
      clearTimeout(b._t);
      b._t = setTimeout(() => { b.classList.remove("sent"); st.textContent = "Open"; }, 1600);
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
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("pcPop").hidden) closePcPop(); });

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

