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

Deno.serve(async (req) => {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) return new Response("Introuvable", { status: 404 });

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: p } = await sb.from("profiles").select("id, role, full_name").eq("ical_token", token).maybeSingle();
  if (!p) return new Response("Introuvable", { status: 404 });

  let q = sb.from("bookings")
    .select("id, kind, title, note, start_at, end_at, status, updated_at, profiles(full_name)")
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
    const pending = b.status === "pending";
    const label = b.kind === "block" ? (b.title || "Indisponible") : (b.title || "RDV");
    const summary = (pending ? "⏳ À valider · " : "") + (admin && b.kind !== "block" ? `${who} · ${label}` : label);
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
    if (b.note) lines.push(`DESCRIPTION:${esc(b.note)}`);
    if (!pending) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Rappel", "TRIGGER:-PT30M", "END:VALARM");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");

  return new Response(lines.map(fold).join(crlf) + crlf, {
    headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-cache" },
  });
});
