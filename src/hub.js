// Hub Durable Object: one isolated relay per owner email
import { DurableObject } from "cloudflare:workers";

export const PC_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const MAX_NOTIFS = 50;
const MAX_APPROVALS = 25;

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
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
      this.send(server, { type: "discord-cfg", clientId: str(this.env && this.env.DISCORD_CLIENT_ID, 40) });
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
            ping: msg.ping == null ? null : num(msg.ping),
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
        case "discord":
          this.broadcast({ type: "discord", pc, ...sanitizeDiscord(msg) });
          break;
        case "teams":
          this.broadcast({ type: "teams", pc, ...sanitizeTeams(msg) });
          break;
        case "discord-token": {
          const tok = await exchangeDiscordToken(this.env, msg);
          this.send(ws, { type: "discord-token", ...tok });
          break;
        }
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
        case "approval": {
          const a = sanitizeApproval(pc, msg.req);
          if (!a) break;
          const list = (await this.approvals()).filter((x) => x.id !== a.id);
          list.push(a);
          await this.ctx.storage.put("approvals", list.slice(-MAX_APPROVALS));
          this.broadcast({ type: "approval", a });
          break;
        }
        case "approval-done": {
          const id = str(msg.id, 40);
          if (!id) break;
          const list = (await this.approvals()).filter((x) => x.id !== id);
          await this.ctx.storage.put("approvals", list);
          this.broadcast({ type: "approval-done", pc, id });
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
        if (cmd.cmd === "approve" && cmd.id) {
          const list = (await this.approvals()).filter((x) => x.id !== cmd.id);
          await this.ctx.storage.put("approvals", list);
          this.broadcast({ type: "approval-done", pc: msg.pc, id: cmd.id });
        }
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

  async webSocketClose(ws) {
    try { ws.close(1000, "bye"); } catch {}
    this.onGone(ws);
  }

  async webSocketError(ws) {
    this.onGone(ws);
  }

  async onGone(ws) {
    const me = ws.deserializeAttachment() || {};
    if (me.role === "agent") {
      const still = this.ctx.getWebSockets("agent:" + me.pc).filter((s) => s !== ws);
      if (!still.length) {
        const list = (await this.approvals()).filter((x) => x.pc !== me.pc);
        await this.ctx.storage.put("approvals", list);
        this.broadcast({ type: "pc", pc: me.pc, online: false });
      }
    } else if (me.role === "ui") {
      if (!this.uis().filter((s) => s !== ws).length) this.toAgents({ type: "watch", on: false });
    }
  }

  async blocked() { return (await this.ctx.storage.get("blocked")) || []; }
  async approvals() {
    const now = Date.now();
    const raw = (await this.ctx.storage.get("approvals")) || [];
    return raw.filter((a) => a && a.id && a.expiresAt > now);
  }

  async snapshot(me) {
    const pcs = [];
    const seen = new Set();
    for (const ws of this.ctx.getWebSockets("agent")) {
      const { pc } = ws.deserializeAttachment() || {};
      if (!pc || seen.has(pc)) continue;
      seen.add(pc);
      pcs.push({ pc, online: true, info: (await this.ctx.storage.get("pc:" + pc)) || {} });
    }
    const approvals = (await this.approvals()).filter((a) => seen.has(a.pc));
    return { type: "snapshot", me, pcs, blocked: await this.blocked(), notifs: (await this.ctx.storage.get("notifs")) || [], approvals };
  }

  uis() { return this.ctx.getWebSockets("ui"); }
  broadcast(obj) { const s = JSON.stringify(obj); for (const ws of this.uis()) { try { ws.send(s); } catch {} } }
  toAgents(obj) { const s = JSON.stringify(obj); for (const ws of this.ctx.getWebSockets("agent")) { try { ws.send(s); } catch {} } }
  send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch {} }
}

function str(v, max) { return typeof v === "string" ? v.slice(0, max) : ""; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

function sanitizeApproval(pc, req) {
  req = req && typeof req === "object" ? req : {};
  const id = str(req.id, 40);
  if (!id) return null;
  return {
    id,
    pc,
    source: req.source === "claude" ? "claude" : "antigravity",
    tool: str(req.tool, 60) || "tool",
    summary: str(req.summary, 300),
    detail: str(req.detail, 4000),
    cwd: str(req.cwd, 200),
    session: str(req.session, 80),
    createdAt: num(req.createdAt) || Date.now(),
    expiresAt: num(req.expiresAt) || (Date.now() + 90000),
  };
}

function sanitizeInfo(info) {
  info = info && typeof info === "object" ? info : {};
  const list = Array.isArray(info.actions) ? info.actions : info.actions ? [info.actions] : [];
  const actions = list.slice(0, 40).map((a) => {
    const out = { id: str(a && a.id, 40), label: str(a && a.label, 40) };
    const kind = str(a && a.kind, 20);
    const url = str(a && a.url, 500);
    if (kind) out.kind = kind;
    if (url) out.url = url;
    return out;
  }).filter((a) => a.id);
  const caps = info.caps && typeof info.caps === "object" ? info.caps : {};
  return {
    host: str(info.host, 80), os: str(info.os, 80), user: str(info.user, 80), ip: str(info.ip, 45),
    power: !!info.power, caps: { media: !!caps.media, audio: !!caps.audio, clip: !!caps.clip, discord: !!caps.discord, teams: !!caps.teams }, actions,
  };
}

function sanitizeTeams(msg) {
  const st = msg.state === "ringing" || msg.state === "inCall" ? msg.state : "idle";
  return {
    running: !!msg.running,
    state: st,
    title: str(msg.title, 120),
    caller: str(msg.caller, 80),
    muted: !!msg.muted,
    cam: !!msg.cam,
    hand: !!msg.hand,
    sysMute: msg.sysMute == null ? null : !!msg.sysMute,
    since: num(msg.since),
  };
}

function arr(v) { return Array.isArray(v) ? v : v ? [v] : []; }

function sanitizeDiscord(msg) {
  const ch = msg.channel && typeof msg.channel === "object" ? {
    id: str(msg.channel.id, 40),
    name: str(msg.channel.name, 100),
    guild: str(msg.channel.guild, 100),
  } : null;
  const members = arr(msg.members).slice(0, 60).map((m) => ({
    id: str(m && m.id, 40),
    name: str(m && m.name, 80),
    avatar: str(m && m.avatar, 200),
    mute: !!(m && m.mute),
    deaf: !!(m && m.deaf),
    selfMute: !!(m && m.selfMute),
    selfDeaf: !!(m && m.selfDeaf),
    speaking: !!(m && m.speaking),
  })).filter((m) => m.id || m.name);
  const v = msg.voice && typeof msg.voice === "object" ? msg.voice : null;
  const devs = (list) => arr(list).slice(0, 30).map((d) => ({ id: str(d && d.id, 140), name: str(d && d.name, 100) })).filter((d) => d.id);
  const voice = v ? {
    mute: !!v.mute,
    deaf: !!v.deaf,
    inVol: num(v.inVol),
    outVol: num(v.outVol),
    mode: str(v.mode, 30),
    ns: !!v.ns,
    ec: !!v.ec,
    agc: !!v.agc,
    inId: str(v.inId, 140),
    outId: str(v.outId, 140),
    inDevs: devs(v.inDevs),
    outDevs: devs(v.outDevs),
  } : null;
  return {
    connected: !!msg.connected,
    authed: !!msg.authed,
    status: str(msg.status, 120),
    channel: ch,
    members,
    voice,
  };
}

async function exchangeDiscordToken(env, msg) {
  const clientId = env && env.DISCORD_CLIENT_ID;
  const clientSecret = env && env.DISCORD_CLIENT_SECRET;
  if (!clientId || !clientSecret) return { ok: false, error: "Discord credentials not set in Worker" };
  const body = new URLSearchParams();
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);
  if (typeof msg.refreshToken === "string" && msg.refreshToken) {
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", msg.refreshToken);
  } else if (typeof msg.code === "string" && msg.code) {
    body.set("grant_type", "authorization_code");
    body.set("code", msg.code);
    body.set("redirect_uri", typeof msg.redirectUri === "string" && msg.redirectUri ? msg.redirectUri : "http://127.0.0.1");
  } else {
    return { ok: false, error: "Missing code or refreshToken" };
  }
  try {
    const r = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const d = await r.json();
    if (!r.ok || !d.access_token) return { ok: false, error: str(d && (d.error_description || d.error), 160) || ("HTTP " + r.status) };
    return {
      ok: true,
      access_token: String(d.access_token),
      refresh_token: String(d.refresh_token || msg.refreshToken || ""),
      expires_in: num(d.expires_in),
    };
  } catch (e) {
    return { ok: false, error: str(e && e.message, 160) || "Token exchange failed" };
  }
}

