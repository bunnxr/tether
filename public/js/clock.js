// Rolling-digit clock and 1-second timer loop
import { $, el, cfg, reduced, state } from "./state.js";

let _everySecond = () => {};

function setSlot(id, ch, animate) {
  const s = $(id);
  s.hidden = ch === "";
  const curNode = [...s.children].filter((c) => !c.classList.contains("out")).pop();
  if (curNode && curNode.textContent === ch) return;
  s.querySelectorAll(".out").forEach((o) => o.remove());
  if (curNode) {
    if (animate && !reduced) {
      curNode.classList.add("out");
      curNode.addEventListener("animationend", () => curNode.remove(), { once: true });
    } else {
      curNode.remove();
    }
  }
  s.append(el("span", "dg" + (animate && curNode && !reduced ? " in" : ""), ch));
}

export function tick() {
  const d = new Date();
  const h = d.getHours(), m = d.getMinutes(), s = d.getSeconds();
  const hs = cfg.h24 ? String(h).padStart(2, "0") : String(h % 12 || 12).padStart(2, " ");
  const ms = String(m).padStart(2, "0"), ss = String(s).padStart(2, "0");
  const anim = !state.firstTick && document.visibilityState === "visible";
  setSlot("h1", hs[0].trim(), anim); setSlot("h2", hs[1], anim);
  setSlot("m1", ms[0], anim); setSlot("m2", ms[1], anim);
  setSlot("s1", ss[0], anim); setSlot("s2", ss[1], anim);
  $("ampm").textContent = cfg.h24 ? "" : (h < 12 ? "AM" : "PM");
  const bar = $("minBar");
  if (reduced) {
    bar.style.transition = "none";
    bar.style.transform = `scaleX(${s / 60})`;
  } else {
    if (s === 0 || state.firstTick) {
      bar.style.transition = "none";
      bar.style.transform = `scaleX(${s / 60})`;
      void bar.offsetWidth;
      bar.style.transition = "";
    }
    requestAnimationFrame(() => { bar.style.transform = `scaleX(${(s + 1) / 60})`; });
  }
  const wd = d.toLocaleDateString(undefined, { weekday: "long" });
  const rest = d.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
  const date = $("date");
  if (date.dataset.v !== wd + rest) {
    date.dataset.v = wd + rest;
    date.replaceChildren(el("b", null, wd), document.createTextNode(" · " + rest));
  }
  state.firstTick = false;
  _everySecond();
}

export function startClock(everySecond) {
  _everySecond = everySecond || (() => {});
  (function loop() {
    tick();
    setTimeout(loop, 1000 - (Date.now() % 1000) + 8);
  })();
}

