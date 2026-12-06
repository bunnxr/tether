// Windows toast alerts, unread badge/clock highlight, and 6-second auto-peek + return
import { $, el, cfg, reduced, pcs, state, timeOpts, send, toast } from "./state.js";
import { beep, unlock } from "./wake.js";
import { goTo, restoreHome, sideways, wide } from "./nav.js";

let alertsFreshTimer = 0, notifFreshTimer = 0;

export function highlightNotif(id) {
  clearTimeout(notifFreshTimer);
  state.freshNotifId = id;
  notifFreshTimer = setTimeout(() => {
    state.freshNotifId = null;
    notifFreshTimer = 0;
    renderNotifs();
  }, 4000);
}

export function clearPeek() {
  clearTimeout(state.peekTimer);
  state.peekTimer = 0;
  state.peekTarget = null;
  state.returnTo = null;
}

export function isViewingAlerts() {
  if (state.page === "notifs") return true;
  if (state.page !== "home" || state.peekTimer || Date.now() < state.peekUntil) return false;
  return state.homeSec === $("alertsWrap") || (sideways.matches && state.homeSec === $("duo"));
}

export function peekView(kind) {
  if (kind === "notif" && (!cfg.flash || state.page === "notifs")) return;
  if (kind === "media" && cfg.songAlert !== "switch") return;
  const target = sideways.matches ? $("duo") : (kind === "media" ? $("mediaWrap") : $("alertsWrap"));
  if (!target || target.hidden) return;
  if (!state.peekTimer) state.returnTo = { page: state.page, sec: state.page === "home" ? state.homeSec : null };
  state.peekTarget = target;
  state.peekUntil = Date.now() + 1000;
  state.trackPause = Math.max(state.trackPause, state.peekUntil);
  if (state.page !== "home") goTo("home", true);
  state.homeSec = target;
  $("p-home").scrollTo({ top: sideways.matches ? target.offsetTop : Math.max(0, target.offsetTop - 8), behavior: reduced ? "auto" : "smooth" });
  clearTimeout(state.peekTimer);
  state.peekTimer = setTimeout(() => {
    const dest = state.returnTo;
    state.peekTimer = 0;
    state.peekTarget = null;
    state.returnTo = null;
    if (!dest) return;
    state.peekUntil = Date.now() + 1000;
    state.trackPause = Math.max(state.trackPause, state.peekUntil);
    if (dest.page !== "home") {
      state.homeSec = dest.sec;
      restoreHome();
      goTo(dest.page, true);
      return;
    }
    if (state.page !== "home") goTo("home", true);
    const s = dest.sec && !dest.sec.hidden ? dest.sec : $("clockSlot");
    state.homeSec = dest.sec && !dest.sec.hidden ? dest.sec : null;
    const top = s === $("clockSlot") && wide.matches ? 0 : (sideways.matches || s === $("clockSlot") ? s.offsetTop : Math.max(0, s.offsetTop - 8));
    $("p-home").scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
  }, 4000);
}

export function alertUser() {
  if (cfg.vib && navigator.vibrate) navigator.vibrate([220, 120, 220]);
  if (cfg.snd) beep();
  peekView("notif");
}

function notifEl(n) {
  const d = el("div", "notif" + (n.id && n.id === state.freshNotifId ? " fresh" : ""));
  const app = n.app || "App";
  const body = el("div");
  const meta = el("div", "nm");
  const left = el("span");
  left.append(el("span", "app", app), document.createTextNode(pcs.size > 1 && n.pc ? "  · " + n.pc : ""));
  meta.append(left, el("span", null, new Date(n.ts).toLocaleTimeString([], timeOpts())));
  body.append(meta);
  if (n.title) body.append(el("div", "t", n.title));
  if (n.body) body.append(el("div", "b", n.body));
  d.append(el("div", "av", app.trim().charAt(0).toUpperCase() || "•"), body);
  return d;
}

export function renderNotifs() {
  const rev = [...state.notifs].reverse();
  $("homeNotifs").replaceChildren(...(rev.length ? rev.slice(0, 4).map(notifEl) : [el("div", "empty", "Nothing yet")]));
  $("allNotifs").replaceChildren(...(rev.length ? rev.map(notifEl) : [el("div", "empty", "No alerts")]));
}

export function markAlertsRead() {
  clearTimeout(notifFreshTimer); notifFreshTimer = 0;
  if (!state.unread && !state.freshNotifId) return;
  state.unread = 0;
  state.freshNotifId = null;
  updateBadge();
  renderNotifs();
}

export function updateBadge() {
  const b = $("badge");
  b.textContent = state.unread > 99 ? "99+" : state.unread;
  b.hidden = !state.unread;
  const pill = $("notifPill");
  if (pill) {
    pill.hidden = !state.unread;
    $("notifPillTxt").textContent = state.unread === 1 ? "1 new" : `${state.unread} new`;
  }
  const cb = document.querySelector(".clockbox");
  if (cb) cb.classList.toggle("has-notif", state.unread > 0);
}

export function initAlerts() {
  $("notifPill").onclick = () => {
    clearPeek();
    markAlertsRead();
    if (sideways.matches) {
      if (state.page !== "home") goTo("home", true);
      const d = $("duo");
      state.homeSec = d;
      state.peekUntil = Date.now() + 750;
      state.trackPause = Math.max(state.trackPause, state.peekUntil);
      $("p-home").scrollTo({ top: d.offsetTop, behavior: reduced ? "auto" : "smooth" });
    } else {
      goTo("notifs");
    }
  };
  $("clearN").onclick = () => send({ type: "clear-notifs" });
  $("testA").onclick = () => {
    unlock();
    state.unread++;
    updateBadge();
    clearTimeout(alertsFreshTimer);
    $("alertsWrap").classList.add("fresh");
    alertsFreshTimer = setTimeout(() => $("alertsWrap").classList.remove("fresh"), 4000);
    alertUser();
    toast("Test alert");
  };
}

