// Tether web UI entry point: wires modules, applies initial state, and connects to the Hub
import { $, cfg, state, syncMotion } from "./state.js";
import { initWake, wake } from "./wake.js";
import { setNavHooks, initNav, paintAllSegs } from "./nav.js";
import { tick, startClock } from "./clock.js";
import { initStats, renderStats, drawCharts } from "./stats.js";
import { initMedia, tickMedia, startWave, clearTrackHighlight } from "./media.js";
import { initAlerts, renderNotifs, markAlertsRead, clearPeek } from "./alerts.js";
import { initActions, tickPower, renderClip, renderProcs } from "./actions.js";
import { initDiscord } from "./discord.js";
import { initTeams, tickTeams } from "./teams.js";
import { initApprovals, tickApprovals } from "./approvals.js";
import { setPcSwitchHook, renderPcs, renderBlocked } from "./pcs.js";
import { initWs, renderAll, connect } from "./ws.js";

function applyTheme() {
  document.documentElement.dataset.theme = cfg.theme;
  $("themeColor").content = { dark: "#050609", oled: "#000000", light: "#f4f5f9" }[cfg.theme] || "#050609";
  requestAnimationFrame(() => { drawCharts(); startWave(); });
}

setNavHooks({
  drawCharts,
  renderProcs,
  markAlertsRead,
  clearPeek,
  isPeeking: () => !!state.peekTimer,
  applyTheme,
  onWakeToggle: (on) => wake(on),
  onTimeFormatChange: () => {
    state.firstTick = true;
    tick();
    renderNotifs();
    renderStats();
  },
  onEcoToggle: () => {
    syncMotion();
    state.firstTick = true;
    tick();
    startWave(true);
    drawCharts();
  },
  onHome: () => startWave(),
});

setPcSwitchHook(() => {
  clearTrackHighlight();
  renderPcs();
  renderAll();
});

applyTheme();
initWake(tick);
initNav();
initStats();
initMedia({ clearPeek });
initAlerts();
initActions();
initDiscord();
initTeams();
initApprovals();
initWs();

let secN = 0;
startClock(() => {
  tickMedia();
  tickPower();
  tickApprovals();
  tickTeams();
  if (++secN % 15 === 0) renderClip();
});

paintAllSegs();
renderNotifs();
renderBlocked();
renderPcs();
renderAll();
if (cfg.wake) wake(true);
connect();

