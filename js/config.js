// Configuration publique (ces valeurs peuvent être publiques : la sécurité repose sur les règles RLS de Supabase).
// Laisser SUPABASE_URL vide = mode démo (données fictives dans le navigateur).
window.APP_CONFIG = {
  SUPABASE_URL: 'https://rrhuyowuvglvevbeqnme.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_IIVneOZOgZT9XpWFPCbbhw_FfxVJ1OG',   // clé publique (Project Settings > API)
  VAPID_PUBLIC_KEY: 'BFebMC2sF_4DfcAUW0tVuawbffoJ3IVcIh35slQyAL3pnY27YlTGvlghj3pEU27PqrPRfMB8PXw9s0bSZ5Bvm1E',    // clé publique pour les notifications push (voir README)
};
