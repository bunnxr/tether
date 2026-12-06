// Hub Durable Object: one isolated relay per owner email
import { DurableObject } from "cloudflare:workers";

export const PC_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;
const MAX_NOTIFS = 50;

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

  async webSocketClose(ws) {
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

