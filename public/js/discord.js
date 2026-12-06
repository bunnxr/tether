// Discord clock dock (above clock) and full Discord voice customization popup
import { $, el, vis, discords, cur, caps, state, armTap, cmd } from "./state.js";
import { paintSeg, sideways } from "./nav.js";

let inDrag = 0, outDrag = 0, volSendT = 0;

function setRangeUi(range, label, val, max) {
  range.value = val;
  range.style.setProperty("--p", Math.min(100, Math.max(0, (val / max) * 100)) + "%");
  label.textContent = val + "%";
}

function fillSelect(sel, devs, curId) {
  const list = Array.isArray(devs) ? devs : [];
  sel.replaceChildren(...list.map((d) => {
    const o = document.createElement("option");
    o.value = d.id;
    o.textContent = d.name || d.id;
    return o;
  }));
  if (curId) sel.value = curId;
}

function layoutDock() {
  const cb = document.querySelector(".clockbox");
  if (!cb) return;
  const dock = $("dcDock");
  if (!sideways.matches || dock.hidden || !cb.clientHeight) {
    cb.style.removeProperty("--dc-shift");
    cb.classList.remove("has-dc-tight");
    return;
  }
  cb.classList.remove("has-dc-tight");
  const clock = $("clock"), date = $("date");
  const dockH = dock.offsetHeight;
  const baseClockTop = clock.offsetTop;
  const baseDateBot = date.offsetTop + date.offsetHeight;
  const bottomRoom = Math.max(0, cb.clientHeight - baseDateBot - 6);
  const needed = Math.max(0, dockH + 10 - baseClockTop);
  if (needed > bottomRoom) {
    cb.classList.add("has-dc-tight");
    const bRoom = Math.max(0, cb.clientHeight - (date.offsetTop + date.offsetHeight) - 6);
    const need = Math.max(0, dockH + 10 - clock.offsetTop);
    cb.style.setProperty("--dc-shift", Math.min(bRoom, need) + "px");
  } else {
    cb.style.setProperty("--dc-shift", needed + "px");
  }
}

function makeAvatar(m) {
  const av = el("div", "dcav");
  if (m.avatar) {
    const img = document.createElement("img");
    img.src = m.avatar;
    img.alt = "";
    img.loading = "lazy";
    av.append(img);
  } else {
    av.textContent = (m.name || "?").trim().charAt(0).toUpperCase();
  }
  return av;
}

export function openDcPop() {
  renderDiscord();
  $("dcPop").hidden = false;
  requestAnimationFrame(() => paintSeg($("dcModeSeg"), (discords.get(state.current)?.voice?.mode) || "VOICE_ACTIVITY"));
}

export function closeDcPop() {
  $("dcPop").hidden = true;
}

export function renderDiscord() {
  const p = cur(), c = caps();
  const dc = discords.get(state.current) || {};
  const ready = !!(p && p.online && c.discord && dc.connected && dc.authed);
  const ch = dc.channel;
  const v = dc.voice;
  const list = Array.isArray(dc.members) ? dc.members : [];

  // Clock dock: only shown once Discord RPC is authorized on the PC
  $("dcDock").hidden = !ready;
  if (!ready) {
    closeDcPop();
    layoutDock();
    return;
  }

  $("dcDockIdle").hidden = !!ch;
  $("dcDockVoice").hidden = !ch;

  if (ch) {
    $("dcDockUsers").replaceChildren(...list.map((m) => {
      const item = el("div", "dcu" + (m.speaking ? " speaking" : ""));
      item.title = m.name || "";
      const av = makeAvatar(m);
      item.append(av);
      if (m.deaf || m.selfDeaf) item.append(el("span", "dcdot deaf", ""));
      else if (m.mute || m.selfMute) item.append(el("span", "dcdot mute", ""));
      return item;
    }));
  }

  const muted = !!(v && (v.mute || v.deaf));
  const deaf = !!(v && v.deaf);

  // Quick icon-only buttons on the right side of the user stack
  $("dcQuickMute").setAttribute("aria-pressed", String(muted));
  vis($("dcQMuteX"), muted);
  $("dcQuickDeaf").setAttribute("aria-pressed", String(deaf));
  vis($("dcQDeafX"), deaf);

  // Full popup content
  $("dcDot").classList.toggle("on", !!ch);
  $("dcChan").textContent = ch ? `# ${ch.name}` : "Not in a voice channel";
  $("dcSub").textContent = ch ? (ch.guild || "Voice") : "Discord connected";
  $("dcLeave").hidden = !ch;
  $("dcCtls").hidden = !v;
  $("dcSettings").hidden = !v;

  if (v) {
    $("dcMute").setAttribute("aria-pressed", String(muted));
    $("dcMuteTxt").textContent = muted ? "Muted" : "Mute";
    vis($("dcMuteX"), muted);

    $("dcDeaf").setAttribute("aria-pressed", String(deaf));
    $("dcDeafTxt").textContent = deaf ? "Deafened" : "Deafen";
    vis($("dcDeafX"), deaf);

    if (!inDrag) setRangeUi($("dcInVol"), $("dcInVolV"), v.inVol ?? 100, 100);
    if (!outDrag) setRangeUi($("dcOutVol"), $("dcOutVolV"), v.outVol ?? 100, 200);
    if (!$("dcPop").hidden) paintSeg($("dcModeSeg"), v.mode || "VOICE_ACTIVITY");

    $("dcNs").setAttribute("aria-pressed", String(!!v.ns));
    $("dcEc").setAttribute("aria-pressed", String(!!v.ec));
    $("dcAgc").setAttribute("aria-pressed", String(!!v.agc));

    fillSelect($("dcInDev"), v.inDevs, v.inId);
    fillSelect($("dcOutDev"), v.outDevs, v.outId);
  }

  const memBox = $("dcMembers");
  memBox.hidden = !(ch && list.length);
  if (!memBox.hidden) {
    memBox.replaceChildren(...list.map((m) => {
      const row = el("div", "dcmem" + (m.speaking ? " speaking" : ""));
      const av = makeAvatar(m);
      const name = el("span", "dcname", m.name);
      const flags = el("span", "dcflags");
      if (m.mute || m.selfMute) flags.append(el("span", "dctag" + (m.mute ? " srv" : ""), "M"));
      if (m.deaf || m.selfDeaf) flags.append(el("span", "dctag" + (m.deaf ? " srv" : ""), "D"));
      row.append(av, name, flags);
      return row;
    }));
  }
  requestAnimationFrame(layoutDock);
}

export function initDiscord() {
  const sendDc = (action, extra) => cmd("discord", { action, ...extra });

  const toggleMute = () => {
    const dc = discords.get(state.current);
    const v = dc && dc.voice;
    if (!v) return;
    v.mute = !v.mute;
    sendDc("mute", { on: v.mute });
    renderDiscord();
  };

  const toggleDeaf = () => {
    const dc = discords.get(state.current);
    const v = dc && dc.voice;
    if (!v) return;
    v.deaf = !v.deaf;
    sendDc("deaf", { on: v.deaf });
    renderDiscord();
  };

  $("dcDockIdle").onclick = openDcPop;
  $("dcDockUsers").onclick = openDcPop;
  $("dcDockUsers").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDcPop(); } };
  $("dcClose").onclick = closeDcPop;
  $("dcPop").onclick = (e) => { if (e.target === $("dcPop")) closeDcPop(); };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("dcPop").hidden) closeDcPop(); });

  $("dcQuickMute").onclick = toggleMute;
  $("dcQuickDeaf").onclick = toggleDeaf;
  addEventListener("resize", () => requestAnimationFrame(layoutDock));
  addEventListener("orientationchange", () => setTimeout(layoutDock, 320));

  $("dcMute").onclick = toggleMute;
  $("dcDeaf").onclick = toggleDeaf;
  $("dcLeave").onclick = () => armTap($("dcLeave"), () => sendDc("disconnect"));

  $("dcInVol").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    inDrag = Date.now();
    setRangeUi($("dcInVol"), $("dcInVolV"), v, 100);
    if (Date.now() - volSendT > 120) { volSendT = Date.now(); sendDc("invol", { value: v }); }
  });
  $("dcInVol").addEventListener("change", (e) => {
    const v = Number(e.target.value);
    sendDc("invol", { value: v });
    setTimeout(() => { inDrag = 0; }, 900);
  });

  $("dcOutVol").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    outDrag = Date.now();
    setRangeUi($("dcOutVol"), $("dcOutVolV"), v, 200);
    if (Date.now() - volSendT > 120) { volSendT = Date.now(); sendDc("outvol", { value: v }); }
  });
  $("dcOutVol").addEventListener("change", (e) => {
    const v = Number(e.target.value);
    sendDc("outvol", { value: v });
    setTimeout(() => { outDrag = 0; }, 900);
  });

  $("dcModeSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const mode = b.dataset.v;
    const dc = discords.get(state.current);
    if (dc && dc.voice) dc.voice.mode = mode;
    sendDc("mode", { text: mode });
    paintSeg($("dcModeSeg"), mode);
  });

  [
    ["dcNs", "ns"],
    ["dcEc", "ec"],
    ["dcAgc", "agc"],
  ].forEach(([id, key]) => {
    $(id).onclick = () => {
      const dc = discords.get(state.current);
      const v = dc && dc.voice;
      if (!v) return;
      v[key] = !v[key];
      sendDc(key, { on: v[key] });
      renderDiscord();
    };
  });

  $("dcInDev").onchange = (e) => sendDc("indev", { text: e.target.value });
  $("dcOutDev").onchange = (e) => sendDc("outdev", { text: e.target.value });
}
