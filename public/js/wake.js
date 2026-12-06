// Audio alert beep and screen wake lock (with iOS synchronous inline-video keeper)
import { $, cfg, state } from "./state.js";

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isStandalone = !!((navigator.standalone) || matchMedia("(display-mode: standalone)").matches);
const NOSLEEP_MP4 = "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAJYbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAeR0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAGAbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAD6AAAA+hVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABK21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOtzdGJsAAAAg3N0c2QAAAAAAAAAAQAAAHNhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAHWF2Y0MBQoAK/+EABmdCgAr7iAEABGjOOIAAAAAYc3R0cwAAAAAAAAABAAAAAQAAA+gAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAGHN0c3oAAAAAAAAAAAAAAAEAAAGKAAAAFHN0c28AAAAAAAAAAQAAAoAAAAGSbWRhdAAAAYZliIQIaBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIA=";

let audioCtx = null, wakeLock = null, noSleepVid = null, wakeBusy = false, wakeInteracted = false, wakeStopping = false;
let _onVisible = () => {};

function ensureNoSleepVideo() {
  if (noSleepVid) return noSleepVid;
  const v = document.createElement("video");
  // Must stay inside viewport with non-zero opacity so iOS WebKit does not suspend playback/wake
  v.setAttribute("playsinline", "");
  v.setAttribute("webkit-playsinline", "");
  v.setAttribute("muted", "");
  v.setAttribute("loop", "");
  v.setAttribute("autoplay", "");
  v.setAttribute("aria-hidden", "true");
  v.playsInline = true;
  v.muted = true;
  v.defaultMuted = true;
  v.loop = true;
  v.disablePictureInPicture = true;
  v.preload = "auto";
  v.style.cssText = "position:fixed;width:2px;height:2px;left:0;top:0;opacity:0.01;pointer-events:none;z-index:1";
  v.src = NOSLEEP_MP4;
  v.addEventListener("play", updateWakeLabel);
  v.addEventListener("playing", updateWakeLabel);
  v.addEventListener("pause", () => {
    updateWakeLabel();
    if (!wakeStopping && cfg.wake && document.visibilityState === "visible" && isIOS) {
      try { v.play().catch(() => {}); } catch {}
    }
  });
  document.body.append(v);
  noSleepVid = v;
  return v;
}

// Called synchronously within a user gesture before any await so iOS grants playback
function startWakeVideoSync() {
  if (!cfg.wake) return null;
  wakeStopping = false;
  try {
    const v = ensureNoSleepVideo();
    v.muted = true;
    if (v.paused) return v.play();
  } catch {}
  return null;
}

async function wakeVideo(on) {
  if (!on) {
    wakeStopping = true;
    if (noSleepVid && !noSleepVid.paused) try { noSleepVid.pause(); } catch {}
    return false;
  }
  wakeStopping = false;
  try {
    const p = startWakeVideoSync();
    if (p) await p;
    return !!(noSleepVid && !noSleepVid.paused);
  } catch { return false; }
}

function updateWakeLabel() {
  if (!cfg.wake) { $("wlState").textContent = "Off"; return; }
  const vidOn = !!(noSleepVid && !noSleepVid.paused);
  // iOS Home Screen PWAs resolve navigator.wakeLock silently without keeping the screen on,
  // so require active video playback on iOS standalone (or vid/wakeLock otherwise).
  const active = isIOS && isStandalone ? vidOn : !!(wakeLock || vidOn);
  if (active) $("wlState").textContent = "On";
  else if (isIOS || "wakeLock" in navigator) $("wlState").textContent = "Tap anywhere to keep screen on";
  else $("wlState").textContent = "Not supported in this browser";
}

export function unlock() {
  wakeInteracted = true;
  if (!audioCtx) try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch {}
  if (audioCtx && audioCtx.state !== "running") audioCtx.resume().catch(() => {});
  if (cfg.wake) {
    // Trigger video play synchronously inside this gesture before wake() hits await
    const p = startWakeVideoSync();
    if (p && p.then) p.then(updateWakeLabel, updateWakeLabel);
    wake(true);
  }
}

export async function wake(on) {
  if (!on) {
    if (wakeLock) { try { await wakeLock.release(); } catch {} wakeLock = null; }
    await wakeVideo(false);
    updateWakeLabel();
    return;
  }
  if (isIOS) startWakeVideoSync();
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
      } catch {}
    }
    if (isIOS || !("wakeLock" in navigator) || !wakeLock) {
      await wakeVideo(true);
    }
  } finally {
    wakeBusy = false;
    updateWakeLabel();
  }
}

export async function beep() {
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (!audioCtx) return;
    if (audioCtx.state !== "running") await audioCtx.resume();
    if (audioCtx.state !== "running") return;
    const t = audioCtx.currentTime;
    [0, 0.18].forEach((off, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = i ? 1046 : 784; o.type = "sine";
      g.gain.setValueAtTime(0.0001, t + off);
      g.gain.exponentialRampToValueAtTime(0.25, t + off + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.16);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + off);
      o.stop(t + off + 0.2);
    });
  } catch {}
}

function onWakeVisible() {
  if (document.visibilityState !== "visible") return;
  if (audioCtx && audioCtx.state !== "running") audioCtx.resume().catch(() => {});
  state.firstTick = true;
  _onVisible();
  if (cfg.wake) wake(true);
}

export function initWake(onVisibleTick) {
  _onVisible = onVisibleTick || (() => {});
  ["touchend", "click", "pointerup", "keydown"].forEach((ev) => {
    document.addEventListener(ev, unlock, { capture: true, passive: true });
  });
  document.addEventListener("visibilitychange", onWakeVisible);
  addEventListener("pageshow", onWakeVisible);
  addEventListener("focus", onWakeVisible);
}
