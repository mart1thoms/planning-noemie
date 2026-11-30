// Accepter / refuser une demande depuis le lien de l'email (jeton signé, valable 14 jours).
// Déployer avec :  supabase functions deploy booking-action --no-verify-jwt
// Secret : REVIEW_SECRET (le même que pour la fonction notify)
//   GET  ?t=<jeton>                        -> détails de la demande (pour la page de confirmation du site)
//   POST { t, decision: "confirmed" | "declined" } -> applique la décision (seulement si la demande est encore en attente)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SECRET = Deno.env.get("REVIEW_SECRET") ?? "";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, apikey, authorization", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const enc = new TextEncoder();
async function hmac(msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function bookingIdFrom(token: string): Promise<string | null> {
  const [id, exp, sig] = (token || "").split(".");
  if (!SECRET || !id || !exp || !sig || Number(exp) < Date.now()) return null;
  return (await hmac(`${id}.${exp}`)) === sig ? id : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  try {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const id = await bookingIdFrom(req.method === "POST" ? body.t : url.searchParams.get("t") ?? "");
    if (!id) return json({ error: "Ce lien n’est plus valable. Ouvre le planning pour répondre à la demande." }, 410);

    const { data: b } = await sb.from("bookings").select("*, profiles(full_name, emoji, address)").eq("id", id).maybeSingle();
    if (!b) return json({ error: "Cette demande n’existe plus." }, 404);

    if (req.method === "POST") {
      if (!["confirmed", "declined"].includes(body.decision)) return json({ error: "Décision invalide." }, 400);
      if (b.status !== "pending") return json({ ok: false, status: b.status, error: "Cette demande a déjà été traitée." }, 409);
      const { error } = await sb.from("bookings").update({ status: body.decision }).eq("id", id).eq("status", "pending");
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, status: body.decision });
    }

    // GET : résumé affiché sur la page de confirmation
    let place = "", address = "";
    if (b.place_kind === "noemie") { place = "Chez Noémie"; }
    else if (b.place_kind === "friend") { place = `Chez ${b.profiles?.full_name ?? ""}`; address = b.profiles?.address ?? ""; }
    else if (b.place_kind === "custom") { place = "Adresse"; address = b.location ?? ""; }
    return json({
      status: b.status, kind: b.kind, title: b.title, emoji: b.emoji, note: b.note, start_at: b.start_at, end_at: b.end_at,
      person: { name: b.profiles?.full_name ?? "", emoji: b.profiles?.emoji ?? "" }, place, address,
    });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
