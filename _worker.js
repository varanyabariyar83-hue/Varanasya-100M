// Cloudflare Pages "advanced mode" worker.
// Serves the static page, and handles POST /api/continue by checking the request and
// forwarding it to the Render backend. Needs two settings in Pages > Settings > Variables and Secrets:
//   BACKEND_URL  e.g. https://varanasya-100m.onrender.com   (no trailing slash)
//   API_KEY      optional. If you set one here, set the same one on Render. Leave it out for a private test.

const MAX_CHARS = 600;
const RATE_LIMIT = 8;            // requests per minute per visitor (per worker instance, see README for a stronger rule)
const hits = new Map();

function clamp(v, lo, hi, dflt) {
  v = Number(v);
  if (!Number.isFinite(v)) return dflt;
  return Math.min(hi, Math.max(lo, v));
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

function tooMany(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > RATE_LIMIT;
}

async function handleContinue(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return json({ error: "forbidden" }, 403);
  if (!env.BACKEND_URL) return json({ error: "not_configured" }, 500);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (tooMany(ip)) return json({ error: "rate_limited" }, 429);

  let body;
  try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400); }
  const text = typeof body.text === "string" ? body.text.trim().slice(0, MAX_CHARS) : "";
  if (!text) return json({ error: "empty" }, 400);

  const payload = {
    text,
    mode: body.mode === "reply" ? "reply" : "continue",
    max_new: Math.round(clamp(body.max_new, 10, 300, 70)),
    temperature: clamp(body.temperature, 0.1, 1.5, 0.8),
    top_k: Math.round(clamp(body.top_k, 0, 100, 40)),
    top_p: clamp(body.top_p, 0.5, 1, 0.95),
    rep_penalty: clamp(body.rep_penalty, 1, 1.5, 1.15),
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  let up;
  try {
    up = await fetch(env.BACKEND_URL.replace(/\/+$/, "") + "/continue", {
      method: "POST",
      headers: env.API_KEY ? { "Content-Type": "application/json", "X-Api-Key": env.API_KEY } : { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    return json({ error: "backend_unreachable" }, 502);
  }
  clearTimeout(timer);

  if (!up.ok) {
    // pass on only the error names the page understands; never leak backend details
    let err = "backend_error";
    try { const j = await up.json(); if (["warming_up", "busy", "empty"].includes(j.error)) err = j.error; } catch {}
    return json({ error: err }, up.status === 503 ? 503 : up.status === 429 ? 429 : 502);
  }
  return new Response(up.body, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/continue") return handleContinue(request, env);
    return env.ASSETS.fetch(request);
  },
};
