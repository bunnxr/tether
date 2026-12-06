// System stat strips (CPU, RAM, GPU, network, IP, disks) and canvas sparklines
import { $, el, varOf, reduced, clamp, HIST, cur, histFor, state, toast } from "./state.js";

function tween(node, to, fmt) {
  cancelAnimationFrame(node._raf);
  if (to == null) { node._v = null; node.textContent = "–"; return; }
  const from = node._v == null ? to : node._v;
  node._v = to;
  if (reduced || from === to) { node.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 600), e = 1 - Math.pow(1 - k, 3);
    node.textContent = fmt(from + (to - from) * e);
    if (k < 1) node._raf = requestAnimationFrame(step);
  };
  node._raf = requestAnimationFrame(step);
}

function fmtRate(b) {
  b = Math.max(0, b || 0);
  return b < 1024 ? Math.round(b) + " B/s" : b < 1048576 ? (b / 1024).toFixed(b < 10240 ? 1 : 0) + " KB/s" : (b / 1048576).toFixed(1) + " MB/s";
}

function fmtGB(g) {
  return g >= 1000 ? (g / 1024).toFixed(1) + " TB" : Math.round(g) + " GB";
}

export function renderStats() {
  const p = cur(), s = p && p.online && p.stats;
  const off = p && !p.online;
  const h = state.current ? histFor(state.current) : null;
  $("strips").classList.toggle("off", !s);
  tween($("cpu"), s ? clamp(s.cpu) : null, (v) => Math.round(v));
  tween($("ram"), s ? clamp(s.ram.percent) : null, (v) => Math.round(v));
  $("srCpu").classList.toggle("hot", !!s && s.cpu >= 85);
  $("srRam").classList.toggle("hot", !!s && s.ram.percent >= 90);
  $("cpuSub").textContent = s && h.cpu.length ? `peak ${Math.round(Math.max(...h.cpu))}%` : off ? "offline" : "";
  $("ramS").textContent = s ? `${s.ram.used.toFixed(1)} / ${Math.round(s.ram.total)} GB` : "";

  const g = s && s.gpu;
  $("srGpu").hidden = !g;
  if (g) {
    tween($("gpu"), clamp(g.load), (v) => Math.round(v));
    $("srGpu").classList.toggle("hot", g.load >= 95);
    $("gpuSub").textContent = `${Math.round(g.temp)}°C · ${(g.memUsed / 1024).toFixed(1)} GB`;
    $("gpuSub").classList.toggle("hotc", g.temp >= 83);
  }
  $("netDown").textContent = s && s.net ? fmtRate(s.net.down) : "–";
  $("netUp").textContent = s && s.net ? fmtRate(s.net.up) : "–";
  const ip = p && p.online && p.info && p.info.ip ? p.info.ip : "";
  $("srIp").hidden = !ip;
  $("ip").textContent = ip;
  const ping = s && s.ping != null ? s.ping : null;
  $("ping").textContent = ping == null ? "" : (ping < 0 ? "timeout" : `${Math.round(ping)} ms`);
  $("ping").classList.toggle("hotc", ping != null && (ping < 0 || ping >= 150));

  const disks = (s && s.disks) || [];
  $("diskList").replaceChildren(...disks.map((d) => {
    const pct = d.total ? d.used / d.total * 100 : 0;
    const r = el("div", "sr" + (pct >= 90 ? " hot" : ""));
    r.title = (d.label ? d.label + " · " : "") + `${fmtGB(d.used)} used of ${fmtGB(d.total)}`;
    const sv = el("span", "sv"); sv.append(el("b", null, String(Math.round(pct))), el("small", null, "%"));
    const bar = el("div", "dbar"), i = el("i");
    i.style.width = pct.toFixed(1) + "%";
    i.classList.toggle("hot", pct >= 90);
    bar.append(i);
    r.append(el("span", "sk", d.name), sv, bar, el("span", "sx", fmtGB(d.total - d.used) + " free"));
    return r;
  }));
  drawCharts();
}

export function drawChart(canvas, series, max) {
  const w = canvas.clientWidth, hgt = canvas.clientHeight;
  if (!w || !hgt) return;
  const dpr = Math.min(reduced ? 2 : 3, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, hgt);
  const top = 4, bot = hgt - 3, Y = (v) => bot - Math.min(1, Math.max(0, v) / max) * (bot - top);
  ctx.strokeStyle = varOf(document.body, "--hair") || "rgba(255,255,255,.06)";
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(2, bot); ctx.lineTo(w - 2, bot); ctx.stroke();
  for (const { data, color } of series) {
    if (data.length < 2) continue;
    const span = Math.max(12, Math.min(HIST, data.length));
    const step = (w - 6) / (span - 1);
    const pts = data.map((v, i) => [w - 3 - (data.length - 1 - i) * step, Y(v)]);
    const path = () => {
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) {
        const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], mx = (x0 + x1) / 2;
        ctx.bezierCurveTo(mx, y0, mx, y1, x1, y1);
      }
    };
    const g = ctx.createLinearGradient(0, top, 0, bot);
    g.addColorStop(0, color + "55");
    g.addColorStop(1, color + "04");
    ctx.beginPath(); path(); ctx.lineTo(pts[pts.length - 1][0], bot); ctx.lineTo(pts[0][0], bot); ctx.closePath();
    ctx.fillStyle = g; ctx.fill();
    ctx.beginPath(); path(); ctx.strokeStyle = color; ctx.lineWidth = 1.8; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.stroke();
    const [ex, ey] = pts[pts.length - 1];
    ctx.fillStyle = color + "33"; ctx.beginPath(); ctx.arc(ex, ey, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(ex, ey, 2.4, 0, Math.PI * 2); ctx.fill();
  }
}

export function drawCharts() {
  const p = cur(), live = p && p.online;
  const h = state.current && live ? histFor(state.current) : { cpu: [], ram: [], gpu: [], down: [], up: [] };
  const c = (id) => varOf($(id), "--c");
  drawChart($("cpuChart"), [{ data: h.cpu, color: c("srCpu") }], 100);
  drawChart($("ramChart"), [{ data: h.ram, color: c("srRam") }], 100);
  if (!$("srGpu").hidden) drawChart($("gpuChart"), [{ data: h.gpu, color: c("srGpu") }], 100);
  const peak = Math.max(64 * 1024, ...h.down, ...h.up) * 1.15;
  drawChart($("netChart"), [{ data: h.down, color: varOf(document.body, "--down") }, { data: h.up, color: varOf(document.body, "--up") }], peak);
}

export function initStats() {
  $("ip").onclick = () => {
    const ip = $("ip").textContent;
    if (!ip) return;
    (navigator.clipboard ? navigator.clipboard.writeText(ip) : Promise.reject())
      .then(() => toast("Copied " + ip, "ok"), () => toast(ip));
  };
  new ResizeObserver(() => drawCharts()).observe($("cpuChart"));
}

