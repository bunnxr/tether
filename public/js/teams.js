// Microsoft Teams call & incoming ring overlay inside the clock right-hand section
import { $, el, vis, cfg, pcs, teamsMap, state, armTap, cmd } from "./state.js";
import { focusClockPage } from "./nav.js";
import { beep } from "./wake.js";

const lastState = new Map();
let ringTimer = 0;

function fmtElapsed(sinceMs) {
  if (!sinceMs || sinceMs <= 0) return "00:00";
  const sec = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function stopRingAlarm() {
  clearInterval(ringTimer);
  ringTimer = 0;
}

function startRingAlarm() {
  if (ringTimer) return;
  const pulse = () => {
    if (cfg.vib && navigator.vibrate) navigator.vibrate([260, 120, 260]);
    if (cfg.snd) beep();
  };
  pulse();
  ringTimer = setInterval(pulse, 3400);
}

export function onTeamsMessage(m) {
  const pc = m.pc;
  const prev = lastState.get(pc) || "idle";
  const next = m.state || "idle";
  teamsMap.set(pc, m);
  lastState.set(pc, next);

  const entering = (prev === "idle" && (next === "ringing" || next === "inCall")) ||
                   (prev === "ringing" && next === "inCall");
  if (entering && pc === state.current) {
    focusClockPage();
  } else if (next === "ringing" && state.current !== pc && !state.blocked.has(pc)) {
    // Switch to the ringing PC and bring the user straight to the clock page alarm
    state.current = pc;
    focusClockPage();
  }
  renderTeams();
}

export function tickTeams() {
  const t = teamsMap.get(state.current);
  if (t && t.state === "inCall" && t.since) {
    $("tmTimer").textContent = fmtElapsed(t.since);
  }
}

export function renderTeams() {
  const p = pcs.get(state.current);
  const t = p && p.online ? teamsMap.get(state.current) : null;
  const active = !!(t && (t.state === "ringing" || t.state === "inCall"));
  const cb = document.querySelector(".clockbox");
  const panel = $("teamsPanel");

  if (cb) cb.classList.toggle("has-teams", active);
  panel.setAttribute("aria-hidden", String(!active));

  if (!active) {
    panel.classList.remove("ringing", "incall");
    stopRingAlarm();
    return;
  }

  const isRing = t.state === "ringing";
  panel.classList.toggle("ringing", isRing);
  panel.classList.toggle("incall", !isRing);

  $("tmBadgeTxt").textContent = isRing ? "Incoming Call" : "In Teams Call";
  $("tmDot").classList.toggle("on", !isRing);
  $("tmDot").classList.toggle("ring", isRing);
  $("tmTimer").textContent = isRing ? "Ringing" : fmtElapsed(t.since);

  $("tmTitle").textContent = isRing
    ? (t.caller || "Microsoft Teams call")
    : (t.title || "Microsoft Teams");
  $("tmSub").textContent = isRing
    ? `${state.current} · answer or decline`
    : `${state.current}${t.muted ? " · mic muted" : ""}`;

  $("tmRing").hidden = !isRing;
  $("tmActive").hidden = isRing;

  if (isRing) {
    startRingAlarm();
  } else {
    stopRingAlarm();
    const muted = !!t.muted;
    const cam = !!t.cam;
    const hand = !!t.hand;
    const sysMuted = !!t.sysMute;

    $("tmMute").setAttribute("aria-pressed", String(muted));
    $("tmMuteLbl").textContent = muted ? "Unmute" : "Mute";
    vis($("tmMuteX"), muted);

    $("tmCam").setAttribute("aria-pressed", String(cam));
    $("tmCamLbl").textContent = cam ? "Cam On" : "Camera";

    $("tmHand").setAttribute("aria-pressed", String(hand));
    $("tmHandLbl").textContent = hand ? "Lower Hand" : "Raise Hand";

    $("tmSysMute").hidden = t.sysMute == null;
    $("tmSysMute").setAttribute("aria-pressed", String(sysMuted));
    $("tmSysMuteLbl").textContent = sysMuted ? "PC Mic Off" : "PC Mic";
  }
}

export function initTeams() {
  $("tmAnsAudio").onclick = () => cmd("teams", { action: "accept-audio" });
  $("tmAnsVideo").onclick = () => cmd("teams", { action: "accept-video" });
  $("tmDecline").onclick = () => cmd("teams", { action: "decline" });
  $("tmDismiss").onclick = () => cmd("teams", { action: "dismiss" });

  $("tmMute").onclick = () => {
    const t = teamsMap.get(state.current) || {};
    cmd("teams", { action: "mute", on: !t.muted });
  };
  $("tmCam").onclick = () => {
    const t = teamsMap.get(state.current) || {};
    cmd("teams", { action: "cam", on: !t.cam });
  };
  $("tmShare").onclick = () => cmd("teams", { action: "share" });
  $("tmHand").onclick = () => {
    const t = teamsMap.get(state.current) || {};
    cmd("teams", { action: "hand", on: !t.hand });
  };
  $("tmSysMute").onclick = () => cmd("teams", { action: "sysmute" });
  $("tmFocus").onclick = () => cmd("teams", { action: "focus" });
  armTap($("tmLeave"), () => cmd("teams", { action: "leave" }));
}

