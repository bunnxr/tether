// Tether — Cloudflare Worker + Durable Object relay
// Browser (behind Cloudflare Access) <──ws──> Hub DO (one per owner email) <──ws──> PowerShell agent on each PC
//
// Every owner gets their own Hub, named after their email. A browser joins the Hub of the email it
// logged in with through Access; an agent joins the Hub of the email it was set up with. Nobody can
// reach another owner's PCs, notifications or commands.
//
// Everything is behind Cloudflare Access except /ws/agent, which has an Access Bypass rule (see README).
// An agent is accepted when its email matches the value of one of the Worker's *_TOKEN variables,
// e.g. BUNNXR_TOKEN = "ibunnxr@gmail.com".
import { DurableObject } from "cloudflare:workers";

const PC_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const MAX_NOTIFS = 50;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    // ================= agents: bypass Access, checked by owner email =================
    if (path === "/ws/agent") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const auth = req.headers.get("Authorization") || "";
      const email = auth.startsWith("Bearer ") ? auth.slice(7).trim().toLowerCase() : "";
      if (!email || !agentEmails(env).has(email)) return new Response("Unknown owner email", { status: 401 });
      const pc = url.searchParams.get("pc") || "";
      if (!PC_NAME_RE.test(pc)) return new Response("Bad pc name", { status: 400 });
      const fwd = new URL(req.url);
      fwd.search = "?role=agent&pc=" + encodeURIComponent(pc);
      return hubFor(env, email).fetch(new Request(fwd, req));
    }

    // ================= everything else: needs a valid Access login (fails closed) =================
    if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
      return new Response("Access not configured: set ACCESS_TEAM_DOMAIN and ACCESS_AUD in the dashboard", { status: 500 });
    }
    const claims = await verifyAccessJwt(req, env);
    const me = claims && typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    if (!me) return new Response("Forbidden", { status: 403 });

    if (path === "/ws/ui") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const fwd = new URL(req.url);
      fwd.search = "?role=ui&me=" + encodeURIComponent(me);
      return hubFor(env, me).fetch(new Request(fwd, req));
    }

    return env.ASSETS.fetch(req);
  },
};

function hubFor(env, email) { return env.HUB.get(env.HUB.idFromName("owner:" + email)); }

// Emails allowed to run agents: the values of every variable/secret whose name ends in _TOKEN.
function agentEmails(env) {
  const set = new Set();
  for (const [k, v] of Object.entries(env)) {
    if (/_TOKEN$/i.test(k) && typeof v === "string" && v.includes("@")) set.add(v.trim().toLowerCase());
  }
  return set;
}


export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keepalive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    const url = new URL(req.url);
    const role = url.searchParams.get("role");

    if (role === "agent") {
      const pc = url.searchParams.get("pc");
      if ((await this.blocked()).includes(pc)) return new Response("This PC was removed by its owner", { status: 403 });
      const [client, server] = Object.values(new WebSocketPair());
      for (const old of this.ctx.getWebSockets("agent:" + pc)) {
        try { old.close(4000, "replaced by new connection"); } catch {}
      }
      this.ctx.acceptWebSocket(server, ["agent", "agent:" + pc]);
      server.serializeAttachment({ role: "agent", pc });
      this.send(server, { type: "watch", on: this.uis().length > 0 });
      return new Response(null, { status: 101, webSocket: client });
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ["ui"]);
    server.serializeAttachment({ role: "ui", me: url.searchParams.get("me") || "" });
    this.send(server, await this.snapshot(url.searchParams.get("me") || ""));
    this.toAgents({ type: "watch", on: true });
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const me = ws.deserializeAttachment() || {};

    if (me.role === "agent") {
      const pc = me.pc; // never trust a pc name sent inside the message
      switch (msg.type) {
        case "hello": {
          const info = sanitizeInfo(msg.info);
          await this.ctx.storage.put("pc:" + pc, info);
          this.broadcast({ type: "pc", pc, info, online: true });
          break;
        }
        case "stats":
          this.broadcast({
            type: "stats", pc, cpu: msg.cpu, ram: msg.ram, uptime: msg.uptime, procs: msg.procs,
            net: msg.net && { down: num(msg.net.down), up: num(msg.net.up) },
            gpu: msg.gpu && { name: str(msg.gpu.name, 80), load: num(msg.gpu.load), temp: num(msg.gpu.temp), memUsed: num(msg.gpu.memUsed), memTotal: num(msg.gpu.memTotal) },
            disks: (Array.isArray(msg.disks) ? msg.disks : msg.disks ? [msg.disks] : []).slice(0, 26).map((d) => ({ name: str(d && d.name, 8), label: str(d && d.label, 40), used: num(d && d.used), total: num(d && d.total) })),
          });
          break;
        case "media": {
          const np = msg.np && typeof msg.np === "object" ? {
            title: str(msg.np.title, 200), artist: str(msg.np.artist, 200), album: str(msg.np.album, 200), app: str(msg.np.app, 60),
            playing: !!msg.np.playing, pos: num(msg.np.pos), dur: num(msg.np.dur),
          } : null;
          this.broadcast({ type: "media", pc, np, vol: msg.vol == null ? null : num(msg.vol), mute: msg.mute == null ? null : !!msg.mute, mic: msg.mic == null ? null : !!msg.mic });
          break;
        }
        case "clip":
          this.broadcast({ type: "clip", pc, text: str(msg.text, 100000), at: num(msg.at) });
          break;
        case "power":
          this.broadcast({ type: "power", pc, pending: msg.pending && typeof msg.pending === "object" ? { kind: str(msg.pending.kind, 20), at: num(msg.pending.at) } : null });
          break;
        case "notif": {
          const n = {
            id: crypto.randomUUID(), pc,
            app: str(msg.app, 60), title: str(msg.title, 200), body: str(msg.body, 500),
            ts: Date.now(),
          };
          const list = (await this.ctx.storage.get("notifs")) || [];
          list.push(n);
          await this.ctx.storage.put("notifs", list.slice(-MAX_NOTIFS));
          this.broadcast({ type: "notif", n });
          break;
        }
        case "result":
          this.broadcast({ type: "result", pc, ok: !!msg.ok, msg: str(msg.msg, 300) });
          break;
      }
      return;
    }

    // From a browser
    switch (msg.type) {
      case "cmd": {
        const agents = this.ctx.getWebSockets("agent:" + msg.pc);
        if (!agents.length) { this.send(ws, { type: "result", pc: msg.pc, ok: false, msg: "PC is offline" }); return; }
        // Only known fields are forwarded; the agent decides what each command may do.
        const cmd = {
          type: "cmd", cmd: str(msg.cmd, 20), id: str(msg.id, 40), pid: num(msg.pid), name: str(msg.name, 80),
          action: str(msg.action, 20), value: num(msg.value), on: !!msg.on, text: str(msg.text, 100000),
        };
        for (const a of agents) this.send(a, cmd);
        break;
      }
      case "refresh":
        this.send(ws, await this.snapshot((ws.deserializeAttachment() || {}).me || ""));
        this.toAgents({ type: "refresh" });
        break;
      case "remove-pc": {
        // Disconnect a PC and keep it out until the owner allows it again.
        const pc = String(msg.pc || "");
        if (!PC_NAME_RE.test(pc)) return;
        const blocked = await this.blocked();
        if (!blocked.includes(pc)) blocked.push(pc);
        await this.ctx.storage.put("blocked", blocked.slice(-200));
        await this.ctx.storage.delete("pc:" + pc);
        for (const a of this.ctx.getWebSockets("agent:" + pc)) { try { a.close(4003, "removed by owner"); } catch {} }
        this.broadcast({ type: "pc-removed", pc, blocked });
        break;
      }
      case "allow-pc": {
        const blocked = (await this.blocked()).filter((x) => x !== msg.pc);
        await this.ctx.storage.put("blocked", blocked);
        this.broadcast({ type: "blocked", blocked });
        break;
      }
      case "clear-notifs":
        await this.ctx.storage.put("notifs", []);
        this.broadcast({ type: "notifs-cleared" });
        break;
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(1000, "bye"); } catch {}
    this.onGone(ws);
  }

  async webSocketError(ws) {
    this.onGone(ws);
  }

  onGone(ws) {
    const me = ws.deserializeAttachment() || {};
    if (me.role === "agent") {
      const still = this.ctx.getWebSockets("agent:" + me.pc).filter((s) => s !== ws);
      if (!still.length) this.broadcast({ type: "pc", pc: me.pc, online: false });
    } else if (me.role === "ui") {
      if (!this.uis().filter((s) => s !== ws).length) this.toAgents({ type: "watch", on: false });
    }
  }

  async blocked() { return (await this.ctx.storage.get("blocked")) || []; }

  async snapshot(me) {
    const pcs = [];
    const seen = new Set();
    for (const ws of this.ctx.getWebSockets("agent")) {
      const { pc } = ws.deserializeAttachment() || {};
      if (!pc || seen.has(pc)) continue;
      seen.add(pc);
      pcs.push({ pc, online: true, info: (await this.ctx.storage.get("pc:" + pc)) || {} });
    }
    return { type: "snapshot", me, pcs, blocked: await this.blocked(), notifs: (await this.ctx.storage.get("notifs")) || [] };
  }

  uis() { return this.ctx.getWebSockets("ui"); }
  broadcast(obj) { const s = JSON.stringify(obj); for (const ws of this.uis()) { try { ws.send(s); } catch {} } }
  toAgents(obj) { const s = JSON.stringify(obj); for (const ws of this.ctx.getWebSockets("agent")) { try { ws.send(s); } catch {} } }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
}

// ---------- helpers ----------

function str(v, max) { return typeof v === "string" ? v.slice(0, max) : ""; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function sanitizeInfo(info) {
  info = info && typeof info === "object" ? info : {};
  const list = Array.isArray(info.actions) ? info.actions : info.actions ? [info.actions] : [];
  const actions = list.slice(0, 40).map((a) => ({ id: str(a && a.id, 40), label: str(a && a.label, 40) })).filter((a) => a.id);
  const caps = info.caps && typeof info.caps === "object" ? info.caps : {};
  return {
    host: str(info.host, 80), os: str(info.os, 80), user: str(info.user, 80), ip: str(info.ip, 45),
    power: !!info.power, caps: { media: !!caps.media, audio: !!caps.audio, clip: !!caps.clip }, actions,
  };
}

let jwks = { keys: null, at: 0 };
async function accessKeys(team, force = false) {
  if (!force && jwks.keys && Date.now() - jwks.at < 3600_000) return jwks.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error("certs fetch failed");
  jwks = { keys: (await r.json()).keys || [], at: Date.now() };
  return jwks.keys;
}

function b64url(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

// Returns the token's claims (including the user's email) when valid, otherwise null.
async function verifyAccessJwt(req, env) {
  try {
    const token = req.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) return null;
    const [h, p, s] = token.split(".");
    if (!h || !p || !s) return null;
    const dec = new TextDecoder();
    const header = JSON.parse(dec.decode(b64url(h)));
    const payload = JSON.parse(dec.decode(b64url(p)));

    let keys = await accessKeys(env.ACCESS_TEAM_DOMAIN);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) { keys = await accessKeys(env.ACCESS_TEAM_DOMAIN, true); jwk = keys.find((k) => k.kid === header.kid); }
    if (!jwk) return null;

    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(h + "." + p));
    if (!ok) return null;

    const now = Date.now() / 1000;
    if (typeof payload.exp !== "number" || payload.exp < now) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD)) return null;
    if (payload.iss && payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
    return payload;
  } catch {
    return null;
  }
}
