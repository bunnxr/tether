// Cloudflare Access JWT verification and agent email allowlist helpers

// Emails allowed to run agents: the values of every variable/secret whose name ends in _TOKEN.
export function agentEmails(env) {
  const set = new Set();
  for (const [k, v] of Object.entries(env)) {
    if (/_TOKEN$/i.test(k) && typeof v === "string" && v.includes("@")) set.add(v.trim().toLowerCase());
  }
  return set;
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
export async function verifyAccessJwt(req, env) {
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

