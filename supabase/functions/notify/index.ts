// Notifications déclenchées par un Database Webhook sur la table `bookings` (INSERT et UPDATE) :
//  - notification push sur téléphone (admins : nouvelle demande ; invité·e : demande acceptée/refusée)
//  - email à Noémie (admins) pour chaque NOUVELLE demande, avec boutons Accepter / Refuser
// Déployer avec :  supabase functions deploy notify --no-verify-jwt
// Secrets : WEBHOOK_SECRET, SITE_URL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT,
//           RESEND_API_KEY, MAIL_FROM (ex. « Planning de Noémie <planning@ton-domaine.fr> »), REVIEW_SECRET
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import webpush from "npm:web-push@3.6.7";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SITE = (Deno.env.get("SITE_URL") ?? "").replace(/\/$/, "");
const REVIEW_SECRET = Deno.env.get("REVIEW_SECRET") ?? "";
const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "Planning de Noémie <onboarding@resend.dev>";

if (Deno.env.get("VAPID_PRIVATE_KEY")) {
  webpush.setVapidDetails(
    Deno.env.get("VAPID_SUBJECT") ?? "mailto:contact@example.com",
    Deno.env.get("VAPID_PUBLIC_KEY")!,
    Deno.env.get("VAPID_PRIVATE_KEY")!,
  );
}

const TZ = { timeZone: "Europe/Paris" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString("fr-FR", { ...TZ, weekday: "long", day: "numeric", month: "long" });
const hour = (iso: string) => new Date(iso).toLocaleTimeString("fr-FR", { ...TZ, hour: "2-digit", minute: "2-digit" });
const when = (b: { start_at: string; end_at: string }) => `${day(b.start_at)}, ${hour(b.start_at)}–${hour(b.end_at)}`;
const dur = (b: { start_at: string; end_at: string }) => {
  const m = Math.round((+new Date(b.end_at) - +new Date(b.start_at)) / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? String(m % 60).padStart(2, "0") : ""}`;
};
const esc = (t: string) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/* ---------- jeton signé pour accepter / refuser depuis l'email (valable 14 jours) ---------- */
const enc = new TextEncoder();
async function hmac(msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(REVIEW_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function reviewToken(id: string) {
  const body = `${id}.${Date.now() + 14 * 864e5}`;
  return `${body}.${await hmac(body)}`;
}

/* ---------- push ---------- */
async function sendPush(userIds: string[], title: string, body: string) {
  if (!Deno.env.get("VAPID_PRIVATE_KEY") || !userIds.length) return;
  const { data: subs } = await sb.from("push_subscriptions").select("*").in("user_id", userIds);
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body, url: SITE }),
      );
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await sb.from("push_subscriptions").delete().eq("id", s.id);
    }
  }
}

/* ---------- email « nouvelle demande » ---------- */
type Booking = { id: string; user_id: string; title: string | null; emoji: string | null; note: string | null; place_kind: string | null; location: string | null; start_at: string; end_at: string };
type Owner = { full_name: string; emoji: string | null; address: string | null };

async function placeText(b: Booking, owner: Owner): Promise<string> {
  if (b.place_kind === "noemie") return "🏠 Chez Noémie";
  if (b.place_kind === "friend") return `🧑 Chez ${owner.full_name}${owner.address ? ` — ${owner.address}` : ""}`;
  if (b.place_kind === "custom" && b.location) return `📍 ${b.location}`;
  return "";
}

function requestEmail(b: Booking, owner: Owner, place: string, acceptUrl: string, declineUrl: string) {
  const who = `${owner.emoji ? owner.emoji + " " : ""}${owner.full_name}`;
  const what = `${b.emoji ? b.emoji + " " : ""}${b.title || "RDV"}`;
  const row = (icon: string, label: string, value: string) =>
    `<tr><td style="padding:7px 0;width:34px;font-size:20px;vertical-align:top;">${icon}</td><td style="padding:7px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#6b7aa0;vertical-align:top;">${label}<br><span style="font-size:16px;color:#10224a;font-weight:bold;">${value}</span></td></tr>`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>Nouvelle demande de créneau</title></head>
<body style="margin:0;padding:0;background-color:#eaf2ff;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#eaf2ff;">${esc(who)} demande un créneau : ${esc(when(b))}. Accepte ou refuse en un geste.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eaf2ff;"><tr><td align="center" style="padding:28px 14px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td align="center" bgcolor="#1d4ed8" style="background-color:#1d4ed8;background-image:linear-gradient(135deg,#0b1f4d 0%,#1d4ed8 65%,#3b82f6 100%);border-radius:22px 22px 0 0;padding:28px 24px 24px;">
  <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:13px;letter-spacing:2px;color:#bfdbfe;">✦ PLANNING DE NOÉMIE</p>
  <h1 style="margin:8px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:26px;line-height:1.2;color:#ffffff;">🔔 Nouvelle demande</h1>
</td></tr>
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;padding:28px 28px 8px;font-family:Arial,Helvetica,sans-serif;color:#10224a;">
  <p style="margin:0 0 16px;font-size:17px;line-height:1.5;color:#33456b;"><b style="color:#1d4ed8;">${esc(who)}</b> souhaite te voir :</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f0f7ff;border-radius:16px;"><tr><td style="padding:12px 18px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      ${row("✨", "Pour", esc(what))}
      ${row("📅", "Quand", `${esc(day(b.start_at))}<br>${esc(hour(b.start_at))} → ${esc(hour(b.end_at))} · ${esc(dur(b))}`)}
      ${place ? row("📍", "Où", esc(place.replace(/^\S+\s/, ""))) : ""}
      ${b.note ? row("💬", "Son petit mot", esc(b.note)) : ""}
    </table>
  </td></tr></table>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px;"><tr>
    <td align="center" width="50%" style="padding-right:6px;"><a href="${acceptUrl}" target="_blank" style="display:block;background-color:#16a34a;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:17px;font-weight:bold;text-decoration:none;padding:15px 8px;border-radius:14px;">✅ Accepter</a></td>
    <td align="center" width="50%" style="padding-left:6px;"><a href="${declineUrl}" target="_blank" style="display:block;background-color:#ffffff;color:#b91c1c;border:2px solid #fecaca;font-family:Arial,Helvetica,sans-serif;font-size:17px;font-weight:bold;text-decoration:none;padding:13px 8px;border-radius:14px;">Refuser</a></td>
  </tr></table>
  <p style="margin:18px 0 6px;text-align:center;font-family:Arial,Helvetica,sans-serif;font-size:14px;"><a href="${SITE}/" style="color:#2563eb;">Ouvrir le planning</a></p>
</td></tr>
<tr><td bgcolor="#ffffff" style="background-color:#ffffff;border-radius:0 0 22px 22px;padding:0 28px 24px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #dbe5f5;"><tr><td style="padding-top:16px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#8391b3;">
    Les boutons t’ouvrent une page de confirmation : rien n’est décidé avant ton dernier clic. Ces liens sont personnels et valables 14 jours : ne transfère pas cet email.
  </td></tr></table>
</td></tr></table>
</td></tr></table></body></html>`;
}

async function emailRequest(b: Booking, owner: Owner) {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) return [{ skipped: "RESEND_API_KEY manquant" }];
  const { data: admins } = await sb.from("profiles").select("email").eq("role", "admin");
  const to = [...new Set((admins ?? []).map((a) => a.email).filter(Boolean))] as string[];
  const t = await reviewToken(b.id);
  const acceptUrl = `${SITE}/?review=${encodeURIComponent(t)}&d=accept`;
  const declineUrl = `${SITE}/?review=${encodeURIComponent(t)}&d=decline`;
  const place = await placeText(b, owner);
  const html = requestEmail(b, owner, place, acceptUrl, declineUrl);
  const subject = `🔔 ${owner.emoji ? owner.emoji + " " : ""}${owner.full_name} demande un créneau · ${day(b.start_at)}, ${hour(b.start_at)}`;
  const text = `${owner.full_name} demande un créneau : ${b.title || "RDV"}\n${when(b)} (${dur(b)})\n${place ? place + "\n" : ""}${b.note ? "« " + b.note + " »\n" : ""}\nAccepter : ${acceptUrl}\nRefuser : ${declineUrl}\nPlanning : ${SITE}/`;
  const results = [];
  for (const addr of to) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: MAIL_FROM, to: [addr], subject, html, text }),
    });
    const body = (await r.text()).slice(0, 200);
    if (!r.ok) console.error("resend", r.status, body);
    results.push({ to: addr.replace(/(.).*(@.*)/, "$1***$2"), status: r.status, body });
  }
  return results;
}

Deno.serve(async (req) => {
  if (req.headers.get("x-webhook-secret") !== Deno.env.get("WEBHOOK_SECRET")) {
    return new Response("Interdit", { status: 403 });
  }
  const { type, record: b, old_record: old } = await req.json();
  if (!b || b.kind !== "booking") return new Response("ignoré");

  const { data: owner } = await sb.from("profiles").select("full_name, emoji, address").eq("id", b.user_id).single();
  const { data: admins } = await sb.from("profiles").select("id").eq("role", "admin");
  const who = owner ?? { full_name: "Quelqu’un", emoji: null, address: null };
  let mail: unknown = null;

  if (type === "INSERT" && b.status === "pending") {
    const title = "Nouvelle demande de créneau";
    const text = `${who.emoji ? who.emoji + " " : ""}${who.full_name} · ${when(b)}${b.title ? ` · ${b.title}` : ""}`;
    await sendPush((admins ?? []).map((a) => a.id), title, text);
    try { mail = await emailRequest(b, who); } catch (e) { console.error("email", e); mail = String(e); }
  } else if (type === "UPDATE" && old?.status === "pending" && ["confirmed", "declined"].includes(b.status)) {
    const ok = b.status === "confirmed";
    await sendPush([b.user_id], ok ? "Créneau confirmé ✅" : "Créneau refusé", when(b));
  }
  return new Response(JSON.stringify({ ok: true, mail }), { headers: { "Content-Type": "application/json" } });
});
