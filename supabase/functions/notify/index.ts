// Notifications push (téléphone uniquement, pas d'email) déclenchées par un Database Webhook sur la table `bookings`
// (événements INSERT et UPDATE). Déployer avec :
//   supabase functions deploy notify --no-verify-jwt
// Secrets : WEBHOOK_SECRET, SITE_URL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT,
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import webpush from "npm:web-push@3.6.7";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SITE = Deno.env.get("SITE_URL") ?? "";

if (Deno.env.get("VAPID_PRIVATE_KEY")) {
  webpush.setVapidDetails(
    Deno.env.get("VAPID_SUBJECT") ?? "mailto:contact@example.com",
    Deno.env.get("VAPID_PUBLIC_KEY")!,
    Deno.env.get("VAPID_PRIVATE_KEY")!,
  );
}

const when = (b: { start_at: string; end_at: string }) => {
  const o = { timeZone: "Europe/Paris" } as const;
  const d = new Date(b.start_at).toLocaleDateString("fr-FR", { ...o, weekday: "long", day: "numeric", month: "long" });
  const t = (x: string) => new Date(x).toLocaleTimeString("fr-FR", { ...o, hour: "2-digit", minute: "2-digit" });
  return `${d}, ${t(b.start_at)}–${t(b.end_at)}`;
};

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

Deno.serve(async (req) => {
  if (req.headers.get("x-webhook-secret") !== Deno.env.get("WEBHOOK_SECRET")) {
    return new Response("Interdit", { status: 403 });
  }
  const { type, record: b, old_record: old } = await req.json();
  if (!b || b.kind !== "booking") return new Response("ignoré");

  const { data: owner } = await sb.from("profiles").select("full_name").eq("id", b.user_id).single();
  const { data: admins } = await sb.from("profiles").select("id").eq("role", "admin");

  if (type === "INSERT" && b.status === "pending") {
    const title = "Nouvelle demande de créneau";
    const text = `${owner?.full_name} · ${when(b)}${b.title ? ` · ${b.title}` : ""}`;
    await sendPush((admins ?? []).map((a) => a.id), title, text);
  } else if (type === "UPDATE" && old?.status === "pending" && ["confirmed", "declined"].includes(b.status)) {
    const ok = b.status === "confirmed";
    const title = ok ? "Créneau confirmé ✅" : "Créneau refusé";
    await sendPush([b.user_id], title, when(b));
  }
  return new Response("ok");
});
