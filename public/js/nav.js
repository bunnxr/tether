// Page navigation, responsive clock placement, sideways section snap, splitter, and segmented controls
import { $, el, cfg, defaults, save, reduced, state } from "./state.js";

export const PAGES = ["home", "notifs", "procs", "settings"];
export const wide = matchMedia("(orientation: landscape) and (min-width: 600px) and (min-height: 501px)");
export const sideways = matchMedia("(orientation: landscape) and (max-height: 500px)");

let hooks = {
  drawCharts: () => {},
  renderProcs: () => {},
  markAlertsRead: () => {},
  clearPeek: () => {},
  isPeeking: () => false,
  applyTheme: () => {},
  onWakeToggle: () => {},
  onTimeFormatChange: () => {},
  onEcoToggle: () => {},
  onHome: () => {},
};

export function setNavHooks(h) { hooks = { ...hooks, ...h }; }

export function setPage(p) {
  if (state.page === p) return;
  if (Date.now() > state.peekUntil && p !== "home" && hooks.isPeeking()) hooks.clearPeek();
  state.page = p;
  document.body.dataset.page = p;
  document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("on", x.dataset.p === p));
  if (p === "notifs") hooks.markAlertsRead();
  if (p === "procs") hooks.renderProcs(); else $("q").blur();
  if (p === "home") requestAnimationFrame(() => { hooks.drawCharts(); hooks.onHome(); });
  requestAnimationFrame(paintAllSegs);
}

export function goTo(p, smooth = true) {
  const pager = $("pager");
  const i = PAGES.indexOf(p);
  if (i < 0) return;
  navLock = Date.now() + 700; // ignore the pages passed on the way
  pager.scrollTo({ left: i * pager.clientWidth, behavior: smooth && !reduced ? "smooth" : "auto" });
  setPage(p);
}

export function focusClockPage() {
  hooks.clearPeek();
  const clock = $("clockSlot");
  state.homeSec = wide.matches ? null : clock;
  state.trackPause = Math.max(state.trackPause, Date.now() + 500);
  goTo("home", !reduced);
  $("p-home").scrollTo({ top: wide.matches ? 0 : clock.offsetTop, behavior: reduced ? "auto" : "smooth" });
}

let navLock = 0;

export function placeClock() {
  const box = document.querySelector(".clockbox");
  const target = wide.matches ? $("sideClock") : $("clockSlot");
  if (box.parentElement !== target) {
    target.append(box);
    requestAnimationFrame(() => hooks.drawCharts());
  }
}

export const homeSections = () => [...$("p-home").querySelectorAll(".clockslot, .sect")]
  .filter((s) => !s.hidden && s.getClientRects().length && !(s.parentElement && s.parentElement.closest(".sect") && s.parentElement.closest(".sect").getClientRects().length))
  .sort((x, y) => x.offsetTop - y.offsetTop);

function fitSides() {
  const r = document.documentElement.style;
  r.removeProperty("--padL"); r.removeProperty("--padR");
  const o = typeof window.orientation === "number" ? window.orientation : null;
  if (!sideways.matches || (o !== 90 && o !== -90)) return;
  r.setProperty(o === 90 ? "--padR" : "--padL", "24px"); // 90: top of the phone (island) on the left
}

export function restoreHome() {
  const clock = $("clockSlot"), homePage = $("p-home");
  const s = state.homeSec && !state.homeSec.hidden ? state.homeSec : clock;
  state.trackPause = Math.max(state.trackPause, Date.now() + 250);
  homePage.scrollTop = s === clock || sideways.matches ? s.offsetTop : s.offsetTop - 8;
}

function relayout() {
  const pager = $("pager");
  state.trackPause = Date.now() + 500;
  fitSides();
  pager.scrollLeft = PAGES.indexOf(state.page) * pager.clientWidth;
  restoreHome();
  setTimeout(restoreHome, 150); // again after the browser's own re-snap
  paintAllSegs();
  hooks.drawCharts();
}

export function paintSeg(seg, value) {
  let pill = seg.querySelector(".pill");
  if (!pill) { pill = el("span", "pill"); seg.prepend(pill); }
  let on = null;
  seg.querySelectorAll("button").forEach((b) => {
    const yes = b.dataset.v === value;
    b.setAttribute("aria-pressed", String(yes));
    if (yes) on = b;
  });
  if (on && on.offsetWidth) {
    const first = !pill.style.width;
    if (first) pill.style.transition = "none";
    pill.style.width = on.offsetWidth + "px";
    pill.style.transform = `translateX(${on.offsetLeft}px)`;
    if (first) { void pill.offsetWidth; pill.style.transition = ""; }
  }
}

const segValue = (seg) => {
  if (seg.id === "sortSeg") return state.sortBy;
  const v = cfg[seg.dataset.key];
  return typeof v === "boolean" ? (v ? "1" : "0") : String(v);
};

export function paintAllSegs() {
  document.querySelectorAll(".seg[data-key], #sortSeg").forEach((s) => paintSeg(s, segValue(s)));
}

export function initNav() {
  const pager = $("pager"), homePage = $("p-home");
  document.querySelectorAll("nav button").forEach((b) => b.onclick = () => goTo(b.dataset.p));
  pager.addEventListener("scroll", () => {
    if (Date.now() < navLock) return;
    const p = PAGES[Math.round(pager.scrollLeft / pager.clientWidth)];
    if (p) setPage(p);
  }, { passive: true });

  wide.addEventListener ? wide.addEventListener("change", placeClock) : wide.addListener(placeClock);
  placeClock();

  // Now playing | Latest alerts divider (sideways phones)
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

  homePage.addEventListener("scroll", () => {
    if (Date.now() < state.trackPause) return;
    const top = homePage.scrollTop + 40;
    let showing = null;
    for (const s of homeSections()) if (s.offsetTop <= top) showing = s;
    state.homeSec = showing;
    if (Date.now() > state.peekUntil) {
      if (hooks.isPeeking() && showing !== state.peekTarget) hooks.clearPeek();
      if (!hooks.isPeeking() && (showing === $("alertsWrap") || (sideways.matches && showing === $("duo")))) hooks.markAlertsRead();
    }
  }, { passive: true });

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

  document.querySelectorAll(".seg[data-key], #sortSeg").forEach((seg) => {
    seg.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      const key = seg.dataset.key;
      if (key) {
        cfg[key] = typeof defaults[key] === "boolean" ? b.dataset.v === "1" : b.dataset.v;
        save();
        if (key === "wake") hooks.onWakeToggle(cfg.wake);
        if (key === "h24") hooks.onTimeFormatChange();
        if (key === "theme") hooks.applyTheme();
        if (key === "eco") hooks.onEcoToggle();
      } else {
        state.sortBy = b.dataset.v;
        hooks.renderProcs();
      }
      paintSeg(seg, segValue(seg));
    });
  });
  addEventListener("resize", paintAllSegs);
  if (document.fonts) document.fonts.ready.then(() => { paintAllSegs(); hooks.drawCharts(); });
}

