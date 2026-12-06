// Now playing metadata, One UI filled-wave progress/seek bar, volume/mute, and song-change popup
import { $, el, vis, varOf, reduced, media, cur, caps, state, cmd, toast } from "./state.js";
import { goTo, restoreHome, sideways } from "./nav.js";

const WAVE_PAD = 10;
const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const fmtT = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`;
};

let waveRaf = 0, waveAmp = 0, wavePhase = 0, waveLast = 0, scrubEase = 0;
let scrub = null; // seconds being dragged to, or null
let volDrag = 0, volSendT = 0;
let npNewTimer = 0;
let _clearPeek = () => {};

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

const npPos = (st, np) => Math.min(np.dur, np.pos + (np.playing ? (performance.now() - st.at) / 1000 : 0));

function setVolUi(v) {
  const r = $("volR");
  r.value = v;
  r.style.setProperty("--p", v + "%");
  $("volV").textContent = v;
}

export function clearTrackHighlight() {
  clearTimeout(npNewTimer);
  npNewTimer = 0;
  $("npTitle").classList.remove("np-new");
}

export function highlightNewTrack() {
  clearTimeout(npNewTimer);
  $("npTitle").classList.add("np-new");
  npNewTimer = setTimeout(() => { $("npTitle").classList.remove("np-new"); npNewTimer = 0; }, 6000);
}

export function showTrackPopup(np) {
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
    _clearPeek();
    const target = sideways.matches ? $("duo") : $("mediaWrap");
    if (!target || target.hidden) return;
    if (state.page !== "home") goTo("home", true);
    state.homeSec = target;
    state.peekUntil = Date.now() + 1000;
    state.trackPause = Math.max(state.trackPause, state.peekUntil);
    $("p-home").scrollTo({ top: sideways.matches ? target.offsetTop : Math.max(0, target.offsetTop - 8), behavior: reduced ? "auto" : "smooth" });
  };
  box.append(t);
  while (box.children.length > 3) box.firstChild.remove();
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add("in")));
  t._hide = setTimeout(dismiss, 6000);
}

export function renderMedia() {
  const p = cur(), c = caps();
  const show = !!(p && p.online && (c.media || c.audio));
  if ($("mediaWrap").hidden === show) {
    $("mediaWrap").hidden = !show;
    $("duo").classList.toggle("solo", !show);
    restoreHome();
  }
  if (!show) return;
  const st = media.get(state.current) || {};
  const np = st.np;
  $("npTitle").textContent = np ? (np.title || "Unknown title") : (c.media ? "Nothing playing" : "Media controls");
  $("npArtist").textContent = np ? [np.artist, np.album].filter(Boolean).join(" · ") : (c.media ? "Play something on the PC" : "Title and artist need Windows PowerShell 5.1 on the PC");
  $("npApp").textContent = np && np.app ? np.app : "";
  vis($("icPlay"), !(np && np.playing));
  vis($("icPause"), !!(np && np.playing));
  $("npProg").hidden = !(np && np.dur > 0);
  tickMedia();
  const hasVol = c.audio && st.vol != null;
  $("volRow").hidden = !hasVol;
  if (hasVol) {
    if (!volDrag) setVolUi(st.vol);
    $("muteBtn").setAttribute("aria-pressed", String(!!st.mute));
    vis($("icWave"), !st.mute);
    vis($("icX"), !!st.mute);
    $("micBtn").hidden = st.mic == null;
    $("micBtn").setAttribute("aria-pressed", String(!!st.mic));
    vis($("icMicX"), !!st.mic);
  }
}

export function tickMedia() {
  const st = media.get(state.current);
  const np = st && st.np;
  if (!np || !(np.dur > 0)) return;
  const pos = npPos(st, np);
  if (scrub == null) $("npPos").textContent = fmtT(pos);
  $("npDur").textContent = fmtT(np.dur);
  startWave();
}

export function startWave(snap = false) {
  if (snap) {
    if (waveRaf) { cancelAnimationFrame(waveRaf); waveRaf = 0; }
    if (!reduced) {
      const st = media.get(state.current), np = st && st.np;
      if (np && np.playing) waveAmp = 1;
    }
  }
  if (!waveRaf) { waveLast = performance.now(); waveRaf = requestAnimationFrame(drawWave); }
}

function drawWave(now) {
  waveRaf = 0;
  const c = $("npWave"), w = c.clientWidth, h = c.clientHeight;
  const st = media.get(state.current), np = st && st.np;
  if (!w || !h || !np || !(np.dur > 0) || document.hidden) return;
  const dpr = Math.min(reduced ? 2 : 3, window.devicePixelRatio || 1);
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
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

  // unplayed track capsule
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

  // played bar + organic wave swells along top edge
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

  // drag halo + circular thumb
  if (scrubEase > 0.01) {
    ctx.save();
    ctx.globalAlpha = 0.2 * scrubEase;
    ctx.fillStyle = acc;
    ctx.beginPath(); ctx.arc(x, barY, thumbR * 1.75, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = acc;
  ctx.beginPath(); ctx.arc(x, barY, thumbR, 0, Math.PI * 2); ctx.fill();

  if ((!reduced && (np.playing || Math.abs(waveAmp - targetAmp) > 0.005 || Math.abs(scrubEase - targetScrub) > 0.005)) || scrub != null) {
    waveRaf = requestAnimationFrame(drawWave);
  }
}

export function initMedia({ clearPeek } = {}) {
  if (clearPeek) _clearPeek = clearPeek;
  const waveEl = $("npWave");

  function scrubAt(e) {
    const st = media.get(state.current), np = st && st.np;
    if (!np || !(np.dur > 0)) return null;
    const r = waveEl.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left - WAVE_PAD) / (r.width - WAVE_PAD * 2))) * np.dur;
  }

  function endScrub(go) {
    if (scrub == null) return;
    const t = scrub; scrub = null;
    if (go && cmd("media", { action: "seek", value: Math.round(t * 10) / 10 })) {
      const st = media.get(state.current);
      if (st && st.np) { st.np.pos = t; st.at = performance.now(); }
    }
    tickMedia();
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
  waveEl.addEventListener("pointerup", () => endScrub(true));
  waveEl.addEventListener("pointercancel", () => endScrub(false));
  new ResizeObserver(() => startWave()).observe(waveEl);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) startWave(); });

  document.querySelectorAll("[data-media]").forEach((b) => {
    b.onclick = () => {
      const a = b.dataset.media;
      if (!cmd("media", { action: a })) return;
      const st = media.get(state.current);
      if (a === "toggle" && st && st.np) {
        st.np.playing = !st.np.playing;
        st.np.pos += (performance.now() - st.at) / 1000 * (st.np.playing ? 0 : 1);
        st.at = performance.now();
        renderMedia();
      }
    };
  });

  $("volR").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    volDrag = Date.now(); setVolUi(v);
    if (Date.now() - volSendT > 120) { volSendT = Date.now(); cmd("volume", { value: v }); }
  });
  $("volR").addEventListener("change", (e) => {
    const v = Number(e.target.value);
    cmd("volume", { value: v });
    const st = media.get(state.current);
    if (st) { st.vol = v; if (v > 0) st.mute = false; }
    setTimeout(() => { volDrag = 0; }, 900);
  });
  $("muteBtn").onclick = () => { const st = media.get(state.current); if (!st) return; st.mute = !st.mute; cmd("mute", { on: st.mute }); renderMedia(); };
  $("micBtn").onclick = () => { const st = media.get(state.current); if (!st) return; st.mic = !st.mic; cmd("micmute", { on: st.mic }); renderMedia(); };
}

