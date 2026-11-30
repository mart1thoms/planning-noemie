import { ymd, addDays, atMin, windowsFor, toMin, minOf } from './util.js';

const cfg = window.APP_CONFIG || {};
export const isDemo = !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY;
export const createApi = () => (isDemo ? demoApi() : supaApi());

const fail = (e) => { if (e) throw new Error(e.message || String(e)); };

/* ======================================================================
   Mode réel : Supabase
   ====================================================================== */
async function supaApi() {
  const hashType = new URLSearchParams(location.hash.slice(1)).get('type');
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm');
  const sb = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  const q = async (p) => { const { data, error } = await p; fail(error); return data; };
  let uid = null;

  return {
    demo: false,
    needsPassword: hashType === 'invite' || hashType === 'recovery',
    icalUrl: (p) => `${cfg.SUPABASE_URL}/functions/v1/ical/${p.ical_token}.ics`,
    onAuth: (cb) => sb.auth.onAuthStateChange((ev) => cb(ev)),
    async getSession() { const { data } = await sb.auth.getSession(); uid = data.session?.user.id ?? null; return !!data.session; },
    async signIn(email, password) { const { error } = await sb.auth.signInWithPassword({ email, password }); fail(error); await this.getSession(); },
    async signOut() { await sb.auth.signOut(); uid = null; },
    async resetPassword(email) { fail((await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname })).error); },
    async updatePassword(pw) { fail((await sb.auth.updateUser({ password: pw })).error); },
    getProfile: () => q(sb.from('profiles').select('*').eq('id', uid).single()),
    listProfiles: () => q(sb.from('profiles').select('*').order('full_name')),
    updateProfile: (id, patch) => q(sb.from('profiles').update(patch).eq('id', id)),
    setMyAddress: (addr) => q(sb.rpc('set_my_address', { addr })),
    async getSettings() { const rows = await q(sb.from('settings').select('*')); return Object.fromEntries(rows.map((r) => [r.key, r.value])); },
    setSetting: (key, value) => q(sb.from('settings').upsert({ key, value })),
    async setEmail(id, email) {
      const { data, error } = await sb.functions.invoke('set-email', { body: { id, email } });
      if (error) { let m = error.message; try { m = (await error.context.json()).error || m; } catch {} throw new Error(m); }
      if (data?.error) throw new Error(data.error);
    },
    async invite(email, full_name) {
      const { data, error } = await sb.functions.invoke('invite', { body: { email, full_name } });
      if (error) { let m = error.message; try { m = (await error.context.json()).error || m; } catch {} throw new Error(m); }
      if (data?.error) throw new Error(data.error);
      return data;
    },
    async gcalStart() {
      const { data, error } = await sb.functions.invoke('gcal', { body: { action: 'start' } });
      if (error) { let m = error.message; try { m = (await error.context.json()).error || m; } catch {} throw new Error(m); }
      if (data?.error) throw new Error(data.error);
      return data.url;
    },
    async gcalDisconnect() {
      const { data, error } = await sb.functions.invoke('gcal', { body: { action: 'disconnect' } });
      if (error) throw new Error(error.message);
      if (data?.error) throw new Error(data.error);
    },
    listRules: () => q(sb.from('availability_rules').select('*').order('weekday').order('start_time')),
    addRule: (r) => q(sb.from('availability_rules').insert(r)),
    delRule: (id) => q(sb.from('availability_rules').delete().eq('id', id)),
    listExceptions: () => q(sb.from('availability_exceptions').select('*').gte('day', ymd(addDays(new Date(), -1))).order('day')),
    addException: (x) => q(sb.from('availability_exceptions').insert(x)),
    delException: (id) => q(sb.from('availability_exceptions').delete().eq('id', id)),
    async listBookings(from, to) {
      const rows = await q(sb.from('bookings').select('*, profiles(full_name,color,emoji)')
        .gte('end_at', from.toISOString()).lt('start_at', to.toISOString()).order('start_at'));
      return rows.map((b) => ({ ...b, name: b.profiles?.full_name, color: b.profiles?.color, pemoji: b.profiles?.emoji || '' }));
    },
    listBusy: (from, to) => q(sb.rpc('busy_slots', { from_ts: from.toISOString(), to_ts: to.toISOString() })),
    createBooking: (b) => q(sb.from('bookings').insert(b)),
    setStatus: (id, status) => q(sb.from('bookings').update({ status }).eq('id', id)),
    async savePush(sub) {
      await q(sb.from('push_subscriptions').upsert({ user_id: uid, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth }, { onConflict: 'endpoint' }));
    },
    subscribe(cb) {
      sb.channel('live').on('postgres_changes', { event: '*', schema: 'public' }, cb).subscribe();
    },
  };
}

/* ======================================================================
   Mode démo : tout est stocké dans le navigateur (localStorage)
   ====================================================================== */
function demoApi() {
  const KEY = 'planning-demo-db-v1';
  const COLORS = ['#3f51b5', '#039be5', '#7986cb', '#33b679', '#e67c73', '#8e24aa', '#f4511e', '#0b8043'];
  let n = 1000;
  const at = (dayOffset, h, m = 0) => atMin(addDays(new Date(), dayOffset), h * 60 + m).toISOString();
  const seed = () => ({
    profiles: [
      { id: 'noemie', full_name: 'Noémie', email: 'noemie@exemple.fr', role: 'admin', color: COLORS[0], emoji: '🌟', address: '', ical_token: 'demo' },
      { id: 'moi', full_name: 'Moi (admin)', email: 'moi@exemple.fr', role: 'admin', color: COLORS[4], emoji: '🧑‍💻', ical_token: 'demo2' },
      { id: 'lea', full_name: 'Léa', email: 'lea@exemple.fr', role: 'friend', color: COLORS[1], emoji: '🦊', address: '12 Rue Nationale 59800 Lille', ical_token: 'demo3' },
      { id: 'hugo', full_name: 'Hugo', email: 'hugo@exemple.fr', role: 'friend', color: COLORS[2], emoji: '🐻', ical_token: 'demo4' },
      { id: 'camille', full_name: 'Camille', email: 'camille@exemple.fr', role: 'friend', color: COLORS[3], emoji: '🌸', ical_token: 'demo5' },
    ],
    rules: [[1, '14:00', '18:00'], [2, '10:00', '12:00'], [2, '14:00', '19:00'], [3, '09:00', '13:00'], [4, '14:00', '18:00'], [6, '10:00', '16:00']]
      .map(([weekday, start_time, end_time], i) => ({ id: i + 1, weekday, start_time, end_time })),
    settings: { noemie_address: '1 Place du Général de Gaulle 59000 Lille' },
    exc: [
      { id: 1, day: ymd(addDays(new Date(), 9)), kind: 'closed', start_time: null, end_time: null, note: 'Week-end en famille' },
      { id: 2, day: ymd(addDays(new Date(), 5)), kind: 'open', start_time: '10:00', end_time: '13:00', note: 'Dispo en plus' },
    ],
    bookings: [
      { id: 'b1', user_id: 'lea', kind: 'booking', title: 'Café + point projet', emoji: '☕', note: '', start_at: at(1, 14), end_at: at(1, 15), status: 'confirmed' },
      { id: 'b2', user_id: 'hugo', kind: 'booking', title: 'Aide déménagement', note: 'Je peux apporter des cartons', start_at: at(2, 15), end_at: at(2, 17), status: 'pending' },
      { id: 'b3', user_id: 'camille', kind: 'booking', title: 'Séance photo', emoji: '📸', note: '', start_at: at(3, 10), end_at: at(3, 12), status: 'confirmed' },
      { id: 'b4', user_id: 'noemie', kind: 'block', title: 'Rdv médecin', note: '', start_at: at(2, 10), end_at: at(2, 11), status: 'confirmed' },
      { id: 'b5', user_id: 'lea', kind: 'booking', title: 'Ciné', note: '', start_at: at(8, 14), end_at: at(8, 16), status: 'pending' },
      { id: 'b6', user_id: 'hugo', kind: 'booking', title: 'Révisions', note: '', start_at: at(6, 10), end_at: at(6, 13), status: 'confirmed' },
    ],
  });
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || seed(); } catch { return seed(); } };
  const save = (db) => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch {} };
  const me = () => localStorage.getItem('planning-demo-user');
  const prof = (db, id) => db.profiles.find((p) => p.id === id);
  const active = (b) => ['pending', 'confirmed'].includes(b.status);
  /** Même règle que la base : l'adresse de « Chez Noémie » / « Chez le pote » n'apparaît qu'une fois confirmé. */
  const resolveLoc = (db, b) => {
    if (b.place_kind === 'noemie') b.location = b.status === 'confirmed' ? (db.settings || {}).noemie_address || null : null;
    else if (b.place_kind === 'friend') b.location = b.status === 'confirmed' ? prof(db, b.user_id)?.address || null : null;
  };
  const overlap = (db, b, ignore) => db.bookings.some((o) => o.id !== ignore && active(o) && o.start_at < b.end_at && o.end_at > b.start_at);
  const bc = new BroadcastChannel('planning-demo');

  return {
    demo: true,
    needsPassword: false,
    icalUrl: () => null,
    onAuth: () => {},
    async getSession() { return !!me(); },
    async signIn(id) { localStorage.setItem('planning-demo-user', id); },
    async signOut() { localStorage.removeItem('planning-demo-user'); },
    async resetPassword() {},
    async updatePassword() {},
    async getProfile() { return prof(load(), me()); },
    async listProfiles() { return load().profiles; },
    async updateProfile(id, patch) { const db = load(); Object.assign(prof(db, id), patch); save(db); },
    async setMyAddress(addr) { const db = load(); prof(db, me()).address = addr; save(db); },
    async getSettings() { return load().settings || {}; },
    async setSetting(key, value) { const db = load(); db.settings = { ...(db.settings || {}), [key]: value }; save(db); },
    async setEmail(id, email) { const db = load(); prof(db, id).email = email; save(db); },
    async invite(email, full_name) {
      const db = load();
      db.profiles.push({ id: 'u' + n++ + Date.now(), full_name: full_name || email.split('@')[0], email, role: 'friend', color: COLORS[db.profiles.length % COLORS.length], ical_token: 't' + Date.now() });
      save(db);
    },
    async gcalStart() { throw new Error('Google Agenda n’est pas disponible en mode démo.'); },
    async gcalDisconnect() {},
    async listRules() { return load().rules; },
    async addRule(r) { const db = load(); db.rules.push({ ...r, id: n++ + Date.now() }); save(db); },
    async delRule(id) { const db = load(); db.rules = db.rules.filter((r) => r.id !== id); save(db); },
    async listExceptions() { return load().exc.sort((a, b) => a.day.localeCompare(b.day)); },
    async addException(x) { const db = load(); db.exc.push({ start_time: null, end_time: null, note: '', ...x, id: n++ + Date.now() }); save(db); },
    async delException(id) { const db = load(); db.exc = db.exc.filter((x) => x.id !== id); save(db); },
    async listBookings(from, to) {
      const db = load(), admin = prof(db, me())?.role === 'admin';
      return db.bookings
        .filter((b) => (admin || b.user_id === me()) && b.end_at >= from.toISOString() && b.start_at < to.toISOString())
        .map((b) => ({ ...b, name: prof(db, b.user_id)?.full_name, color: prof(db, b.user_id)?.color, pemoji: prof(db, b.user_id)?.emoji || '' }))
        .sort((a, b) => a.start_at.localeCompare(b.start_at));
    },
    async listBusy() { return load().bookings.filter(active).map(({ id, start_at, end_at }) => ({ id, start_at, end_at })); },
    async createBooking(b) {
      const db = load();
      if (overlap(db, b)) throw new Error('Ce créneau est déjà pris.');
      const d = new Date(b.start_at);
      if (prof(db, me()).role !== 'admin') {
        const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        const s = minOf(d), e = Math.round((new Date(b.end_at) - day) / 6e4);
        const ok = (dd, a, z) => windowsFor(dd, db.rules, db.exc).some(([ws, we]) => ws <= a && (we >= 1439 ? 1440 : we) >= z);
        if (e - s > 1440 || !(ok(day, s, Math.min(e, 1440)) && (e <= 1440 || ok(addDays(day, 1), 0, e - 1440)))) throw new Error('Ce créneau est en dehors des disponibilités.');
      }
      const nb = { ...b, id: 'b' + n++ + Date.now() }; resolveLoc(db, nb); db.bookings.push(nb);
      save(db); bc.postMessage('x');
    },
    async setStatus(id, status) { const db = load(); const bk = db.bookings.find((b) => b.id === id); bk.status = status; resolveLoc(db, bk); save(db); bc.postMessage('x'); },
    async savePush() {},
    subscribe(cb) { bc.onmessage = cb; },
    reset() { localStorage.removeItem(KEY); },
  };
}
