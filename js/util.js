export const $ = (s, r = document) => r.querySelector(s);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const pad = (n) => String(n).padStart(2, '0');
export const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
export const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
export const mondayOf = (d) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
export const isoDow = (d) => d.getDay() || 7;
export const hm = (min) => `${pad(Math.floor(min / 60) % 24)}:${pad(min % 60)}`;
export const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
export const minOf = (date) => date.getHours() * 60 + date.getMinutes();
export const atMin = (day, min) => { const x = new Date(day.getFullYear(), day.getMonth(), day.getDate()); x.setMinutes(min); return x; };

export const DAYS = ['', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
export const fmtDay = (d) => d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
export const fmtShort = (d) => d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
export const fmtRange = (b) => {
  const s = new Date(b.start_at), e = new Date(b.end_at);
  const next = ymd(e) !== ymd(s) && (minOf(e) > 0 || +e - +s > 864e5); // fin à minuit pile = même soirée
  return `${fmtShort(s)} · ${hm(minOf(s))}–${hm(minOf(e))}${next ? ' (lendemain)' : ''}`;
};

/** Soustrait l'intervalle [cs, ce] d'une liste de fenêtres [[s,e],…] */
export function subtract(windows, [cs, ce]) {
  return windows.flatMap(([s, e]) => {
    if (ce <= s || cs >= e) return [[s, e]];
    const out = [];
    if (cs > s) out.push([s, cs]);
    if (ce < e) out.push([ce, e]);
    return out;
  });
}

/** Fenêtres de disponibilité d'une journée (règles + exceptions), en minutes */
export function windowsFor(day, rules, exceptions) {
  const dow = isoDow(day), ds = ymd(day);
  let w = rules.filter((r) => r.weekday === dow).map((r) => [toMin(r.start_time), toMin(r.end_time)]);
  const ex = exceptions.filter((x) => x.day === ds);
  for (const x of ex.filter((x) => x.kind === 'open')) w.push([toMin(x.start_time), toMin(x.end_time)]);
  for (const x of ex.filter((x) => x.kind === 'closed')) {
    if (!x.start_time) return [];
    w = subtract(w, [toMin(x.start_time), toMin(x.end_time)]);
  }
  return w.sort((a, b) => a[0] - b[0]);
}
