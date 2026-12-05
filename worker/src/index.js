// PC Panel — Cloudflare Worker + Durable Object relay
// Browser (behind Cloudflare Access)  <──ws──>  Hub DO  <──ws──>  Python agent on each PC
import { DurableObject } from "cloudflare:workers";

const PC_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const MAX_NOTIFS = 50;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // Fail closed: every request must carry a valid Cloudflare Access JWT.
    if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || env.ACCESS_AUD.startsWith("PASTE")) {
      return new Response("Access not configured: set ACCESS_TEAM_DOMAIN and ACCESS_AUD in wrangler.toml", { status: 500 });
    }
    if (!(await verifyAccessJwt(req, env))) {
      return new Response("Forbidden", { status: 403 });
    }

    if (url.pathname === "/ws/ui" || url.pathname === "/ws/agent") {
      if (req.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      const hub = env.HUB.get(env.HUB.idFromName("main"));
      const fwd = new URL(req.url);

      if (url.pathname === "/ws/agent") {
        if (!env.AGENT_TOKEN) return new Response("AGENT_TOKEN secret not set", { status: 500 });
        const auth = req.headers.get("Authorization") || "";
        if (!safeEqual(auth, "Bearer " + env.AGENT_TOKEN)) return new Response("Bad agent token", { status: 401 });
        const pc = url.searchParams.get("pc") || "";
        if (!PC_NAME_RE.test(pc)) return new Response("Bad pc name", { status: 400 });
        fwd.searchParams.set("role", "agent");
      } else {
        fwd.search = "?role=ui";
      }
      return hub.fetch(new Request(fwd, req));
    }

    return env.ASSETS.fetch(req);
  },
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keepalive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    const url = new URL(req.url);
    const role = url.searchParams.get("role");
    const [client, server] = Object.values(new WebSocketPair());

    if (role === "agent") {
      const pc = url.searchParams.get("pc");
      for (const old of this.ctx.getWebSockets("agent:" + pc)) {
        try { old.close(4000, "replaced by new connection"); } catch {}
      }
      this.ctx.acceptWebSocket(server, ["agent", "agent:" + pc]);
      server.serializeAttachment({ role: "agent", pc });
      this.send(server, { type: "watch", on: this.uis().length > 0 });
    } else {
      this.ctx.acceptWebSocket(server, ["ui"]);
      server.serializeAttachment({ role: "ui" });
      this.send(server, await this.snapshot());
      this.toAgents({ type: "watch", on: true });
    }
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
          this.broadcast({ type: "stats", pc, cpu: msg.cpu, ram: msg.ram, uptime: msg.uptime, procs: msg.procs });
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
        const cmd = { type: "cmd", cmd: msg.cmd, id: msg.id, pid: msg.pid, name: msg.name };
        for (const a of agents) this.send(a, cmd);
        break;
      }
      case "refresh":
        this.send(ws, await this.snapshot());
        this.toAgents({ type: "refresh" });
        break;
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

  async snapshot() {
    const pcs = [];
    const seen = new Set();
    for (const ws of this.ctx.getWebSockets("agent")) {
      const { pc } = ws.deserializeAttachment() || {};
      if (!pc || seen.has(pc)) continue;
      seen.add(pc);
      pcs.push({ pc, online: true, info: (await this.ctx.storage.get("pc:" + pc)) || {} });
    }
    return { type: "snapshot", pcs, notifs: (await this.ctx.storage.get("notifs")) || [] };
  }

  uis() { return this.ctx.getWebSockets("ui"); }
  broadcast(obj) { const s = JSON.stringify(obj); for (const ws of this.uis()) { try { ws.send(s); } catch {} } }
  toAgents(obj) { const s = JSON.stringify(obj); for (const ws of this.ctx.getWebSockets("agent")) { try { ws.send(s); } catch {} } }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
}

// ---------- helpers ----------

function str(v, max) { return typeof v === "string" ? v.slice(0, max) : ""; }

function sanitizeInfo(info) {
  info = info && typeof info === "object" ? info : {};
  const actions = Array.isArray(info.actions) ? info.actions.slice(0, 40).map((a) => ({
    id: str(a && a.id, 40), label: str(a && a.label, 40), icon: str(a && a.icon, 8),
  })).filter((a) => a.id) : [];
  return { host: str(info.host, 80), os: str(info.os, 80), user: str(info.user, 80), actions };
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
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

async function verifyAccessJwt(req, env) {
  try {
    const token = req.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) return false;
    const [h, p, s] = token.split(".");
    if (!h || !p || !s) return false;
    const dec = new TextDecoder();
    const header = JSON.parse(dec.decode(b64url(h)));
    const payload = JSON.parse(dec.decode(b64url(p)));

    let keys = await accessKeys(env.ACCESS_TEAM_DOMAIN);
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) { keys = await accessKeys(env.ACCESS_TEAM_DOMAIN, true); jwk = keys.find((k) => k.kid === header.kid); }
    if (!jwk) return false;

    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(h + "." + p));
    if (!ok) return false;

    const now = Date.now() / 1000;
    if (typeof payload.exp === "number" && payload.exp < now) return false;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD)) return false;
    if (payload.iss && payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return false;
    return true;
  } catch {
    return false;
  }
}
