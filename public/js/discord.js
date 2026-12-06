// Discord voice channel participants, mute/deafen controls, and voice settings
import { $, el, vis, discords, cur, caps, state, armTap, cmd } from "./state.js";
import { restoreHome, paintSeg } from "./nav.js";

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

export function renderDiscord() {
  const p = cur(), c = caps();
  const show = !!(p && p.online && c.discord);
  if ($("discordWrap").hidden === show) {
    $("discordWrap").hidden = !show;
    restoreHome();
  }
  if (!show) return;

  const dc = discords.get(state.current) || {};
  const ch = dc.channel;
  const v = dc.voice;
  const ready = !!(dc.connected && dc.authed);

  $("dcDot").classList.toggle("on", !!(ready && ch));
  $("dcChan").textContent = ch ? `# ${ch.name}` : (ready ? "Not in a voice channel" : "Discord");
  $("dcSub").textContent = ch ? (ch.guild || "Voice") : (dc.status || (ready ? "Ready" : "Waiting for Discord…"));

  $("dcLeave").hidden = !(ready && ch);
  $("dcRetry").hidden = ready;
  $("dcCtls").hidden = !(ready && v);

  if (ready && v) {
    const muted = !!(v.mute || v.deaf);
    $("dcMute").setAttribute("aria-pressed", String(muted));
    $("dcMuteTxt").textContent = muted ? "Muted" : "Mute";
    vis($("dcMuteX"), muted);

    $("dcDeaf").setAttribute("aria-pressed", String(!!v.deaf));
    $("dcDeafTxt").textContent = v.deaf ? "Deafened" : "Deafen";
    vis($("dcDeafX"), !!v.deaf);

    if (!inDrag) setRangeUi($("dcInVol"), $("dcInVolV"), v.inVol ?? 100, 100);
    if (!outDrag) setRangeUi($("dcOutVol"), $("dcOutVolV"), v.outVol ?? 100, 200);
    paintSeg($("dcModeSeg"), v.mode || "VOICE_ACTIVITY");

    $("dcNs").setAttribute("aria-pressed", String(!!v.ns));
    $("dcEc").setAttribute("aria-pressed", String(!!v.ec));
    $("dcAgc").setAttribute("aria-pressed", String(!!v.agc));

    fillSelect($("dcInDev"), v.inDevs, v.inId);
    fillSelect($("dcOutDev"), v.outDevs, v.outId);
  } else {
    $("dcSettings").hidden = true;
    $("dcCfgBtn").setAttribute("aria-expanded", "false");
  }

  const memBox = $("dcMembers");
  const list = Array.isArray(dc.members) ? dc.members : [];
  memBox.hidden = !(ready && ch && list.length);
  if (!memBox.hidden) {
    memBox.replaceChildren(...list.map((m) => {
      const row = el("div", "dcmem" + (m.speaking ? " speaking" : ""));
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
      const name = el("span", "dcname", m.name);
      const flags = el("span", "dcflags");
      if (m.mute || m.selfMute) flags.append(el("span", "dctag" + (m.mute ? " srv" : ""), "M"));
      if (m.deaf || m.selfDeaf) flags.append(el("span", "dctag" + (m.deaf ? " srv" : ""), "D"));
      row.append(av, name, flags);
      return row;
    }));
  }
}

export function initDiscord() {
  const sendDc = (action, extra) => cmd("discord", { action, ...extra });

  $("dcMute").onclick = () => {
    const dc = discords.get(state.current);
    const v = dc && dc.voice;
    if (!v) return;
    v.mute = !v.mute;
    sendDc("mute", { on: v.mute });
    renderDiscord();
  };

  $("dcDeaf").onclick = () => {
    const dc = discords.get(state.current);
    const v = dc && dc.voice;
    if (!v) return;
    v.deaf = !v.deaf;
    sendDc("deaf", { on: v.deaf });
    renderDiscord();
  };

  $("dcLeave").onclick = () => armTap($("dcLeave"), () => sendDc("disconnect"));
  $("dcRetry").onclick = () => sendDc("reconnect");

  $("dcCfgBtn").onclick = () => {
    const box = $("dcSettings");
    const open = box.hidden;
    box.hidden = !open;
    $("dcCfgBtn").setAttribute("aria-expanded", String(open));
    if (open) requestAnimationFrame(() => paintSeg($("dcModeSeg"), (discords.get(state.current)?.voice?.mode) || "VOICE_ACTIVITY"));
  };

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

