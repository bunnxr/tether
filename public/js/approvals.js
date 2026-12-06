// Auto-opening remote tool approval popup for Claude Code and Antigravity
import { $, cfg, pcs, state, send, toast } from "./state.js";
import { beep } from "./wake.js";

let apRingTimer = 0;

function stopApRing() {
  clearInterval(apRingTimer);
  apRingTimer = 0;
}

function ringOnce() {
  if (cfg.vib && navigator.vibrate) navigator.vibrate([180, 90, 180]);
  if (cfg.snd) beep();
}

function startApRing() {
  ringOnce();
  if (!apRingTimer) {
    apRingTimer = setInterval(() => {
      if ($("apPop").hidden || !state.approvals.length) { stopApRing(); return; }
      ringOnce();
    }, 6000);
  }
}

function activeQueue() {
  const now = Date.now();
  state.approvals = state.approvals.filter((a) => a && a.expiresAt > now);
  return state.approvals;
}

export function renderApprovals() {
  const list = activeQueue();
  const pop = $("apPop");
  if (!list.length) {
    pop.hidden = true;
    stopApRing();
    return;
  }
  const curPc = state.current;
  const item = list.find((a) => a.pc === curPc) || list[0];
  pop.dataset.apId = item.id;
  pop.dataset.apPc = item.pc;

  const badge = $("apSource");
  badge.textContent = item.source === "claude" ? "Claude Code" : "Antigravity";
  badge.className = "apbadge " + (item.source === "claude" ? "claude" : "agy");

  const metaParts = [item.pc];
  if (item.cwd) metaParts.push(item.cwd);
  if (list.length > 1) metaParts.push(`${list.indexOf(item) + 1} of ${list.length}`);
  $("apMeta").textContent = metaParts.join(" · ");

  $("apTool").textContent = item.tool || "Tool call";
  const body = item.detail && item.detail !== item.summary ? item.detail : (item.summary || "(no parameters)");
  $("apSummary").textContent = item.summary && item.detail && item.detail !== item.summary ? item.summary : "";
  $("apSummary").hidden = !$("apSummary").textContent;
  $("apCode").textContent = body;

  const left = Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000));
  $("apTtl").textContent = `${left}s`;
  pop.hidden = false;
}

export function pushApproval(a, ring = true) {
  if (!a || !a.id) return;
  const idx = state.approvals.findIndex((x) => x.id === a.id);
  if (idx >= 0) state.approvals[idx] = a;
  else state.approvals.push(a);
  renderApprovals();
  if (ring) startApRing();
}

export function removeApproval(id) {
  state.approvals = state.approvals.filter((x) => x.id !== id);
  renderApprovals();
}

export function clearPcApprovals(pc) {
  state.approvals = state.approvals.filter((x) => x.pc !== pc);
  renderApprovals();
}

export function syncSnapshotApprovals(list) {
  const prevIds = new Set(state.approvals.map((x) => x.id));
  state.approvals = Array.isArray(list) ? list.slice() : [];
  renderApprovals();
  const hasNew = state.approvals.some((x) => !prevIds.has(x.id));
  if (hasNew) startApRing();
}

export function tickApprovals() {
  if (!$("apPop").hidden || state.approvals.length) renderApprovals();
}

function decide(action) {
  const pop = $("apPop");
  const id = pop.dataset.apId, pc = pop.dataset.apPc;
  if (!id || !pc) return;
  const p = pcs.get(pc);
  if (!p || !p.online) {
    toast(`${pc} is offline`, "err");
    clearPcApprovals(pc);
    return;
  }
  const curItem = state.approvals.find((x) => x.id === id);
  if (!send({ type: "cmd", pc, cmd: "approve", id, action })) return;
  if (action === "allow-1h" && curItem) {
    state.approvals = state.approvals.filter((x) => !(x.pc === pc && x.source === curItem.source));
    renderApprovals();
    toast(`Allowed ${curItem.source === "claude" ? "Claude Code" : "Antigravity"} for 1 hr`, "ok");
  } else {
    removeApproval(id);
  }
}

export function initApprovals() {
  $("apAllow").onclick = () => decide("allow");
  $("apAllow1h").onclick = () => decide("allow-1h");
  $("apDeny").onclick = () => decide("deny");
  $("apAsk").onclick = () => decide("ask");
  $("apClose").onclick = () => decide("ask");
}

