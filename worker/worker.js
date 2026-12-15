const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const clamp = (n, min, max) => Math.max(min, Math.min(max, Number(n) || min));
async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers: { Accept: "application/json", ...headers } });
  if (!r.ok) throw new Error("Upstream " + r.status);
  return r.json();
}
function audiusHeaders(env) {
  return env.AUDIUS_API_KEY ? { "x-api-key": env.AUDIUS_API_KEY } : {};
}
async function audius(path, env) {
  return getJson("https://api.audius.co/v1" + path, audiusHeaders(env));
}
async function searchAudius(q, limit, env) {
  try {
    const r = await audius("/tracks/search?query=" + encodeURIComponent(q) + "&limit=" + limit + "&sort_method=relevant", env);
    return r.data || [];
  } catch { return []; }
}
async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  const authDate = Number(params.get("auth_date") || 0);
  if (!receivedHash || !authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const pairs = [];
  for (const [key, value] of params.entries()) if (key !== "hash") pairs.push(key + "=" + value);
  pairs.sort();
  const dataCheckString = pairs.join("\n");
  const encoder = new TextEncoder();
  const webAppKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", webAppKey, encoder.encode(botToken));
  const secretKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", secretKey, encoder.encode(dataCheckString));
  const actualHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (actualHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < actualHash.length; i++) diff |= actualHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    return user && user.id ? user : null;
  } catch { return null; }
}
async function sendTrackToTelegram(request, env, origin) {
  if (!env.BOT_TOKEN) return json({ error: "Telegram bot is not configured. Add BOT_TOKEN as a Worker secret." }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
  if (!user) return json({ error: "Telegram authorization failed. Open the Mini App from your bot." }, 401);
  const provider = String(body.provider || "Audius");
  const providerId = String(body.providerId || "");
  const title = String(body.title || "Без названия").slice(0, 180);
  const artist = String(body.artist || "Неизвестный исполнитель").slice(0, 180);
  if (provider !== "Audius" || !/^[a-zA-Z0-9_-]{1,100}$/.test(providerId)) {
    return json({ error: "This source is not enabled for Telegram delivery yet." }, 400);
  }
  const audioUrl = origin + "/api/stream/" + encodeURIComponent(providerId);
  const telegramResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendAudio", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: user.id, audio: audioUrl, title, performer: artist })
  });
  const result = await telegramResponse.json().catch(() => ({}));
  if (!telegramResponse.ok || !result.ok) return json({ error: result.description || "Telegram could not send this audio file." }, 502);
  return json({ success: true, message_id: result.result?.message_id || null });
}
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (p === "/" || p === "/api/health") {
        return json({ success: true, status: "online", providers: ["Audius"], telegramDelivery: Boolean(env.BOT_TOKEN) });
      }
      if (p === "/api/telegram/download" && request.method === "POST") return sendTrackToTelegram(request, env, url.origin);
      if (p === "/api/search") {
        const q = (url.searchParams.get("q") || "").trim();
        const limit = clamp(url.searchParams.get("limit"), 1, 50);
        if (!q) return json({ data: [] });
        const a = await searchAudius(q, limit, env);
        return json({ data: a, sources: { audius: a.length } });
      }
      if (p === "/api/trending") {
        const limit = clamp(url.searchParams.get("limit"), 1, 50);
        const r = await audius("/tracks/trending?limit=" + limit + "&time=" + encodeURIComponent(url.searchParams.get("time") || "week"), env);
        return json({ data: r.data || [], sources: { audius: (r.data || []).length } });
      }
      if (p === "/api/underground") {
        const limit = clamp(url.searchParams.get("limit"), 1, 50);
        return json(await audius("/tracks/trending/underground?limit=" + limit, env));
      }
      if (p.startsWith("/api/stream/")) {
        const id = decodeURIComponent(p.slice("/api/stream/".length));
        const target = "https://api.audius.co/v1/tracks/" + encodeURIComponent(id) + "/stream";
        const upstream = await fetch(target, { headers: audiusHeaders(env), redirect: "follow" });
        if (!upstream.ok) return json({ error: "Audius stream unavailable" }, upstream.status);
        const h = new Headers(CORS);
        h.set("Content-Type", upstream.headers.get("Content-Type") || "audio/mpeg");
        h.set("Cache-Control", "no-store");
        h.set("Accept-Ranges", upstream.headers.get("Accept-Ranges") || "bytes");
        return new Response(upstream.body, { status: upstream.status, headers: h });
      }
      if (p.startsWith("/api/track/")) {
        const id = decodeURIComponent(p.slice("/api/track/".length));
        return json(await audius("/tracks/" + encodeURIComponent(id), env));
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: e.message || "Internal error" }, 500);
    }
  }
};
