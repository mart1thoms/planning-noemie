// Synchronisation Google Agenda (OAuth côté serveur : le jeton Google ne passe jamais par le site).
// Déployer avec :  supabase functions deploy gcal --no-verify-jwt
// Secrets : GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GCAL_STATE_SECRET, WEBHOOK_SECRET, SITE_URL
//
// Routes
//   POST  { action: "start" }       (JWT utilisateur)  -> { url } vers la page d'autorisation Google
//   POST  { action: "disconnect" }  (JWT utilisateur)  -> supprime la connexion
//   GET   /callback?code&state      (retour de Google) -> enregistre le jeton puis redirige vers le site
//   POST  { action: "sync", type, record, old_record }  (webhook de la base, en-tête x-webhook-secret)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const sb = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SITE = (Deno.env.get("SITE_URL") ?? "").replace(/\/$/, "");
const CID = Deno.env.get("GOOGLE_CLIENT_ID") ?? "";
const CSECRET = Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "";
const STATE_SECRET = Deno.env.get("GCAL_STATE_SECRET") ?? "";
const REDIRECT = `${URL_}/functions/v1/gcal/callback`;
const SCOPE = "https://www.googleapis.com/auth/calendar.events";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const back = (q: string) => new Response(null, { status: 302, headers: { Location: `${SITE}/?${q}` } });

/* ---------- état signé (anti-CSRF) ---------- */
const enc = new TextEncoder();
const b64u = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(STATE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function makeState(uid: string) {
  const body = `${uid}.${Date.now() + 15 * 60_000}`;
  return `${body}.${await hmac(body)}`;
}
async function readState(state: string): Promise<string | null> {
  const [uid, exp, sig] = state.split(".");
  if (!uid || !exp || !sig || Number(exp) < Date.now()) return null;
  return (await hmac(`${uid}.${exp}`)) === sig ? uid : null;
}

/* ---------- jetons Google ---------- */
async function tokenRequest(params: Record<string, string>) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CID, client_secret: CSECRET, ...params }),
  });
  return { ok: r.ok, data: await r.json() };
}
async function disconnect(uid: string) {
  await sb.from("google_connections").delete().eq("user_id", uid);
  await sb.from("profiles").update({ google_connected: false }).eq("id", uid);
}
async function accessToken(uid: string): Promise<string | null> {
  const { data: c } = await sb.from("google_connections").select("refresh_token").eq("user_id", uid).maybeSingle();
  if (!c) return null;
  const { ok, data } = await tokenRequest({ grant_type: "refresh_token", refresh_token: c.refresh_token });
  if (ok) return data.access_token;
  if (data.error === "invalid_grant") await disconnect(uid); // accès révoqué ou expiré (mode test Google : 7 jours)
  return null;
}

/* ---------- événements ---------- */
const evId = (bookingId: string) => bookingId.replace(/-/g, ""); // hex : accepté par Google (a-v, 0-9)
const API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

type Booking = { id: string; user_id: string; kind: string; title: string | null; note: string | null; emoji: string | null; place_kind: string | null; location: string | null; start_at: string; end_at: string; status: string };
type Prof = { id: string; role: string; full_name: string };
type Owner = { full_name: string; emoji: string | null; color: string | null };

// Les 11 couleurs d'événement de Google Agenda (seules autorisées par l'API) : id -> teinte
const GCOLORS: [string, string][] = [["1", "#7986cb"], ["2", "#33b679"], ["3", "#8e24aa"], ["4", "#e67c73"], ["5", "#f6bf26"], ["6", "#f4511e"], ["7", "#039be5"], ["8", "#616161"], ["9", "#3f51b5"], ["10", "#0b8043"], ["11", "#d50000"]];
function colorIdFor(hex: string | null): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return "7";
  const v = parseInt(m[1], 16), r = v >> 16, g = (v >> 8) & 255, b = v & 255;
  let best = "7", d = Infinity;
  for (const [id, h] of GCOLORS) {
    const x = parseInt(h.slice(1), 16), dist = (r - (x >> 16)) ** 2 + (g - ((x >> 8) & 255)) ** 2 + (b - (x & 255)) ** 2;
    if (dist < d) { d = dist; best = id; }
  }
  return best;
}

const html = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mapsUrl = (q: string) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
const placeLabel = (b: Booking, owner: Owner, forAdmin: boolean) =>
  b.place_kind === "noemie" ? "Chez Noémie" : b.place_kind === "friend" ? (forAdmin ? `Chez ${owner.full_name}` : "Chez moi") : b.place_kind === "custom" ? "Adresse" : "";

/** Titre, description (HTML : liens cliquables), lieu et couleur de l'événement Google. */
function eventBody(b: Booking, owner: Owner, forAdmin: boolean) {
  const pending = b.status === "pending";
  const pe = owner.emoji ? `${owner.emoji} ` : "";
  const be = b.emoji ? `${b.emoji} ` : "";
  const title = b.title || (b.kind === "block" ? "Indisponible" : "RDV");
  const label = b.kind === "block" ? `⛔ ${title}`
    : forAdmin ? `${pe}${owner.full_name} · ${be}${title}`
    : `${be || "📅 "}${title} avec Noémie`;
  const lines: string[] = [];
  if (b.kind !== "block") lines.push(`👤 ${html(forAdmin ? owner.full_name : "Noémie")}`);
  lines.push(pending ? "⏳ En attente de validation" : b.kind === "block" ? "⛔ Indisponible" : "✅ Confirmé");
  const place = b.kind === "block" ? "" : placeLabel(b, owner, forAdmin);
  if (place) lines.push(b.location ? `📍 <b>${html(place)}</b> : <a href="${mapsUrl(b.location)}">${html(b.location)}</a>` : `📍 <b>${html(place)}</b>`);
  if (b.note) lines.push(`📝 ${html(b.note)}`);
  if (SITE) lines.push(`🔗 <a href="${SITE}/">Ouvrir le planning</a>`);
  return {
    summary: (pending ? "⏳ " : "") + label,
    description: lines.join("<br>"),
    ...(b.location && b.kind !== "block" ? { location: b.location } : {}),
    start: { dateTime: b.start_at, timeZone: "Europe/Paris" },
    end: { dateTime: b.end_at, timeZone: "Europe/Paris" },
    status: pending ? "tentative" : "confirmed",
    colorId: b.kind === "block" ? "8" : colorIdFor(owner.color), // couleur de la personne ; gris = indispo (un RDV en attente se reconnaît à « ⏳ »)
    reminders: { useDefault: true },
  };
}
async function gfetch(token: string, url: string, init: RequestInit = {}) {
  return await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
}
type Result = { action: string; status: number; error?: string };
async function check(action: string, r: Response): Promise<Result> {
  if (r.ok || r.status === 404 || r.status === 410) return { action, status: r.status };
  const error = (await r.text()).slice(0, 400);
  console.error("gcal", action, r.status, error);
  return { action, status: r.status, error };
}
async function upsert(token: string, b: Booking, body: ReturnType<typeof eventBody>): Promise<Result> {
  const id = evId(b.id);
  const r = await gfetch(token, API, { method: "POST", body: JSON.stringify({ id, ...body }) });
  if (r.status === 409) return check("update", await gfetch(token, `${API}/${id}`, { method: "PATCH", body: JSON.stringify(body) }));
  return check("create", r);
}
async function remove(token: string, b: Booking): Promise<Result> {
  return check("delete", await gfetch(token, `${API}/${evId(b.id)}`, { method: "DELETE" }));
}

/** Qui doit voir ce RDV dans son agenda ? Les admins (tout) + la personne concernée (RDV confirmé seulement). */
async function syncBooking(b: Booking): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const { data: profs } = await sb.from("profiles").select("id, role, full_name").eq("google_connected", true);
  const { data: owner } = await sb.from("profiles").select("full_name, emoji, color").eq("id", b.user_id).single();
  const active = b.status === "pending" || b.status === "confirmed";
  for (const p of (profs ?? []) as Prof[]) {
    const isAdmin = p.role === "admin";
    const isOwner = p.id === b.user_id;
    if (!isAdmin && !isOwner) continue;
    const token = await accessToken(p.id);
    if (!token) { out.push({ user: p.full_name, action: "token", status: 0, error: "jeton Google invalide ou révoqué" }); continue; }
    const visible = active && (isAdmin || (b.status === "confirmed" && b.kind === "booking"));
    const res = visible ? await upsert(token, b, eventBody(b, owner ?? { full_name: "", emoji: null, color: null }, isAdmin)) : await remove(token, b);
    out.push({ user: p.full_name, ...res });
  }
  return out;
}

/** À la connexion : on envoie les RDV à venir déjà existants. */
async function backfill(uid: string, role: string) {
  const token = await accessToken(uid);
  if (!token) return;
  let q = sb.from("bookings").select("*, profiles(full_name, emoji, color)")
    .in("status", ["pending", "confirmed"]).gte("end_at", new Date().toISOString()).order("start_at").limit(300);
  if (role !== "admin") q = q.eq("user_id", uid).eq("status", "confirmed").eq("kind", "booking");
  const { data } = await q;
  for (const row of (data ?? []) as (Booking & { profiles: Owner })[]) {
    await upsert(token, row, eventBody(row, row.profiles ?? { full_name: "", emoji: null, color: null }, role === "admin"));
  }
}

/* ---------- serveur ---------- */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const path = new URL(req.url).pathname;

  // Retour de Google
  if (req.method === "GET" && path.endsWith("/callback")) {
    const q = new URL(req.url).searchParams;
    if (q.get("error")) return back("gcal=denied");
    const uid = await readState(q.get("state") ?? "");
    const code = q.get("code");
    if (!uid || !code) return back("gcal=error");
    const { ok, data } = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT });
    if (!ok || !data.refresh_token) return back("gcal=error");
    await sb.from("google_connections").upsert({ user_id: uid, refresh_token: data.refresh_token });
    await sb.from("profiles").update({ google_connected: true }).eq("id", uid);
    const { data: p } = await sb.from("profiles").select("role").eq("id", uid).single();
    try { await backfill(uid, p?.role ?? "friend"); } catch (e) { console.error("backfill", e); }
    return back("gcal=ok");
  }

  if (req.method !== "POST") return new Response("Méthode non autorisée", { status: 405 });
  const body = await req.json().catch(() => ({}));

  // Webhook de la base
  if (body.action === "sync") {
    if (req.headers.get("x-webhook-secret") !== Deno.env.get("WEBHOOK_SECRET")) return new Response("Interdit", { status: 403 });
    try {
      const results = body.record ? await syncBooking(body.record as Booking) : [];
      return json({ ok: true, results });
    } catch (e) { console.error("sync", e); return json({ ok: false, error: String(e) }); }
  }

  // Actions de l'utilisateur connecté
  const asUser = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: u } = await asUser.auth.getUser();
  if (!u?.user) return json({ error: "Non connecté." }, 401);

  if (body.action === "start") {
    if (!CID || !CSECRET || !STATE_SECRET) return json({ error: "Google Agenda n'est pas encore configuré côté serveur." }, 503);
    const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: CID, redirect_uri: REDIRECT, response_type: "code", scope: SCOPE,
      access_type: "offline", prompt: "consent", state: await makeState(u.user.id),
    });
    return json({ url });
  }
  if (body.action === "disconnect") {
    await disconnect(u.user.id);
    return json({ ok: true });
  }
  return json({ error: "Action inconnue." }, 400);
});
