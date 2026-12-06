// WebSocket connection, reconnect backoff, and incoming Hub message router
import { $, cfg, clamp, HIST, pcs, hist, media, clips, power, discords, lastTrack, histFor, state, armTap, setSender, toast } from "./state.js";
import { renderStats } from "./stats.js";
import { renderMedia, highlightNewTrack, showTrackPopup } from "./media.js";
import { renderNotifs, isViewingAlerts, updateBadge, alertUser, peekView, highlightNotif } from "./alerts.js";
import { renderActions, renderPower, renderClip, renderProcs } from "./actions.js";
import { renderDiscord } from "./discord.js";
import { onTeamsMessage, renderTeams } from "./teams.js";
import { pushApproval, removeApproval, clearPcApprovals, syncSnapshotApprovals } from "./approvals.js";
import { renderPcs, renderBlocked } from "./pcs.js";

let ws, retry = 0, pingT, fails = 0;

export function renderAll() {
  renderStats();
  renderMedia();
  renderActions();
  renderDiscord();
  renderTeams();
  renderPower();
  renderClip();
  renderProcs();
}

function sendMsg(obj) {
  if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
  toast("Not connected to the server", "err");
  return false;
}

function setConn(on) {
  $("srvDot").classList.toggle("on", on);
  $("srvTxt").textContent = on ? "live" : "reconnecting";
}

function handle(m) {
  switch (m.type) {
    case "snapshot":
      state.blocked = new Set(m.blocked || []);
      $("meInfo").textContent = m.me || "–";
      for (const v of pcs.values()) v.online = false;
      for (const p of m.pcs) pcs.set(p.pc, { ...(pcs.get(p.pc) || {}), online: true, info: p.info });
      for (const n of state.blocked) pcs.delete(n);
      state.notifs = m.notifs || [];
      syncSnapshotApprovals(m.approvals || []);
      renderPcs(); renderNotifs(); renderAll(); renderBlocked();
      break;
    case "pc-removed":
      state.blocked = new Set(m.blocked || []);
      pcs.delete(m.pc); hist.delete(m.pc); media.delete(m.pc); clips.delete(m.pc); power.delete(m.pc); discords.delete(m.pc); teamsMap.delete(m.pc);
      clearPcApprovals(m.pc);
      if (state.current === m.pc) state.current = "";
      renderPcs(); renderAll(); renderBlocked();
      toast("Removed " + m.pc, "ok");
      break;
    case "blocked":
      state.blocked = new Set(m.blocked || []);
      renderBlocked();
      break;
    case "pc": {
      if (state.blocked.has(m.pc)) break;
      const p = pcs.get(m.pc) || {};
      p.online = m.online; if (m.info) p.info = m.info;
      if (!m.online) { p.stats = null; media.delete(m.pc); power.delete(m.pc); discords.delete(m.pc); teamsMap.delete(m.pc); clearPcApprovals(m.pc); }
      pcs.set(m.pc, p);
      renderPcs(); renderAll();
      break;
    }
    case "stats": {
      if (state.blocked.has(m.pc)) break;
      const p = pcs.get(m.pc) || { online: true, info: {} };
      p.stats = m; p.online = true; pcs.set(m.pc, p);
      const h = histFor(m.pc);
      h.cpu.push(clamp(m.cpu)); h.ram.push(clamp(m.ram && m.ram.percent));
      h.gpu.push(m.gpu ? clamp(m.gpu.load) : 0);
      h.down.push(m.net ? m.net.down : 0); h.up.push(m.net ? m.net.up : 0);
      for (const k in h) if (h[k].length > HIST) h[k].shift();
      if (!state.current) renderPcs();
      if (m.pc === state.current) { renderStats(); if (state.page === "procs") renderProcs(); }
      break;
    }
    case "media": {
      if (state.blocked.has(m.pc)) break;
      const np = m.np;
      const trackKey = np && np.title ? `${np.title}\0${np.artist || ""}\0${np.app || ""}` : "";
      const hadPrev = lastTrack.has(m.pc);
      const prevKey = lastTrack.get(m.pc);
      lastTrack.set(m.pc, trackKey);
      media.set(m.pc, { ...m, at: performance.now() });
      if (m.pc === state.current) {
        renderMedia();
        if (hadPrev && trackKey && prevKey !== trackKey && cfg.songAlert !== "off") {
          highlightNewTrack();
          if (cfg.songAlert === "switch") peekView("media");
          else showTrackPopup(np);
        }
      }
      break;
    }
    case "clip":
      if (state.blocked.has(m.pc)) break;
      clips.set(m.pc, { text: m.text, at: m.at });
      if (m.pc === state.current) renderClip();
      break;
    case "power":
      power.set(m.pc, m.pending);
      if (m.pc === state.current) renderPower();
      break;
    case "discord":
      if (state.blocked.has(m.pc)) break;
      discords.set(m.pc, m);
      if (m.pc === state.current) renderDiscord();
      break;
    case "teams":
      if (state.blocked.has(m.pc)) break;
      onTeamsMessage(m);
      break;
    case "notif":
      state.notifs.push(m.n); if (state.notifs.length > 50) state.notifs.shift();
      highlightNotif(m.n.id);
      if (!isViewingAlerts()) { state.unread++; updateBadge(); }
      renderNotifs(); alertUser();
      break;
    case "notifs-cleared":
      state.notifs = []; state.unread = 0; state.freshNotifId = null;
      updateBadge(); renderNotifs();
      break;
    case "approval":
      if (m.a && !state.blocked.has(m.a.pc)) pushApproval(m.a, true);
      break;
    case "approval-done":
      removeApproval(m.id);
      break;
    case "result":
      if (m.msg) toast(m.msg, m.ok ? "ok" : "err");
      break;
  }
}

export function connect() {
  const url = location.origin.replace(/^http/, "ws") + "/ws/ui";
  $("srvInfo").textContent = url;
  ws = new WebSocket(url);
  ws.onopen = () => {
    retry = 0; fails = 0; setConn(true);
    clearInterval(pingT);
    pingT = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 30000);
  };
  ws.onmessage = (ev) => {
    if (ev.data === "pong") return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    handle(m);
  };
  ws.onclose = () => {
    setConn(false); clearInterval(pingT);
    fails++;
    // After repeated failures the Access session has probably expired: reload to log in again.
    if (fails >= 6) { location.reload(); return; }
    setTimeout(connect, Math.min(30000, 1000 * 2 ** retry++));
  };
}

export function initWs() {
  setSender(sendMsg);
  $("reconn").onclick = () => { try { ws.close(); } catch {} };
  armTap($("signOut"), () => {
    clearInterval(pingT);
    if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
    location.assign("/logout");
  });
}
