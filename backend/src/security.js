import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const COOKIE = "circadianrx_session";
const SESSION_MS = 12 * 3600000;
const digest = value => createHash("sha256").update(value).digest();
const hostname = host => (host || "").toLowerCase().replace(/:\d+$/, "");

/** Sliding-window limiter for one process. */
export function createLimiter(max, windowMs, now = Date.now) {
  const hits = new Map();
  return key => {
    const recent = (hits.get(key) ?? []).filter(at => now() - at < windowMs);
    const allowed = recent.length < max;
    if (allowed) recent.push(now());
    if (recent.length) hits.set(key, recent); else hits.delete(key);
    return allowed;
  };
}

/** Reject other sites. The host check stops DNS rebinding and the origin check stops forged requests. */
export function sameSiteOnly({ allowedHosts }) {
  return (request, response, next) => {
    const host = request.headers.host;
    if (!LOOPBACK.has(hostname(host)) && !allowedHosts.includes(hostname(host))) {
      return response.status(403).json({ error: "Unknown host name. Add it to ALLOWED_HOSTS." });
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      const { origin } = request.headers;
      let originHost = host;
      if (origin) { try { originHost = new URL(origin).host; } catch { originHost = null; } }
      const site = request.headers["sec-fetch-site"];
      if (originHost?.toLowerCase() !== host.toLowerCase() || (site && site !== "same-origin" && site !== "none")) {
        return response.status(403).json({ error: "Requests from other sites are not accepted." });
      }
    }
    next();
  };
}

export function securityHeaders(_request, response, next) {
  response.set({
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin"
  });
  next();
}

/** Allow the page's own inline script by hash, and only the services the page already uses. */
export function pagePolicy(html) {
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => `'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`);
  return ["default-src 'none'", `script-src 'self' ${hashes.join(" ")}`.trim(), "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob:", "font-src 'self'", "connect-src 'self' https://rxnav.nlm.nih.gov http://127.0.0.1:11434",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join("; ");
}

/** With ACCESS_TOKEN set, every API route needs a session. Without it the server accepts loopback only. */
export function createAuth({ accessToken }, now = Date.now) {
  const sessions = new Map();
  const attempts = createLimiter(10, 15 * 60000, now);
  const key = request => {
    const cookie = (request.headers.cookie ?? "").split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE + "="));
    return cookie ? digest(cookie.slice(COOKIE.length + 1)).toString("hex") : null;
  };
  const signedIn = request => !accessToken || (sessions.get(key(request)) ?? 0) > now();
  return {
    required: Boolean(accessToken), signedIn,
    guard(request, response, next) {
      if (signedIn(request)) return next();
      response.status(401).json({ error: "Enter the access token to use this server." });
    },
    signIn(request, response) {
      if (!accessToken) return response.json({ signedIn: true });
      if (!attempts(request.socket.remoteAddress)) return response.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
      const token = request.body?.token;
      if (typeof token !== "string" || !timingSafeEqual(digest(token), digest(accessToken))) return response.status(401).json({ error: "That access token is not correct." });
      for (const [id, expires] of sessions) if (expires <= now()) sessions.delete(id);
      const value = randomBytes(32).toString("base64url");
      sessions.set(digest(value).toString("hex"), now() + SESSION_MS);
      response.cookie(COOKIE, value, { httpOnly: true, sameSite: "strict", path: "/api", maxAge: SESSION_MS, secure: request.secure });
      response.json({ signedIn: true });
    },
    signOut(request, response) {
      sessions.delete(key(request));
      response.clearCookie(COOKIE, { path: "/api" }).json({ signedIn: !accessToken });
    }
  };
}
