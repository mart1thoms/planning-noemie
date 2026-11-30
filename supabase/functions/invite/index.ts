// Invitation d'un·e pote par Noémie (admin uniquement). Déployer avec :
//   supabase functions deploy invite
// Secret requis : SITE_URL (ex. https://planity.noemie.gala-iut-lille.fr)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const asUser = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: u } = await asUser.auth.getUser();
    if (!u?.user) return json({ error: "Non connecté." }, 401);
    const { data: me } = await asUser.from("profiles").select("role").eq("id", u.user.id).single();
    if (me?.role !== "admin") return json({ error: "Réservé aux admins." }, 403);

    const { email, full_name } = await req.json();
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Email invalide." }, 400);

    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const site = Deno.env.get("SITE_URL") ?? "";
    const { error } = await admin.auth.admin.inviteUserByEmail(email, {
      data: { full_name: full_name || email.split("@")[0] },
      redirectTo: site,
    });
    if (error) {
      // Compte déjà existant : on renvoie un lien de (ré)initialisation du mot de passe
      if (/already|registered|exists/i.test(error.message)) {
        const anon = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!);
        const r = await anon.auth.resetPasswordForEmail(email, { redirectTo: site });
        if (r.error) return json({ error: r.error.message }, 400);
        return json({ ok: true, resent: true });
      }
      return json({ error: error.message }, 400);
    }
    return json({ ok: true });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
