const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" }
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
function jamendoUrl(path, env) {
  if (!env.JAMENDO_CLIENT_ID) throw new Error("JAMENDO_CLIENT_ID is missing");
  const u = new URL("https://api.jamendo.com/v3.0/" + path);
  u.searchParams.set("client_id", env.JAMENDO_CLIENT_ID);
  u.searchParams.set("format", "json");
  return u;
}
async function jamendo(path, env) {
  return getJson(jamendoUrl(path, env).toString());
}
function jamendoTrack(t) {
  return {
    id: "jamendo:" + t.id, provider_id: String(t.id), provider: "Jamendo",
    title: t.name || "Без названия", artist_name: t.artist_name || "Неизвестный исполнитель",
    user: { name: t.artist_name || "Неизвестный исполнитель" },
    duration: Number(t.duration || 0), genre: t.musicinfo?.tags?.genres?.[0] || "Музыка",
    artwork: t.album_image || t.image || "", cover: t.album_image || t.image || "",
    audio: t.audio || "", license_ccurl: t.license_ccurl || "", shareurl: t.shareurl || ""
  };
}
async function searchAudius(q, limit, env) {
  try { const r = await audius("/tracks/search?query=" + encodeURIComponent(q) + "&limit=" + limit + "&sort_method=relevant", env); return r.data || []; }
  catch (e) { return []; }
}
async function searchJamendo(q, limit, env) {
  try {
    const r = await jamendo("tracks/?search=" + encodeURIComponent(q) + "&limit=" + limit + "&audioformat=mp32&include=licenses", env);
    return (r.results || []).filter(t => t.audio).map(jamendoTrack);
  } catch (e) { return []; }
}
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const p = url.pathname.replace(/\\/+$/, "") || "/";
    try {
      if (p === "/" || p === "/api/health") return json({ success: true, status: "online", providers: ["Audius", "Jamendo"] });
      if (p === "/api/search") {
        const q = (url.searchParams.get("q") || "").trim();
        const limit = clamp(url.searchParams.get("limit"), 1, 50);
        if (!q) return json({ data: [] });
        const [a, j] = await Promise.all([searchAudius(q, limit, env), searchJamendo(q, limit, env)]);
        return json({ data: [...a, ...j], sources: { audius: a.length, jamendo: j.length } });
      }
      if (p === "/api/trending") {
        const limit = clamp(url.searchParams.get("limit"), 1, 50);
        const [a, j] = await Promise.all([
          audius("/tracks/trending?limit=" + limit + "&time=" + encodeURIComponent(url.searchParams.get("time") || "week"), env).then(x => x.data || []).catch(() => []),
          jamendo("tracks/?order=popularity_total&limit=" + limit + "&audioformat=mp32&include=licenses", env).then(x => (x.results || []).filter(t => t.audio).map(jamendoTrack)).catch(() => [])
        ]);
        return json({ data: [...a, ...j], sources: { audius: a.length, jamendo: j.length } });
      }
      if (p === "/api/underground") {
        const limit = clamp(url.searchParams.get("limit"), 1, 50);
        const r = await audius("/tracks/trending/underground?limit=" + limit, env);
        return json(r);
      }
      if (p.startsWith("/api/stream/")) {
        const parts = p.slice("/api/stream/".length).split("/");
        const provider = parts.length > 1 ? parts[0] : "Audius";
        const id = decodeURIComponent(parts.length > 1 ? parts.slice(1).join("/") : parts[0]);
        let target;
        if (provider.toLowerCase() === "jamendo") {
          const r = await jamendo("tracks/?id=" + encodeURIComponent(id) + "&audioformat=mp32", env);
          target = r.results?.[0]?.audio;
          if (!target) return json({ error: "Jamendo stream unavailable" }, 404);
        } else {
          target = "https://api.audius.co/v1/tracks/" + encodeURIComponent(id) + "/stream";
          const upstream = await fetch(target, { headers: audiusHeaders(env), redirect: "follow" });
          if (!upstream.ok) return json({ error: "Audius stream unavailable" }, upstream.status);
          const h = new Headers(CORS);
          h.set("Content-Type", upstream.headers.get("Content-Type") || "audio/mpeg");
          h.set("Cache-Control", "no-store");
          h.set("Accept-Ranges", upstream.headers.get("Accept-Ranges") || "bytes");
          return new Response(upstream.body, { status: upstream.status, headers: h });
        }
        const audio = await fetch(target, { redirect: "follow" });
        if (!audio.ok) return json({ error: "Jamendo stream unavailable" }, audio.status);
        const h = new Headers(CORS);
        h.set("Content-Type", audio.headers.get("Content-Type") || "audio/mpeg");
        h.set("Cache-Control", "no-store");
        return new Response(audio.body, { status: audio.status, headers: h });
      }
      if (p.startsWith("/api/track/")) {
        const id = decodeURIComponent(p.slice("/api/track/".length));
        if (id.startsWith("jamendo:")) {
          const r = await jamendo("tracks/?id=" + encodeURIComponent(id.slice(8)) + "&include=licenses", env);
          return json({ data: (r.results || []).map(jamendoTrack) });
        }
        return json(await audius("/tracks/" + encodeURIComponent(id), env));
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: e.message || "Internal error" }, 500);
    }
  }
};