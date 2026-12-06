// Shared DOM helpers, persisted settings, reactive state, and command sender hook

export const $ = (id) => document.getElementById(id);
export const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
export const vis = (node, on) => node.toggleAttribute("hidden", !on);
export const varOf = (node, name) => getComputedStyle(node).getPropertyValue(name).trim();
const sysReduced = matchMedia("(prefers-reduced-motion: reduce)");
export let reduced = false;
export const clamp = (v) => Math.max(0, Math.min(100, Number(v) || 0));

// ---------- settings: kept in this browser only (localStorage may be unavailable) ----------
export const defaults = { vib: true, snd: true, flash: true, wake: true, pc: "", h24: true, theme: "dark", eco: false, split: 50, songAlert: "popup" };
export let cfg = { ...defaults };
try { cfg = { ...defaults, ...JSON.parse(localStorage.getItem("pcpanel") || "{}") }; } catch {}
export const save = () => { try { localStorage.setItem("pcpanel", JSON.stringify(cfg)); } catch {} };

export function syncMotion() {
  reduced = !!(cfg.eco || sysReduced.matches);
  document.documentElement.dataset.eco = cfg.eco ? "1" : "0";
}
syncMotion();
if (sysReduced.addEventListener) sysReduced.addEventListener("change", syncMotion);

// what was last synced per PC, so Sync knows which side changed since
export let clipSync = {};
try { clipSync = JSON.parse(localStorage.getItem("tether-clip") || "{}"); } catch {}
export const saveClipSync = () => { try { localStorage.setItem("tether-clip", JSON.stringify(clipSync)); } catch {} };

// ---------- shared runtime state ----------
export const HIST = 60; // chart points kept per PC (one every ~3 s while the panel is open)
export const pcs = new Map();       // pc -> { online, info, stats }
export const hist = new Map();      // pc -> { cpu, ram, gpu, down, up }
export const media = new Map();     // pc -> { np, vol, mute, mic, at }
export const clips = new Map();     // pc -> { text, at }
export const power = new Map();     // pc -> pending { kind, at } | null
export const discords = new Map();  // pc -> { connected, authed, status, channel, members, voice }
export const teamsMap = new Map();  // pc -> { running, state, title, caller, muted, cam, hand, sysMute, since }
export const lastTrack = new Map(); // pc -> last seen track key for detecting song changes

export const state = {
  notifs: [],
  unread: 0,
  freshNotifId: null,
  blocked: new Set(), // PC names the owner removed; ignored until allowed again
  current: cfg.pc,
  page: "home",
  sortBy: "cpu",
  peekTimer: 0,
  peekTarget: null,
  peekUntil: 0,
  returnTo: null,
  homeSec: null, // null = the clock (the default screen)
  trackPause: 0,
  firstTick: true,
  approvals: [],
};

export const cur = () => pcs.get(state.current);
export const caps = () => {
  const p = cur();
  return (p && p.info && p.info.caps) || {};
};
export function histFor(pc) {
  if (!hist.has(pc)) hist.set(pc, { cpu: [], ram: [], gpu: [], down: [], up: [] });
  return hist.get(pc);
}
export const timeOpts = () => ({ hour: cfg.h24 ? "2-digit" : "numeric", minute: "2-digit", hour12: !cfg.h24 });

// generic two-tap confirm for text buttons
export function armTap(b, fn) {
  if (b.classList.contains("armed")) {
    clearTimeout(b._arm);
    b.classList.remove("armed");
    b.textContent = b.dataset.label;
    fn();
    return;
  }
  if (!b.dataset.label) b.dataset.label = b.textContent;
  b.classList.add("armed");
  b.textContent = "Tap again";
  b._arm = setTimeout(() => {
    b.classList.remove("armed");
    b.textContent = b.dataset.label;
  }, 3000);
}

// ---------- toasts ----------
export function toast(msg, kind) {
  const t = el("div", "toast" + (kind ? " " + kind : ""), msg);
  const box = $("toasts");
  box.append(t);
  while (box.children.length > 3) box.firstChild.remove();
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add("in")));
  setTimeout(() => { t.classList.remove("in"); setTimeout(() => t.remove(), 350); }, 2800);
}

// ---------- command sender hook (wired by ws.js) ----------
let _send = () => false;
export function setSender(fn) { _send = fn; }
export function send(obj) { return _send(obj); }
export const cmd = (name, extra) => send({ type: "cmd", pc: state.current, cmd: name, ...extra });

