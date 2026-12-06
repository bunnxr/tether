// Tether — Cloudflare Worker entry router
// Browser (behind Cloudflare Access) <──ws──> Hub DO (one per owner email) <──ws──> PowerShell agent on each PC
import { verifyAccessJwt, agentEmails } from "./auth.js";
import { Hub, PC_NAME_RE } from "./hub.js";

export { Hub };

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

    if (path === "/logout") {
      const target = env.ACCESS_TEAM_DOMAIN && url.hostname.endsWith(".workers.dev")
        ? `https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/logout`
        : "/cdn-cgi/access/logout";
      return new Response(null, {
        status: 302,
        headers: {
          Location: target,
          "Set-Cookie": "CF_Authorization=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax",
          "Cache-Control": "no-store",
        },
      });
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
