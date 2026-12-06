// PC switcher list, remove/allow management, and top-bar PC indicator
import { $, el, cfg, save, pcs, cur, state, armTap, send, toast } from "./state.js";

let _onSwitch = () => {};

export function setPcSwitchHook(fn) { _onSwitch = fn || (() => {}); }

export function renderPcs() {
  const names = [...pcs.keys()].sort();
  if (!names.length) state.current = "";
  else if (!state.current || !pcs.has(state.current)) state.current = names.find((n) => pcs.get(n).online) || names[0];
  const p = cur();
  $("curPcName").textContent = state.current || "No PC";
  $("pcDot").classList.toggle("on", !!(p && p.online));
  const box = $("pcList");
  if (!names.length) {
    box.replaceChildren(el("div", "empty", "No PC connected yet. Run the agent on a PC and enter your email."));
    return;
  }
  box.replaceChildren(...names.map((n) => {
    const q = pcs.get(n), info = q.info || {};
    const r = el("div", "pcrow" + (n === state.current ? " cur" : ""));
    const tx = el("div", "tx");
    tx.append(el("b", null, n), el("small", null, [q.online ? "online" : "offline", info.ip, info.os].filter(Boolean).join(" · ")));
    const rm = el("button", "btn sm danger", "Remove"); rm.type = "button";
    rm.onclick = (ev) => { ev.stopPropagation(); armTap(rm, () => send({ type: "remove-pc", pc: n })); };
    r.append(el("span", "dot" + (q.online ? " on" : "")), tx);
    if (n === state.current) r.append(el("span", "pctag", "Showing"));
    r.append(rm);
    r.onclick = () => {
      if (state.current === n) return;
      state.current = n; cfg.pc = n; save();
      _onSwitch(n);
      toast("Showing " + n);
    };
    return r;
  }));
}

export function renderBlocked() {
  const box = $("blockedList");
  if (!state.blocked.size) { box.replaceChildren(el("div", "empty", "None")); return; }
  box.replaceChildren(...[...state.blocked].sort().map((n) => {
    const r = el("div", "row");
    const tx = el("div", "tx"); tx.append(el("b", null, n), el("small", null, "Can't connect until allowed"));
    const b = el("button", "btn sm", "Allow"); b.type = "button";
    b.onclick = () => send({ type: "allow-pc", pc: n });
    r.append(tx, b);
    return r;
  }));
}

