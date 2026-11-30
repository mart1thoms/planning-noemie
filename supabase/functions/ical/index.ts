// Flux iCal (abonnement Apple Agenda). Déployer avec :
//   supabase functions deploy ical --no-verify-jwt
// URL : https://<projet>.supabase.co/functions/v1/ical?token=<ical_token du profil>
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const crlf = "\r\n";
const esc = (s: string) =>
  String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const stamp = (d: Date | string) =>
  new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
function fold(line: string) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 74) return line;
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (enc.encode(cur + ch).length > (out.length ? 73 : 74)) { out.push(cur); cur = ch; } else cur += ch;
  }
  out.push(cur);
  return out.join(crlf + " ");
}

const baseHeaders = {
  "Content-Type": "text/calendar; charset=utf-8",
  "Content-Disposition": 'inline; filename="planning.ics"',
  "Cache-Control": "private, max-age=0, must-revalidate",
  "Access-Control-Allow-Origin": "*",
};

Deno.serve(async (req) => {
  // iOS « sonde » l'URL avec d'autres méthodes (OPTIONS, PROPFIND…) : on ne répond au calendrier que pour GET/HEAD.
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { Allow: "GET, HEAD, OPTIONS", "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "*" } });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Méthode non autorisée", { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } });
  }
  // Le token peut être dans le chemin (…/ical/<token>.ics, recommandé pour iOS) ou en paramètre (?token=…)
  const url = new URL(req.url);
  const fromPath = url.pathname.match(/([0-9a-f-]{36})(?:\.ics)?\/?$/i)?.[1];
  const token = fromPath ?? url.searchParams.get("token") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) return new Response("Introuvable", { status: 404 });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: p } = await sb.from("profiles").select("id, role, full_name").eq("ical_token", token).maybeSingle();
  if (!p) return new Response("Introuvable", { status: 404 });

  let q = sb.from("bookings")
    .select("id, kind, title, note, emoji, place_kind, location, start_at, end_at, status, updated_at, profiles(full_name, emoji)")
    .in("status", ["pending", "confirmed"])
    .gte("end_at", new Date(Date.now() - 60 * 864e5).toISOString())
    .order("start_at");
  if (p.role !== "admin") q = q.eq("user_id", p.id);
  const { data: rows, error } = await q;
  if (error) return new Response("Erreur", { status: 500 });

  const admin = p.role === "admin";
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Planning Noemie//FR", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${esc(admin ? "Planning de Noémie" : "Mes RDV avec Noémie")}`,
    "X-WR-TIMEZONE:Europe/Paris",
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M",
  ];
  for (const b of rows ?? []) {
    const who = (b as any).profiles?.full_name ?? "";
    const pe = (b as any).profiles?.emoji ? `${(b as any).profiles.emoji} ` : "";
    const be = (b as any).emoji ? `${(b as any).emoji} ` : "";
    const pending = b.status === "pending";
    const title = b.title || (b.kind === "block" ? "Indisponible" : "RDV");
    const label = b.kind === "block" ? `⛔ ${title}` : admin ? `${pe}${who} · ${be}${title}` : `${be || "📅 "}${title} avec Noémie`;
    const summary = (pending ? "⏳ " : "") + label;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${b.id}@planning-noemie`,
      `DTSTAMP:${stamp(b.updated_at)}`,
      `LAST-MODIFIED:${stamp(b.updated_at)}`,
      `DTSTART:${stamp(b.start_at)}`,
      `DTEND:${stamp(b.end_at)}`,
      `SUMMARY:${esc(summary)}`,
      `STATUS:${pending ? "TENTATIVE" : "CONFIRMED"}`,
    );
    const place = b.kind === "block" ? "" : b.place_kind === "noemie" ? "Chez Noémie" : b.place_kind === "friend" ? (admin ? `Chez ${who}` : "Chez moi") : b.place_kind === "custom" ? "Adresse" : "";
    if (b.location && b.kind !== "block") lines.push(`LOCATION:${esc(b.location)}`);
    const desc = [place ? `📍 ${place}${b.location ? " : " + b.location : ""}` : "", b.note ? `📝 ${b.note}` : ""].filter(Boolean).join("\n");
    if (desc) lines.push(`DESCRIPTION:${esc(desc)}`);
    if (!pending) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Rappel", "TRIGGER:-PT30M", "END:VALARM");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");

  const body = lines.map(fold).join(crlf) + crlf;
  const bytes = new TextEncoder().encode(body);
  const hash = await crypto.subtle.digest("SHA-1", bytes);
  const etag = `"${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const headers = { ...baseHeaders, ETag: etag, "Content-Length": String(bytes.length) };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
  return new Response(req.method === "HEAD" ? null : bytes, { headers });
});
