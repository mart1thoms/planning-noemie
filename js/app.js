import { createApi, isDemo } from './api.js';
import { esc, ymd, parseYmd, addDays, mondayOf, hm, toMin, minOf, atMin, windowsFor, subtract, fmtDay, fmtRange, DAYS, pad } from './util.js';

// Les couleurs sont celles de Google Agenda (seules disponibles pour les événements) : ce qu'on choisit ici est ce qu'on voit dans l'agenda.
const PALETTE = ['#039be5', '#3f51b5', '#7986cb', '#33b679', '#0b8043', '#8e24aa', '#e67c73', '#d50000', '#f4511e', '#f6bf26'];
const COLOR_NAMES = { '#039be5': 'Paon', '#3f51b5': 'Myrtille', '#7986cb': 'Lavande', '#33b679': 'Sauge', '#0b8043': 'Basilic', '#8e24aa': 'Raisin', '#e67c73': 'Flamant', '#d50000': 'Tomate', '#f4511e': 'Mandarine', '#f6bf26': 'Banane' };
const H0 = 7, H1 = 22, PX = 48; // frise horaire par défaut : 7h → 22h (48 px / heure), étendue si un RDV ou une dispo dépasse
const STATUS = { pending: 'En attente', confirmed: 'Confirmé', declined: 'Refusé', cancelled: 'Annulé' };
const isActive = (b) => b.status === 'pending' || b.status === 'confirmed';

const S = {
  api: null, profile: null, isAdmin: false, tab: 'planning', weekOffset: 0, sel: ymd(new Date()),
  rules: [], exc: [], bookings: [], busy: [], profiles: [], settings: {}, sheet: null, mustSetPw: false, loginMode: 'login',
};
const app = document.getElementById('app');
const today = () => new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());

/* ---------------------------------------------------------------- données */
async function loadAll() {
  const a = S.api, from = addDays(today(), -14), to = addDays(today(), 150);
  const [rules, exc, bookings, busy, profiles, settings] = await Promise.all([
    a.listRules(), a.listExceptions(), a.listBookings(from, to),
    S.isAdmin ? [] : a.listBusy(from, to), S.isAdmin ? a.listProfiles() : [], S.isAdmin ? a.getSettings() : {},
  ]);
  const mine = new Set(bookings.map((b) => b.id));
  Object.assign(S, { rules, exc, bookings, busy: busy.filter((b) => !mine.has(b.id)), profiles, settings });
}
let refreshing = false;
async function refresh() {
  if (!S.profile || refreshing || document.hidden) return;
  refreshing = true;
  try { await loadAll(); if (!S.sheet && !editing()) render(); } catch (e) { console.warn(e); }
  refreshing = false;
}
const editing = () => app.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);

async function enter() {
  S.profile = await S.api.getProfile();
  S.isAdmin = S.profile.role === 'admin';
  S.tab = 'planning';
  await loadAll();
  S.api.subscribe(() => refresh());
  render();
}

/* ---------------------------------------------------------------- calculs d'agenda */
const sameDay = (iso, ds) => ymd(new Date(iso)) === ds;
/** Plage d'un RDV sur la journée d (minutes depuis minuit, bornée à 0–1440) : gère les RDV qui finissent le lendemain. */
const span = (b, d) => [Math.max(0, Math.round((new Date(b.start_at) - d) / 6e4)), Math.min(1440, Math.round((new Date(b.end_at) - d) / 6e4))];
const overlapsAny = (A, B) => [...S.bookings.filter(isActive), ...S.busy].some((ev) => +new Date(ev.start_at) < +B && +new Date(ev.end_at) > +A);

function dayEvents(d) {
  const a = +d, z = +addDays(d, 1), hit = (x) => +new Date(x.start_at) < z && +new Date(x.end_at) > a;
  const mine = S.bookings.filter((b) => isActive(b) && hit(b));
  const others = S.busy.filter(hit).map((b) => ({ ...b, other: true }));
  return [...mine, ...others].sort((a, b) => a.start_at.localeCompare(b.start_at));
}
/** Heures affichées sur la frise d'un jour : 7h–22h au minimum, élargies pour contenir RDV, dispos et sélection. */
function dayBounds(d, extra = []) {
  let a = H0 * 60, z = H1 * 60;
  const grow = (s, e) => { if (e > s) { a = Math.min(a, s); z = Math.max(z, e); } };
  for (const e of dayEvents(d)) grow(...span(e, d));
  for (const [s, e] of windowsFor(d, S.rules, S.exc)) grow(s, e);
  for (const [s, e] of extra) grow(s, e);
  return [Math.floor(a / 60), Math.min(24, Math.ceil(z / 60))];
}
function freeGaps(d) {
  if (d < today()) return [];
  let g = windowsFor(d, S.rules, S.exc);
  if (ymd(d) === ymd(new Date())) { const n = new Date(); g = subtract(g, [0, Math.ceil((minOf(n) + 1) / 15) * 15]); }
  for (const e of dayEvents(d)) g = subtract(g, span(e, d));
  return g.filter(([s, e]) => e - s >= 15);
}
const totalWindow = (d) => windowsFor(d, S.rules, S.exc).reduce((t, [s, e]) => t + e - s, 0);
const heat = (d) => {
  const tot = totalWindow(d);
  if (!tot) return 'none';
  const r = freeGaps(d).reduce((t, [s, e]) => t + e - s, 0) / tot;
  return r <= 0 ? 'full' : r < 0.34 ? 'f1' : r < 0.67 ? 'f2' : r < 1 ? 'f3' : 'f4';
};

const pemo = (b) => (b.pemoji ? b.pemoji + ' ' : '');
const bemo = (b) => (b.emoji ? b.emoji + ' ' : '');
/** Libellé d'un RDV : admin = « 🦊 Léa · ☕ Café », pote = « ☕ Café » */
function bkLabel(b) {
  if (b.kind === 'block') return `⛔ ${b.title || 'Indisponible'}`;
  return S.isAdmin ? `${pemo(b)}${b.name} · ${bemo(b)}${b.title || 'RDV'}` : `${bemo(b) || '📅 '}${b.title || 'RDV'}`;
}

/* ---------------------------------------------------------------- sélecteur d'adresse (recherche + carte) */
let leafletPromise;
function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  return (leafletPromise ??= new Promise((res, rej) => {
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'vendor/leaflet/leaflet.css'; document.head.append(css);
    const sc = document.createElement('script'); sc.src = 'vendor/leaflet/leaflet.js';
    sc.onload = () => { window.L.Icon.Default.imagePath = 'vendor/leaflet/images/'; res(window.L); };
    sc.onerror = () => rej(new Error('Carte indisponible'));
    document.head.append(sc);
  }));
}
/** Recherche d'adresse : base officielle française (gratuite, sans clé), puis OpenStreetMap en secours. */
async function geoSearch(q) {
  try {
    const d = await (await fetch(`https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=5&autocomplete=1`)).json();
    const out = (d.features || []).map((f) => ({ label: f.properties.label, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
    if (out.length) return out;
  } catch { /* on tente le secours */ }
  try {
    const d = await (await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&accept-language=fr&q=${encodeURIComponent(q)}`)).json();
    return d.map((x) => ({ label: x.display_name, lat: +x.lat, lon: +x.lon }));
  } catch { return []; }
}
async function geoReverse(lat, lon) {
  try {
    const d = await (await fetch(`https://api-adresse.data.gouv.fr/reverse/?lon=${lon}&lat=${lat}`)).json();
    if (d.features?.[0]) return d.features[0].properties.label;
  } catch { /* secours */ }
  try {
    const d = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&accept-language=fr&lat=${lat}&lon=${lon}`)).json();
    if (d.display_name) return d.display_name;
  } catch { /* dernier recours */ }
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

/** Ouvre le sélecteur : recherche avec suggestions, « ma position », ou toucher la carte. Retourne l'adresse, ou null si annulé. */
function pickAddress(initial = '') {
  return new Promise((resolve) => {
    let chosen = initial, timer, map, marker;
    const el = document.createElement('div');
    el.className = 'overlay picker';
    el.innerHTML = `<div class="sheet" role="dialog" aria-label="Choisir une adresse">
      <div class="sh-head"><h2>📍 Choisir une adresse</h2><button type="button" class="icon" data-p="close" aria-label="Fermer">✕</button></div>
      <div class="sh-body">
        <input class="pq" type="search" placeholder="Tape une adresse…" value="${esc(initial)}" autocomplete="off" enterkeyhint="search">
        <div class="plist"></div>
        <div class="row"><button type="button" class="btn alt small" data-p="locate">🎯 Ma position</button><span class="mute small">ou touche la carte pour placer le repère</span></div>
        <div class="pmap"></div>
      </div>
      <div class="sh-foot"><div class="summary ok"><b class="pchosen"></b></div><button type="button" class="btn" data-p="ok">Valider cette adresse</button></div></div>`;
    document.body.append(el);
    const $q = (s) => el.querySelector(s), input = $q('.pq'), list = $q('.plist'), out = $q('.pchosen'), okBtn = $q('[data-p=ok]');
    const show = () => { out.textContent = chosen || 'Aucune adresse choisie'; okBtn.disabled = !chosen; };
    show();
    const close = (v) => { clearTimeout(timer); map?.remove(); el.remove(); resolve(v); };
    const setPoint = (lat, lon, zoom = 16) => {
      if (!map) return;
      if (marker) marker.setLatLng([lat, lon]); else marker = window.L.marker([lat, lon]).addTo(map);
      map.setView([lat, lon], zoom);
    };
    loadLeaflet().then((L) => {
      map = L.map($q('.pmap'), { zoomControl: true }).setView([46.7, 2.5], 5);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
      setTimeout(() => map.invalidateSize(), 350);
      map.on('click', async (e) => {
        setPoint(e.latlng.lat, e.latlng.lng, map.getZoom());
        chosen = 'Recherche de l’adresse…'; show();
        chosen = await geoReverse(e.latlng.lat, e.latlng.lng); input.value = chosen; show();
      });
      if (initial) geoSearch(initial).then((r) => r[0] && setPoint(r[0].lat, r[0].lon, 17));
    }).catch(() => { $q('.pmap').innerHTML = '<p class="mute small" style="padding:14px">La carte n’a pas pu se charger, mais tu peux chercher une adresse ci-dessus.</p>'; });

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const v = input.value.trim();
      if (v.length < 3) { list.innerHTML = ''; return; }
      timer = setTimeout(async () => {
        const res = await geoSearch(v);
        list.innerHTML = res.length ? res.map((r, i) => `<button type="button" class="pitem" data-i="${i}">📍 ${esc(r.label)}</button>`).join('') : '<p class="mute small">Aucune adresse trouvée.</p>';
        list._res = res;
      }, 350);
    });
    el.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-i],[data-p]');
      if (ev.target === el) return close(null);
      if (!b) return;
      if (b.dataset.i != null) {
        const r = list._res[+b.dataset.i];
        chosen = r.label; input.value = r.label; list.innerHTML = ''; show(); setPoint(r.lat, r.lon, 17);
      } else if (b.dataset.p === 'close') close(null);
      else if (b.dataset.p === 'ok' && chosen) close(chosen);
      else if (b.dataset.p === 'locate') {
        if (!navigator.geolocation) return toast('La localisation n’est pas disponible.', true);
        navigator.geolocation.getCurrentPosition(async (pos) => {
          const { latitude: la, longitude: lo } = pos.coords;
          setPoint(la, lo, 17); chosen = await geoReverse(la, lo); input.value = chosen; show();
        }, () => toast('Impossible de te localiser (autorisation refusée ?).', true), { enableHighAccuracy: true, timeout: 10000 });
      }
    });
    setTimeout(() => !initial && input.focus(), 300);
  });
}

/** Lieu d'un RDV (libellé + adresse cliquable vers la carte). */
const mapsUrl = (q) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
function placeAddr(b) {
  if (b.location) return b.location;
  if (!S.isAdmin) return '';
  if (b.place_kind === 'noemie') return S.settings.noemie_address || '';
  if (b.place_kind === 'friend') return S.profiles.find((p) => p.id === b.user_id)?.address || '';
  return '';
}
function placeLine(b) {
  if (b.kind === 'block' || !b.place_kind) return '';
  const lab = b.place_kind === 'noemie' ? 'Chez Noémie' : b.place_kind === 'friend' ? (S.isAdmin ? `Chez ${b.name}` : 'Chez moi') : 'Adresse';
  const addr = placeAddr(b);
  const tail = addr ? ` · <a href="${esc(mapsUrl(addr))}" target="_blank" rel="noopener">${esc(addr)}</a>` : b.place_kind === 'custom' ? '' : ' · <em>adresse communiquée à la confirmation</em>';
  return `<span class="loc">📍 <b>${esc(lab)}</b>${tail}</span>`;
}


/* ---------------------------------------------------------------- rendu */
function render() {
  document.body.classList.toggle('noscroll', !!S.sheet);
  if (!S.profile) return (app.innerHTML = loginView());
  const pend = S.bookings.filter((b) => b.status === 'pending').length;
  const tabs = S.isAdmin
    ? [['planning', '📅', 'Planning'], ['requests', '📬', 'Demandes', pend], ['avail', '🕒', 'Dispos'], ['friends', '👥', 'Potes'], ['account', '⚙️', 'Compte']]
    : [['planning', '📅', 'Planning'], ['requests', '🗓️', 'Mes RDV'], ['account', '⚙️', 'Compte']];
  const view = { planning: planningView, requests: requestsView, avail: availView, friends: friendsView, account: accountView }[S.tab]();
  app.innerHTML = `
    <header class="top"><div><small>${isDemo ? 'MODE DÉMO' : 'Planning de'}</small><h1>Noémie ✦</h1></div>
      <span class="chip" style="--c:${esc(S.profile.color)}">${esc(S.profile.full_name)}${S.isAdmin ? ' · admin' : ''}</span></header>
    <main>${view}</main>
    <nav>${tabs.map(([k, i, l, n]) => `<button data-a="tab" data-v="${k}" class="${S.tab === k ? 'on' : ''}"><span>${i}</span>${l}${n ? `<b class="badge">${n}</b>` : ''}</button>`).join('')}</nav>
    ${S.sheet ? sheetView() : ''}`;
}

function loginView() {
  if (S.mustSetPw) return `<div class="login"><div class="logo">✦</div><h1>Bienvenue !</h1><p class="mute">Choisis ton mot de passe pour accéder au planning.</p>
    <form data-f="setpw" class="card stack"><label>Mot de passe<input name="pw" type="password" minlength="8" required autocomplete="new-password" placeholder="8 caractères minimum"></label><button class="btn">Valider</button></form><p class="legal"><a href="confidentialite.html">Confidentialité</a><a href="conditions.html">Conditions d’utilisation</a></p></div>`;
  if (isDemo) return `<div class="login"><div class="logo">✦</div><h1>Planning de Noémie</h1>
    <p class="mute">Mode démo : les données sont fictives et restent dans ton navigateur.</p>
    <div class="card stack"><b>Entrer en tant que…</b>
      <button class="btn" data-a="demo" data-v="noemie">Noémie (admin)</button>
      <button class="btn alt" data-a="demo" data-v="moi">Moi (admin)</button>
      <button class="btn alt" data-a="demo" data-v="lea">Léa (pote)</button>
      <button class="btn alt" data-a="demo" data-v="hugo">Hugo (pote)</button></div><p class="legal"><a href="confidentialite.html">Confidentialité</a><a href="conditions.html">Conditions d’utilisation</a></p></div>`;
  const forgot = S.loginMode === 'forgot';
  return `<div class="login"><div class="logo">✦</div><h1>Planning de Noémie</h1><p class="mute">${forgot ? 'On t’envoie un lien par email.' : 'Connecte-toi pour réserver un créneau.'}</p>
    <form data-f="${forgot ? 'forgot' : 'login'}" class="card stack">
      <label>${forgot ? 'Email' : 'Email ou identifiant'}<input name="email" type="${forgot ? 'email' : 'text'}" inputmode="email" autocapitalize="none" required autocomplete="username"></label>
      ${forgot ? '' : '<label>Mot de passe<input name="pw" type="password" required autocomplete="current-password"></label>'}
      <button class="btn">${forgot ? 'Envoyer le lien' : 'Se connecter'}</button>
      <button type="button" class="link" data-a="loginmode" data-v="${forgot ? 'login' : 'forgot'}">${forgot ? '← Retour' : 'Mot de passe oublié / première connexion ?'}</button></form><p class="legal"><a href="confidentialite.html">Confidentialité</a><a href="conditions.html">Conditions d’utilisation</a></p></div>`;
}

/* ---- Planning ---- */
function planningView() {
  const start = addDays(mondayOf(today()), S.weekOffset * 7), sel = parseYmd(S.sel), t = ymd(today());
  const cells = Array.from({ length: 28 }, (_, i) => {
    const d = addDays(start, i), ds = ymd(d), ev = dayEvents(d).filter((e) => !e.other).slice(0, 3);
    const label = d.getDate() === 1 || i === 0 ? d.toLocaleDateString('fr-FR', { month: 'short' }) : '';
    return `<button class="cell ${heat(d)} ${ds === t ? 'today' : ''} ${ds === S.sel ? 'sel' : ''} ${d < today() ? 'past' : ''}" data-a="sel" data-v="${ds}">
      <i class="mo">${label}</i><span class="n">${d.getDate()}</span>
      <span class="dots">${ev.map((e) => `<u class="${e.status === 'pending' ? 'pend' : ''}" style="--c:${esc(e.kind === 'block' ? '#0b1f4d' : e.color)}"></u>`).join('')}</span></button>`;
  }).join('');
  const rangeLabel = `${start.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} – ${addDays(start, 27).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const gaps = freeGaps(sel);
  return `
  <section class="card">
    <div class="between"><button class="icon" data-a="nav" data-v="-4" aria-label="Précédent">‹</button>
      <div class="center"><b>${rangeLabel}</b>${S.weekOffset ? '<br><button class="link" data-a="nav" data-v="0">Revenir à aujourd’hui</button>' : ''}</div>
      <button class="icon" data-a="nav" data-v="4" aria-label="Suivant">›</button></div>
    <div class="dow">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((x) => `<span>${x}</span>`).join('')}</div>
    <div class="grid">${cells}</div>
    <div class="legend"><span><i class="lg f4"></i>Très dispo</span><span><i class="lg f2"></i>Un peu</span><span><i class="lg full"></i>Complet</span><span><i class="lg none"></i>Pas dispo</span></div>
  </section>
  <section class="card">
    <div class="between"><h2 class="cap">${esc(fmtDay(sel))}</h2><button class="btn small" data-a="newbk">＋ ${S.isAdmin ? 'Ajouter' : 'Réserver'}</button></div>
    <div class="gaps">${gaps.length ? gaps.map(([s, e]) => `<button class="gap" data-a="gap" data-s="${s}" data-e="${e}">${hm(s)}–${hm(e)}</button>`).join('')
      : `<p class="mute">${sel < today() ? 'Jour passé.' : totalWindow(sel) ? 'Plus aucun créneau libre ce jour-là.' : 'Noémie n’est pas disponible ce jour-là.'}</p>`}</div>
    ${timeline(sel)}
  </section>`;
}

function timeline(d) {
  const [h0, h1] = dayBounds(d);
  const ds = ymd(d), wins = windowsFor(d, S.rules, S.exc), top = (m) => ((m - h0 * 60) * PX) / 60;
  const clamp = ([s, e]) => [Math.max(s, h0 * 60), Math.min(e, h1 * 60)];
  const hours = Array.from({ length: h1 - h0 + 1 }, (_, i) => `<span style="top:${i * PX}px">${pad((h0 + i) % 24)}h</span>`).join('');
  const bands = wins.map(clamp).filter(([s, e]) => e > s).map(([s, e]) => `<div class="band" style="top:${top(s)}px;height:${top(e) - top(s)}px"><small>Dispo</small></div>`).join('');
  const evs = dayEvents(d).map((e) => {
    const [s, en] = clamp(span(e, d)); if (en <= s) return '';
    const st = `top:${top(s)}px;height:${Math.max(top(en) - top(s), 22)}px;--c:${esc(e.kind === 'block' ? '#0b1f4d' : e.color || '#64748b')}`;
    if (e.other) return `<div class="ev busy" style="${st}"><b>Occupé</b></div>`;
    const label = bkLabel(e);
    return `<div class="ev ${e.status === 'pending' ? 'pend' : ''}" style="${st}" data-a="evt" data-v="${e.id}"><b>${esc(label)}</b><small>${hm(span(e, d)[0])}–${hm(span(e, d)[1])}${new Date(e.end_at) > addDays(d, 1) ? ' → lendemain' : ''}${e.status === 'pending' ? ' · en attente' : ''}</small></div>`;
  }).join('');
  const now = ds === ymd(new Date()) && minOf(new Date()) >= h0 * 60 && minOf(new Date()) <= h1 * 60 ? `<div class="now" style="top:${top(minOf(new Date()))}px"></div>` : '';
  return `<div class="tlwrap"><div class="hours" style="height:${(h1 - h0) * PX}px">${hours}</div>
    <div class="tl" data-a="tl" data-h0="${h0}" style="height:${(h1 - h0) * PX}px">${bands}${evs}${now}</div></div>`;
}

/* ---- Réservation (feuille modale) ---- */
const DURS = [30, 60, 90, 120, 180];
const SUGGEST = [['☕', 'Café'], ['📞', 'Appel'], ['🤝', 'Coup de main'], ['🍽️', 'Resto'], ['🎬', 'Sortie'], ['📚', 'Révisions'], ['🏃', 'Sport'], ['🎉', 'Soirée']];
const PEOPLE_EMOJIS = ['🌟', '🦊', '🐻', '🐼', '🦁', '🐯', '🐸', '🦄', '🐙', '🌸', '🔥', '🎧', '🍀', '🚀'];
const range = (a, b, step = 15) => { const r = []; for (let t = a; t <= b; t += step) r.push(t); return r; };
const fmtDur = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? pad(m % 60) : ''}`);

function startOptions(sh) {
  if (S.isAdmin) return range(0, 23 * 60 + 45);
  return freeGaps(parseYmd(sh.day)).flatMap(([s, e]) => range(Math.ceil(s / 15) * 15, e - 15));
}
/** Fin maximale (minutes depuis minuit du jour choisi ; au-delà de 1440 = le lendemain, 24 h maximum). */
function maxEnd(sh) {
  const cap = sh.start + 1440;
  if (S.isAdmin) return Math.min(cap, 2880);
  const d = parseYmd(sh.day);
  const g = freeGaps(d).find(([a, b]) => sh.start >= a && sh.start < b);
  if (!g) return sh.start + 15;
  if (g[1] >= 1439) { // libre jusqu'à minuit : ça continue peut-être le lendemain
    const n = freeGaps(addDays(d, 1)).find(([a]) => a === 0);
    return n ? Math.min(1440 + n[1], cap) : 1440;
  }
  return g[1];
}
const winOK = (day, a, b) => windowsFor(day, S.rules, S.exc).some(([ws, we]) => ws <= a && (we >= 1439 ? 1440 : we) >= b);
const fitsWindows = (d, s, e) => winOK(d, s, Math.min(e, 1440)) && (e <= 1440 || winOK(addDays(d, 1), 0, e - 1440));
const endLabel = (t) => (t >= 1440 ? `${hm(t - 1440)} · lendemain` : hm(t));
/** Remet début/fin dans des valeurs cohérentes (début autorisé, fin = début + durée dans la limite du créneau libre). */
function fit(sh) {
  const opts = startOptions(sh);
  if (opts.length && !opts.includes(sh.start)) sh.start = opts.find((t) => t >= sh.start) ?? opts[0];
  sh.end = Math.min(Math.max(sh.start + (sh.dur || 60), sh.start + 15), Math.max(maxEnd(sh), sh.start + 15));
}
function retarget(sh) { // après un changement de jour : on se cale sur le premier créneau libre
  const g = freeGaps(parseYmd(sh.day))[0];
  if (g) sh.start = g[0];
  fit(sh);
}
function check(sh) {
  const d = parseYmd(sh.day), s = sh.start, e = sh.end;
  if (sh.kind === 'booking' && sh.place === 'custom' && !(sh.loc || '').trim()) return { ok: false, msg: 'Choisis une adresse pour le lieu.' };
  if (e <= s) return { ok: false, msg: 'La fin doit être après le début.' };
  if (e - s > 1440) return { ok: false, msg: 'La durée maximale est de 24 h.' };
  if (overlapsAny(atMin(d, s), atMin(d, e))) return { ok: false, msg: 'Ce créneau chevauche un autre RDV.' };
  const inWindow = fitsWindows(d, s, e);
  if (!S.isAdmin) {
    if (atMin(d, s) < new Date()) return { ok: false, msg: 'Ce créneau est déjà passé.' };
    if (!inWindow) return { ok: false, msg: 'Ce créneau n’est pas dans les dispos de Noémie.' };
  } else if (!inWindow) return { ok: true, warn: true, msg: 'Hors des dispos habituelles (autorisé pour toi).' };
  return { ok: true, msg: 'Créneau disponible' };
}

function miniBar(sh, c) {
  const d = parseYmd(sh.day), [b0, b1] = dayBounds(d, [[sh.start, Math.min(sh.end, 1440)]]), a = b0 * 60, w = (b1 - b0) * 60;
  const pc = (m) => Math.max(0, Math.min(100, ((m - a) / w) * 100));
  const seg = (s, e, cls) => `<i class="${cls}" style="left:${pc(s)}%;width:${Math.max(pc(e) - pc(s), 1)}%"></i>`;
  const wins = windowsFor(d, S.rules, S.exc).map(([s, e]) => seg(s, e, 'mb-win')).join('');
  const busy = dayEvents(d).map((ev) => seg(...span(ev, d), 'mb-busy')).join('');
  const step = b1 - b0 > 16 ? 6 : 4;
  const labels = range(Math.ceil(b0 / step) * step, b1, step).map((h) => `<span style="left:${pc(h * 60)}%">${h % 24}h</span>`).join('');
  return `<div class="minibar"><div class="mb">${wins}${busy}${seg(sh.start, Math.min(sh.end, 1440), 'mb-sel ' + (c.ok ? 'ok' : 'ko'))}</div><div class="mbl">${labels}</div></div>`;
}

function placeSection(sh) {
  if (sh.kind !== 'booking') return '';
  const person = S.isAdmin ? S.profiles.find((p) => p.id === sh.user) : S.profile;
  const opts = [['', '➖ Pas précisé'], ['noemie', '🏠 Chez Noémie'], ['friend', S.isAdmin ? `🧑 Chez ${esc(person?.full_name || '…')}` : '🧑 Chez moi'], ['custom', '📍 Autre adresse']];
  let extra = '';
  if (sh.place === 'custom') extra = `<button type="button" class="addrbtn" data-a="sheetloc">${sh.loc ? `📍 ${esc(sh.loc)}` : '🗺️ Choisir sur la carte / rechercher'}</button>`;
  if (sh.place === 'friend' && person && !person.address) extra = `<div class="hint">⚠️ ${S.isAdmin ? esc(person.full_name) + ' n’a' : 'Tu n’as'} pas encore d’adresse enregistrée.<button type="button" class="link" data-a="sheetpaddr">Ajouter l’adresse</button></div>`;
  if (sh.place === 'friend' && person?.address) extra = `<p class="mute small">📍 ${esc(person.address)}</p>`;
  if (sh.place === 'noemie' && S.isAdmin && !S.settings.noemie_address) extra = '<div class="hint">⚠️ L’adresse de « Chez Noémie » n’est pas renseignée (onglet Compte).</div>';
  if (sh.place === 'noemie' && !S.isAdmin) extra = '<p class="mute small">L’adresse te sera communiquée quand Noémie aura confirmé.</p>';
  return `<div class="field"><span class="lbl">Lieu</span><div class="hscroll">${opts.map(([v, t]) => `<button type="button" class="dur${sh.place === v ? ' on' : ''}" data-a="sheetplace" data-v="${v}">${t}</button>`).join('')}</div>${extra}</div>`;
}
function sheetView(still) {
  const sh = S.sheet, admin = S.isAdmin, d = parseYmd(sh.day), c = check(sh), gaps = freeGaps(d);
  const sOpts = startOptions(sh), mx = Math.max(maxEnd(sh), sh.start + 15);
  const eOpts = range(sh.start + 15, Math.min(mx, sh.start + 1440));
  if (!eOpts.includes(sh.end)) eOpts.push(sh.end), eOpts.sort((x, y) => x - y);
  const sSel = sOpts.includes(sh.start) ? sOpts : [sh.start, ...sOpts];
  const chip = (cls, attrs, label, on) => `<button type="button" class="${cls}${on ? ' on' : ''}" ${attrs}>${label}</button>`;
  const endTxt = endLabel(sh.end);
  return `<div class="overlay${still ? ' still' : ''}" data-a="closesheet"><form class="sheet" data-f="booking">
    <div class="sh-head"><h2>${admin ? 'Ajouter au planning' : 'Réserver un créneau'}</h2><button type="button" class="icon" data-a="closesheet" aria-label="Fermer">✕</button></div>
    <div class="sh-body">
    ${admin ? `<div class="seg">${chip('', 'data-a="sheetkind" data-v="booking"', '👤 RDV avec quelqu’un', sh.kind === 'booking')}${chip('', 'data-a="sheetkind" data-v="block"', '⛔ Je suis indispo', sh.kind === 'block')}</div>
      ${sh.kind === 'booking' ? `<div class="pchips">${S.profiles.map((p) => `<button type="button" class="pchip${p.id === sh.user ? ' on' : ''}" style="--c:${esc(p.color)}" data-a="sheetuser" data-v="${p.id}"><span class="av sm">${esc(p.emoji || p.full_name[0] || '?')}</span>${esc(p.full_name)}</button>`).join('')}</div>` : ''}` : ''}

    <div class="daynav"><button type="button" class="icon" data-a="sheetday" data-v="-1" aria-label="Jour précédent">‹</button>
      <label class="dayin"><span class="cap">${esc(fmtDay(d))}</span><input type="date" name="day" value="${sh.day}" min="${ymd(admin ? addDays(today(), -365) : today())}" required></label>
      <button type="button" class="icon" data-a="sheetday" data-v="1" aria-label="Jour suivant">›</button></div>

    ${gaps.length ? `<div class="hscroll">${gaps.map(([s, e]) => chip('gap', `data-a="sheetgap" data-s="${s}" data-e="${e}"`, `${hm(s)}–${hm(e)}`, sh.start >= s && sh.end <= e)).join('')}</div>` : `<p class="mute small">${d < today() ? 'Jour passé.' : 'Aucun créneau libre ce jour-là.'}</p>`}

    ${miniBar(sh, c)}

    <div class="two"><label>Début<select name="start">${sSel.map((t) => `<option value="${t}"${t === sh.start ? ' selected' : ''}>${hm(t)}</option>`).join('')}</select></label>
      <label>Fin<select name="end">${eOpts.map((t) => `<option value="${t}"${t === sh.end ? ' selected' : ''}>${endLabel(t)}</option>`).join('')}</select></label></div>
    <div class="hscroll">${DURS.filter((m) => sh.start + m <= mx).map((m) => chip('dur', `data-a="sheetdur" data-v="${m}"`, fmtDur(m), sh.end - sh.start === m)).join('')}</div>

    <div class="field"><span class="lbl">${admin ? (sh.kind === 'block' ? 'Motif' : 'Titre') : 'Pour quoi ?'}</span>
      <div class="titlerow"><input class="emoji-in" name="emoji" value="${esc(sh.emoji)}" maxlength="8" placeholder="🙂" aria-label="Emoji" autocomplete="off">
        <input name="title" maxlength="80" value="${esc(sh.title)}" placeholder="${admin ? 'Ex. Café, Dentiste…' : 'Ex. Café, aide, sortie…'}" autocomplete="off"></div></div>
    ${sh.kind === 'booking' ? `<div class="hscroll">${SUGGEST.map(([e, t]) => `<button type="button" class="sug${sh.emoji === e && sh.title === t ? ' on' : ''}" data-a="sheettitle" data-e="${e}" data-v="${esc(t)}">${e} ${t}</button>`).join('')}</div>` : ''}
    ${placeSection(sh)}
    <label>Un petit mot (optionnel)<textarea name="note" rows="2" maxlength="300">${esc(sh.note)}</textarea></label>
    </div>
    <div class="sh-foot">
      <div class="summary ${c.ok ? (c.warn ? 'warn' : 'ok') : 'ko'}"><b>${hm(sh.start)} → ${endTxt} · ${fmtDur(Math.max(sh.end - sh.start, 0))}</b><span>${c.ok ? (c.warn ? '⚠️' : '✅') : '⛔'} ${esc(c.msg)}</span></div>
      <p class="err" id="sheeterr"></p>
      <button class="btn"${c.ok ? '' : ' disabled'}>${admin ? 'Enregistrer' : 'Envoyer la demande'}</button>
    </div></form></div>`;
}
function refreshSheet() {
  const o = app.querySelector('.overlay');
  if (!o) return render();
  const top = o.querySelector('.sh-body')?.scrollTop || 0;
  o.outerHTML = sheetView(true);
  const n = app.querySelector('.sh-body');
  if (n) n.scrollTop = top;
}
function openSheet(day, start, end) {
  const d = parseYmd(day);
  const friend = S.profiles.find((p) => p.role !== 'admin') || S.profile;
  const sh = { day, kind: 'booking', user: friend.id, title: '', emoji: '', place: '', loc: '', note: '', dur: 60, start, end };
  if (start == null) { const g = freeGaps(d)[0]; sh.start = g ? g[0] : 14 * 60; sh.end = sh.start + 60; }
  else sh.dur = Math.max(end - start, 15);
  S.sheet = sh;
  fit(sh);
  if (start != null) { sh.end = Math.min(Math.max(end, sh.start + 15), Math.max(maxEnd(sh), sh.start + 15)); sh.dur = sh.end - sh.start; }
  render();
}

/* ---- Demandes / mes RDV ---- */
const bookingCard = (b, actions) => `<div class="bk" style="--c:${esc(b.kind === 'block' ? '#0b1f4d' : b.color || PALETTE[0])}">
  <div class="bkmain"><b>${esc(bkLabel(b))}</b>
    <span>${esc(fmtRange(b))}</span>${placeLine(b)}${b.note ? `<em>« ${esc(b.note)} »</em>` : ''}</div>
  <div class="bkside"><span class="st ${b.status}">${STATUS[b.status]}</span>${actions || ''}${isActive(b) && b.end_at >= new Date().toISOString() ? `<a class="link" href="${esc(gcalUrl(b))}" target="_blank" rel="noopener">📆 Google Agenda</a><button class="link" data-a="ics" data-v="${b.id}">🍎 Apple / fichier</button>` : ''}</div></div>`;

function requestsView() {
  const now = new Date().toISOString(), list = S.bookings;
  const upcoming = list.filter((b) => b.status === 'confirmed' && b.end_at >= now);
  const cancelBtn = (b) => `<button class="link bad" data-a="cancel" data-v="${b.id}">Annuler</button>`;
  if (S.isAdmin) {
    const pend = list.filter((b) => b.status === 'pending');
    return `<section class="card"><h2>À valider ${pend.length ? `<b class="badge inline">${pend.length}</b>` : ''}</h2>
      ${pend.map((b) => bookingCard(b, `<div class="row"><button class="btn small" data-a="accept" data-v="${b.id}">Accepter</button><button class="btn small alt" data-a="decline" data-v="${b.id}">Refuser</button></div>`)).join('') || '<p class="mute">Aucune demande en attente 🎉</p>'}</section>
      <section class="card"><h2>À venir</h2>${upcoming.map((b) => bookingCard(b, cancelBtn(b))).join('') || '<p class="mute">Rien de prévu.</p>'}</section>`;
  }
  const mine = list.filter((b) => isActive(b) && b.end_at >= now), past = list.filter((b) => !(isActive(b) && b.end_at >= now)).reverse().slice(0, 10);
  return `<section class="card"><h2>Mes prochains RDV</h2>${mine.map((b) => bookingCard(b, cancelBtn(b))).join('') || '<p class="mute">Rien de prévu. Va dans « Planning » pour réserver !</p>'}</section>
    ${past.length ? `<section class="card"><h2>Historique</h2>${past.map((b) => bookingCard(b)).join('')}</section>` : ''}`;
}

/* ---- Dispos (admin) ---- */
function availView() {
  const opt = (sel) => Array.from({ length: 7 }, (_, i) => `<option value="${i + 1}" ${i + 1 === sel ? 'selected' : ''}>${DAYS[i + 1]}</option>`).join('');
  return `<section class="card"><h2>Mes dispos habituelles</h2><p class="mute">Les moments où tes potes peuvent te proposer un créneau, chaque semaine.</p>
    ${[1, 2, 3, 4, 5, 6, 7].map((d) => { const rs = S.rules.filter((r) => r.weekday === d); return `<div class="rule"><b>${DAYS[d]}</b><div>${rs.map((r) => `<span class="tag">${r.start_time.slice(0, 5)}–${r.end_time.slice(0, 5)}<button data-a="delrule" data-v="${r.id}" aria-label="Supprimer">✕</button></span>`).join('') || '<span class="mute">—</span>'}</div></div>`; }).join('')}
    <form data-f="rule" class="row wrap"><select name="weekday">${opt(1)}</select><input type="time" name="start" value="14:00" required><input type="time" name="end" value="18:00" required><button class="btn small">Ajouter</button></form></section>
  <section class="card"><h2>Cas particuliers</h2><p class="mute">Un jour ou un moment où tu n’es pas dispo, ou une dispo en plus.</p>
    ${S.exc.map((x) => `<div class="rule"><b>${esc(parseYmd(x.day).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }))}</b>
      <div><span class="tag ${x.kind}">${x.kind === 'closed' ? 'Pas dispo' : 'Dispo en plus'} ${x.start_time ? x.start_time.slice(0, 5) + '–' + x.end_time.slice(0, 5) : 'toute la journée'}${x.note ? ' · ' + esc(x.note) : ''}<button data-a="delexc" data-v="${x.id}" aria-label="Supprimer">✕</button></span></div></div>`).join('') || '<p class="mute">Rien de particulier de prévu.</p>'}
    <form data-f="exc" class="stack"><div class="row wrap"><input type="date" name="day" required><select name="kind"><option value="closed">Pas dispo</option><option value="open">Dispo en plus</option></select></div>
      <div class="row wrap"><input type="time" name="start" aria-label="Début"><input type="time" name="end" aria-label="Fin"><input name="note" placeholder="Motif (optionnel)"></div>
      <p class="mute">Sans horaires, « Pas dispo » vaut pour toute la journée.</p><button class="btn small">Ajouter</button></form></section>`;
}

/* ---- Potes (admin) ---- */
function friendsView() {
  return `<section class="card"><h2>Inviter un·e pote</h2><p class="mute">Un email est envoyé avec le lien pour choisir son mot de passe.</p>
    <form data-f="invite" class="stack"><label>Prénom<input name="name" required></label><label>Email<input name="email" type="email" required></label><button class="btn">Créer le compte et envoyer l’invitation</button></form></section>
  <section class="card"><h2>Comptes (${S.profiles.length})</h2>${S.profiles.map((p) => `<div class="friend"><span class="av" style="--c:${esc(p.color)}">${esc(p.emoji || p.full_name[0] || '?')}</span>
    <div class="grow"><b>${esc(p.emoji ? p.emoji + ' ' : '')}${esc(p.full_name)}</b><small>${esc(p.email || '')} · ${p.role === 'admin' ? 'admin' : 'pote'}</small>
      <small class="addr">📍 ${esc(p.address || 'pas d’adresse')} <button class="link" data-a="paddr" data-v="${p.id}">${p.address ? 'Modifier' : 'Ajouter'}</button></small>
      <div class="swatches emo">${[''].concat(PEOPLE_EMOJIS).map((e) => `<button data-a="pemoji" data-id="${p.id}" data-v="${e}" class="${e === (p.emoji || '') ? 'on' : ''}" aria-label="Emoji">${e || '∅'}</button>`).join('')}<button data-a="pemoji" data-id="${p.id}" data-v="__custom" aria-label="Autre emoji">✏️</button></div>
      <div class="swatches">${PALETTE.map((c) => `<button data-a="color" data-id="${p.id}" data-v="${c}" class="${c === p.color ? 'on' : ''}" style="--c:${c}" aria-label="${COLOR_NAMES[c]}" title="${COLOR_NAMES[c]}"></button>`).join('')}</div></div>
    <div class="col">${p.id !== S.profile.id ? `<button class="link" data-a="role" data-v="${p.id}" data-r="${p.role === 'admin' ? 'friend' : 'admin'}">${p.role === 'admin' ? 'Retirer admin' : 'Passer admin'}</button>` : ''}
      <button class="link" data-a="email" data-v="${p.id}" data-e="${esc(p.email || '')}">Modifier l’email</button></div></div>`).join('')}</section>`;
}

/* ---- Compte ---- */
function accountView() {
  const url = S.api.icalUrl(S.profile);
  const web = url ? url.replace(/^https?:/, 'webcal:') : '';
  const pushOk = 'serviceWorker' in navigator && 'PushManager' in window;
  return `<section class="card"><h2>${esc(S.profile.full_name)}</h2><p class="mute">${esc(S.profile.email || '')}</p></section>
  <section class="card"><h2>📍 Mon adresse</h2>
    <p class="mute">${S.isAdmin ? 'Utilisée quand tu choisis « Chez moi » pour un RDV.' : 'Utilisée quand Noémie choisit « Chez toi » pour un RDV. Elle n’est vue que par les admins, et seulement une fois le RDV confirmé.'}</p>
    <p><b>${esc(S.profile.address || 'Aucune adresse enregistrée')}</b></p>
    <button class="btn alt" data-a="myaddr">${S.profile.address ? 'Modifier mon adresse' : 'Ajouter mon adresse'}</button>${S.profile.address ? '<button class="link bad" data-a="myaddrdel">Retirer</button>' : ''}</section>
  ${S.isAdmin ? `<section class="card"><h2>🏠 Adresse « Chez Noémie »</h2>
    <p class="mute">Elle est ajoutée à l’agenda des invité·es dès que tu confirmes un RDV « Chez Noémie ».</p>
    <p><b>${esc(S.settings.noemie_address || 'Pas encore renseignée')}</b></p>
    <button class="btn alt" data-a="noemieaddr">${S.settings.noemie_address ? 'Modifier' : 'Renseigner l’adresse'}</button></section>` : ''}
  <section class="card"><h2>📆 Google Agenda</h2>
    ${isDemo ? '<p class="mute">Disponible une fois l’appli connectée à Supabase.</p>'
    : S.profile.google_connected ? `<p><span class="st confirmed">✅ Connecté</span></p>
      <p class="mute">Tes RDV ${S.isAdmin ? '(demandes en attente comprises) ' : 'confirmés '}arrivent dans ton Google Agenda en quelques secondes, et sont mis à jour ou supprimés automatiquement.</p>
      <p class="mute small">Sur iPhone, pour les voir dans l’app Calendrier : Réglages › Calendrier › Comptes › Ajouter un compte › Google, puis active « Calendrier ».</p>
      <button class="btn alt" data-a="gcaloff">Déconnecter Google Agenda</button>`
    : `<p class="mute">Connecte ton Google Agenda une seule fois : chaque RDV ${S.isAdmin ? '' : 'confirmé '}y est ajouté automatiquement, en quelques secondes.</p>
      <button class="btn" data-a="gcalon">🔗 Connecter Google Agenda</button>
      <p class="mute small">Une page Google s’ouvre pour autoriser l’accès à tes événements. Tu peux le retirer à tout moment.</p>`}</section>
  <section class="card"><h2>🍎 Agenda Apple</h2>
    ${url ? `<p class="mute">Ajoute tes RDV à l’app Calendrier de ton iPhone en un geste. Ils se mettent ensuite à jour tout seuls.</p>
      <a class="btn" href="${esc(web)}">📲 S’abonner dans Calendrier</a>
      <button class="btn alt" data-a="copy" data-v="${esc(web)}">Copier le lien d’abonnement</button>
      <button class="btn alt" data-a="icsall">📥 Importer tous mes RDV dans Calendrier (copie unique)</button>
      <p class="mute small">L’import est une copie à un instant donné : il ne se met pas à jour tout seul. Refais-le après un changement.</p>
      <p class="mute small">Si rien ne s’ouvre : copie le lien, ouvre <b>Safari</b>, colle-le dans la barre d’adresse et valide, puis touche « S’abonner ». Ne partage pas ce lien : il est personnel.</p>`
      : '<p class="mute">Disponible une fois l’appli connectée à Supabase (voir README).</p>'}</section>
  ${S.isAdmin ? `<section class="card"><h2>🔔 Notifications</h2><p class="mute">Reçois une notif à chaque nouvelle demande. Sur iPhone : ajoute d’abord le site à l’écran d’accueil (Partager › Sur l’écran d’accueil).</p>
    ${pushOk ? '<button class="btn" data-a="push">Activer les notifications</button>' : '<p class="mute">Non supporté par ce navigateur.</p>'}</section>` : ''}
  ${isDemo ? '' : `<section class="card"><h2>Mot de passe</h2><form data-f="changepw" class="stack"><input name="pw" type="password" minlength="8" placeholder="Nouveau mot de passe" required autocomplete="new-password"><button class="btn alt">Changer</button></form></section>`}
  <button class="btn alt full" data-a="logout">Se déconnecter</button><p class="legal" style="margin-top:22px"><a href="confidentialite.html">Confidentialité</a><a href="conditions.html">Conditions d’utilisation</a></p>${isDemo ? '<button class="link center" data-a="resetdemo">Réinitialiser la démo</button>' : ''}`;
}

/* ---------------------------------------------------------------- actions */
function toast(msg, bad) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : ''); t.textContent = msg; document.body.append(t);
  setTimeout(() => t.remove(), 3200);
}
const run = async (fn, ok) => {
  try { await fn(); if (ok) toast(ok); await loadAll(); render(); } catch (e) { toast(e.message || String(e), true); }
};
const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); return Uint8Array.from(atob((s + p).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); };

const icsEsc = (t) => String(t ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsDate = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function downloadIcs(list, filename) {
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Planning Noemie//FR', 'CALSCALE:GREGORIAN'];
  for (const b of list) {
    const label = b.kind === 'block' ? `⛔ ${b.title || 'Indisponible'}` : S.isAdmin ? bkLabel(b) : `${bemo(b) || '📅 '}${b.title || 'RDV'} avec Noémie`;
    L.push('BEGIN:VEVENT', `UID:${b.id}@planning-noemie`, `DTSTAMP:${icsDate(new Date().toISOString())}`,
      `DTSTART:${icsDate(b.start_at)}`, `DTEND:${icsDate(b.end_at)}`,
      `SUMMARY:${icsEsc((b.status === 'pending' ? '⏳ À valider · ' : '') + label)}`,
      `STATUS:${b.status === 'pending' ? 'TENTATIVE' : 'CONFIRMED'}`);
    if (placeAddr(b)) L.push(`LOCATION:${icsEsc(placeAddr(b))}`);
    if (b.note) L.push(`DESCRIPTION:${icsEsc(b.note)}`);
    L.push('END:VEVENT');
  }
  L.push('END:VCALENDAR');
  const blob = new Blob([L.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; document.body.append(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

const gcalDate = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function gcalUrl(b) {
  const label = b.kind === 'block' ? `⛔ ${b.title || 'Indisponible'}` : S.isAdmin ? bkLabel(b) : `${bemo(b) || '📅 '}${b.title || 'RDV'} avec Noémie`;
  const q = new URLSearchParams({ action: 'TEMPLATE', text: (b.status === 'pending' ? '⏳ À valider · ' : '') + label, dates: `${gcalDate(b.start_at)}/${gcalDate(b.end_at)}`, details: b.note || '', ...(placeAddr(b) ? { location: placeAddr(b) } : {}) });
  return `https://calendar.google.com/calendar/render?${q}`;
}

async function saveMyAddress(a) {
  try { await S.api.setMyAddress(a); S.profile = await S.api.getProfile(); toast(a ? 'Adresse enregistrée ✅' : 'Adresse retirée'); } catch (e) { toast(e.message, true); }
}

const actions = {
  sheetplace: (v) => { S.sheet.place = v; refreshSheet(); },
  sheetloc: async () => { const a = await pickAddress(S.sheet.loc || ''); if (a) { S.sheet.loc = a; refreshSheet(); } },
  sheetpaddr: async () => {
    const person = S.isAdmin ? S.profiles.find((p) => p.id === S.sheet.user) : S.profile;
    const a = await pickAddress(person.address || ''); if (!a) return;
    try { if (S.isAdmin) { await S.api.updateProfile(person.id, { address: a }); await loadAll(); } else await saveMyAddress(a); refreshSheet(); } catch (e) { toast(e.message, true); }
  },
  myaddr: async () => { const a = await pickAddress(S.profile.address || ''); if (a) { await saveMyAddress(a); render(); } },
  myaddrdel: async () => { if (confirm('Retirer ton adresse ?')) { await saveMyAddress(''); render(); } },
  noemieaddr: async () => {
    const a = await pickAddress(S.settings.noemie_address || ''); if (!a) return;
    try { await S.api.setSetting('noemie_address', a); S.settings = await S.api.getSettings(); toast('Adresse enregistrée ✅'); render(); } catch (e) { toast(e.message, true); }
  },
  paddr: async (v) => {
    const p = S.profiles.find((x) => x.id === v); const a = await pickAddress(p?.address || ''); if (a == null) return;
    try { await S.api.updateProfile(v, { address: a }); await loadAll(); toast('Adresse enregistrée ✅'); render(); } catch (e) { toast(e.message, true); }
  },
  gcalon: async () => { try { location.href = await S.api.gcalStart(); } catch (e) { toast(e.message, true); } },
  gcaloff: async () => {
    if (!confirm('Déconnecter Google Agenda ? Les RDV déjà ajoutés restent dans ton agenda.')) return;
    try { await S.api.gcalDisconnect(); S.profile = await S.api.getProfile(); render(); toast('Google Agenda déconnecté'); } catch (e) { toast(e.message, true); }
  },
  ics: (v) => { const b = S.bookings.find((x) => x.id === v); if (b) downloadIcs([b], 'rdv.ics'); },
  icsall: () => {
    const list = S.bookings.filter((b) => isActive(b) && b.end_at >= new Date().toISOString());
    if (!list.length) return toast('Aucun RDV à venir à importer.', true);
    downloadIcs(list, 'planning.ics');
  },
  tab: (v) => { S.tab = v; render(); scrollTo(0, 0); },
  nav: (v) => { S.weekOffset = v === '0' ? 0 : S.weekOffset + Number(v); render(); },
  sel: (v) => { S.sel = v; render(); },
  newbk: () => openSheet(S.sel),
  sheetday: (v) => { const sh = S.sheet; sh.day = ymd(addDays(parseYmd(sh.day), +v)); retarget(sh); refreshSheet(); },
  sheetgap: (_, el) => { const sh = S.sheet, s0 = +el.dataset.s, e0 = +el.dataset.e; sh.start = Math.ceil(s0 / 15) * 15; sh.end = Math.min(sh.start + (sh.dur || 60), e0); sh.dur = sh.end - sh.start; refreshSheet(); },
  sheetdur: (v) => { const sh = S.sheet; sh.dur = +v; fit(sh); refreshSheet(); },
  sheetkind: (v) => { S.sheet.kind = v; refreshSheet(); },
  sheetuser: (v) => { S.sheet.user = v; refreshSheet(); },
  sheettitle: (v, el) => { const sh = S.sheet; sh.title = v; sh.emoji = el.dataset.e; refreshSheet(); },
  gap: (_, el) => { const s = +el.dataset.s, e = +el.dataset.e; openSheet(S.sel, s, Math.min(s + 60, e)); },
  closesheet: () => { S.sheet = null; render(); },
  demo: async (v) => { await S.api.signIn(v); await enter(); },
  loginmode: (v) => { S.loginMode = v; render(); },
  logout: async () => { await S.api.signOut(); S.profile = null; render(); },
  accept: (v) => run(() => S.api.setStatus(v, 'confirmed'), 'RDV accepté ✅'),
  decline: (v) => run(() => S.api.setStatus(v, 'declined'), 'Demande refusée'),
  cancel: (v) => confirm('Annuler ce RDV ?') && run(() => S.api.setStatus(v, 'cancelled'), 'RDV annulé'),
  evt: (v) => { const b = S.bookings.find((x) => x.id === v); if (b) { S.tab = 'requests'; render(); } },
  delrule: (v) => run(() => S.api.delRule(+v)),
  delexc: (v) => run(() => S.api.delException(+v)),
  pemoji: (v, el) => {
    let e = v;
    if (v === '__custom') { e = (prompt('Choisis un emoji pour cette personne (un seul) :', '') || '').trim(); if (!e) return; }
    if ([...e].length > 4) return toast('Un seul emoji, s’il te plaît 🙂', true);
    run(() => S.api.updateProfile(el.dataset.id, { emoji: e }), 'Emoji mis à jour');
  },
  color: (v, el) => run(() => S.api.updateProfile(el.dataset.id, { color: v })),
  role: (v, el) => confirm(el.dataset.r === 'admin' ? 'Donner les droits admin à cette personne ?' : 'Retirer les droits admin ?') && run(() => S.api.updateProfile(v, { role: el.dataset.r }), 'Rôle mis à jour'),
  email: (v, el) => {
    const e = (prompt('Nouvel email pour ce compte :', el.dataset.e) || '').trim();
    if (e && e !== el.dataset.e) run(() => S.api.setEmail(v, e), 'Email mis à jour ✅');
  },
  copy: async (v) => { try { await navigator.clipboard.writeText(v); toast('Lien copié ✅'); } catch { prompt('Copie ce lien :', v); } },
  resetdemo: () => { S.api.reset(); location.reload(); },
  push: async () => {
    try {
      const key = (window.APP_CONFIG || {}).VAPID_PUBLIC_KEY;
      if (!key) throw new Error('Clé VAPID manquante (voir README).');
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications refusées.');
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) }));
      await S.api.savePush(sub.toJSON());
      toast('Notifications activées 🔔');
    } catch (e) { toast(e.message, true); }
  },
  tl: (_, el, ev) => {
    if (ev.target.closest('.ev') && !ev.target.closest('.busy')) return;
    const y = ev.clientY - el.getBoundingClientRect().top, d = parseYmd(S.sel);
    const m = Math.round((((y / PX) * 60 + (+el.dataset.h0) * 60) - 15) / 30) * 30;
    const g = freeGaps(d).find(([s, e]) => m + 15 > s && m < e);
    if (g) openSheet(S.sel, Math.max(m, g[0]), Math.min(Math.max(m, g[0]) + 60, g[1]));
    else if (S.isAdmin) openSheet(S.sel, m, m + 60);
  },
};
app.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-a]');
  if (!el || !actions[el.dataset.a]) return;
  if (el.dataset.a === 'closesheet' && el.classList.contains('overlay') && ev.target !== el) return;
  ev.preventDefault();
  actions[el.dataset.a](el.dataset.v, el, ev);
});

const forms = {
  async login(f) { try { const id = f.email.value.trim(); await S.api.signIn(id.toLowerCase() === 'admin' ? 'mthomassin10+admin@gmail.com' : id, f.pw.value); await enter(); } catch (e) { toast(e.message.includes('Invalid') ? 'Email ou mot de passe incorrect.' : e.message, true); } },
  async forgot(f) { try { await S.api.resetPassword(f.email.value.trim()); toast('Email envoyé ✉️'); S.loginMode = 'login'; render(); } catch (e) { toast(e.message, true); } },
  async setpw(f) { try { await S.api.updatePassword(f.pw.value); S.mustSetPw = false; history.replaceState(null, '', location.pathname); await S.api.getSession(); await enter(); toast('Mot de passe enregistré ✅'); } catch (e) { toast(e.message, true); } },
  changepw: (f) => run(async () => { await S.api.updatePassword(f.pw.value); f.reset(); }, 'Mot de passe changé ✅'),
  rule: (f) => { if (toMin(f.end.value) <= toMin(f.start.value)) return toast('La fin doit être après le début.', true); run(() => S.api.addRule({ weekday: +f.weekday.value, start_time: f.start.value, end_time: f.end.value })); },
  exc: (f) => {
    const part = f.start.value && f.end.value;
    if ((f.start.value || f.end.value) && !part) return toast('Renseigne début et fin, ou aucun des deux.', true);
    if (f.kind.value === 'open' && !part) return toast('Pour une dispo en plus, indique les horaires.', true);
    run(() => S.api.addException({ day: f.day.value, kind: f.kind.value, start_time: part ? f.start.value : null, end_time: part ? f.end.value : null, note: f.note.value || null }));
  },
  invite: (f) => run(async () => { await S.api.invite(f.email.value.trim(), f.name.value.trim()); f.reset(); }, 'Invitation envoyée ✉️'),
  async booking() {
    const sh = S.sheet, admin = S.isAdmin, c = check(sh), err = document.getElementById('sheeterr');
    if (!c.ok) { err.textContent = c.msg; return; }
    const d = parseYmd(sh.day), kind = admin ? sh.kind : 'booking';
    const body = {
      user_id: admin ? (kind === 'block' ? S.profile.id : sh.user) : S.profile.id, kind,
      title: (sh.title || '').trim() || null, emoji: (sh.emoji || '').trim() || null, place_kind: kind === 'booking' && sh.place ? sh.place : null, location: kind === 'booking' && sh.place === 'custom' ? sh.loc.trim() : null, note: (sh.note || '').trim() || null,
      start_at: atMin(d, sh.start).toISOString(), end_at: atMin(d, sh.end).toISOString(), status: admin ? 'confirmed' : 'pending',
    };
    try {
      await S.api.createBooking(body);
      S.sheet = null; S.sel = sh.day; S.tab = 'planning';
      toast(admin ? 'Ajouté ✅' : 'Demande envoyée ✅ Noémie va la valider.');
      await loadAll(); render();
    } catch (x) { err.textContent = x.message; }
  },
};
app.addEventListener('change', (ev) => {
  const t = ev.target, sh = S.sheet;
  if (!sh || !t.closest || !t.closest('.sheet')) return;
  if (t.name === 'day' && t.value) { sh.day = t.value; retarget(sh); }
  else if (t.name === 'start') { sh.start = +t.value; fit(sh); }
  else if (t.name === 'end') { sh.end = +t.value; sh.dur = sh.end - sh.start; }
  else return;
  refreshSheet();
});
app.addEventListener('input', (ev) => {
  const t = ev.target;
  if (!S.sheet || !t.closest || !t.closest('.sheet')) return;
  if (t.name === 'title') S.sheet.title = t.value;
  if (t.name === 'emoji') S.sheet.emoji = t.value.trim();
  if (t.name === 'note') S.sheet.note = t.value;
});
app.addEventListener('submit', (ev) => {
  const f = ev.target, name = f.dataset.f;
  if (!forms[name]) return;
  ev.preventDefault();
  forms[name](f);
});

/* ---------------------------------------------------------------- page « accepter / refuser » (lien de l'email, sans connexion) */
async function reviewPage(token, hint) {
  const base = `${(window.APP_CONFIG || {}).SUPABASE_URL}/functions/v1/booking-action`;
  const shell = (inner) => (app.innerHTML = `<div class="login"><div class="logo">✦</div><h1>Planning de Noémie</h1>${inner}
    <p class="mute small"><a href="./">Ouvrir le planning</a></p><p class="legal"><a href="confidentialite.html">Confidentialité</a><a href="conditions.html">Conditions d’utilisation</a></p></div>`);
  const call = async (init, qs = '') => {
    try { const r = await fetch(base + qs, init); return { ok: r.ok, data: await r.json().catch(() => ({})) }; }
    catch { return { ok: false, data: { error: 'Connexion impossible. Réessaie dans un instant.' } }; }
  };
  shell('<p class="mute">Chargement de la demande…</p>');
  const r = await call({}, `?t=${encodeURIComponent(token)}`);
  if (!r.ok) return shell(`<div class="card"><p class="err">${esc(r.data.error || 'Lien invalide.')}</p></div>`);
  const d = r.data;
  if (d.status !== 'pending') {
    const t = { confirmed: '✅ Cette demande a déjà été acceptée.', declined: 'Cette demande a déjà été refusée.', cancelled: 'Cette demande a été annulée.' }[d.status] || 'Cette demande a déjà été traitée.';
    return shell(`<div class="card"><p><b>${t}</b></p></div>`);
  }
  const st = new Date(d.start_at), en = new Date(d.end_at), mins = Math.round((en - st) / 60000);
  const row = (i, l, v) => `<div class="rvrow"><span>${i}</span><div><small>${l}</small><b>${v}</b></div></div>`;
  shell(`<div class="card rv">
    <p class="rvwho"><b>${esc((d.person.emoji ? d.person.emoji + ' ' : '') + d.person.name)}</b> souhaite te voir</p>
    ${row('✨', 'Pour', esc((d.emoji ? d.emoji + ' ' : '') + (d.title || 'RDV')))}
    ${row('📅', 'Quand', `${esc(fmtDay(st))}<br>${hm(minOf(st))} → ${hm(minOf(en))}${ymd(en) !== ymd(st) && minOf(en) > 0 ? ' (lendemain)' : ''} · ${esc(mins < 60 ? mins + ' min' : Math.floor(mins / 60) + ' h' + (mins % 60 ? pad(mins % 60) : ''))}`)}
    ${d.place ? row('📍', 'Où', `${esc(d.place)}${d.address ? `<br><a href="${esc(mapsUrl(d.address))}" target="_blank" rel="noopener">${esc(d.address)}</a>` : ''}`) : ''}
    ${d.note ? row('💬', 'Son petit mot', esc(d.note)) : ''}
    <p class="err" id="rverr"></p>
    <div class="rvbtns"><button class="btn ok${hint === 'accept' ? ' pulse' : ''}" data-r="confirmed">✅ Accepter</button><button class="btn no${hint === 'decline' ? ' pulse' : ''}" data-r="declined">Refuser</button></div>
  </div>`);
  app.querySelectorAll('[data-r]').forEach((btn) => btn.addEventListener('click', async () => {
    app.querySelectorAll('[data-r]').forEach((x) => (x.disabled = true));
    const res = await call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: token, decision: btn.dataset.r }) });
    if (res.ok) {
      history.replaceState(null, '', location.pathname);
      return shell(`<div class="card"><p class="rvdone">${btn.dataset.r === 'confirmed' ? '✅' : '👋'}</p><p><b>${btn.dataset.r === 'confirmed' ? 'Demande acceptée !' : 'Demande refusée.'}</b></p><p class="mute">${esc(d.person.name)} est prévenu·e ${btn.dataset.r === 'confirmed' ? 'et le RDV est ajouté à l’agenda.' : '.'}</p></div>`);
    }
    document.getElementById('rverr').textContent = res.data.error || 'Une erreur est survenue.';
    app.querySelectorAll('[data-r]').forEach((x) => (x.disabled = false));
  }));
}

/* ---------------------------------------------------------------- démarrage */
async function boot() {
  const rv = new URLSearchParams(location.search).get('review');
  if (rv && !isDemo) return reviewPage(rv, new URLSearchParams(location.search).get('d'));
  try { S.api = await createApi(); } catch (e) { app.innerHTML = `<div class="login"><p class="err">Impossible de démarrer : ${esc(e.message)}</p></div>`; return; }
  S.mustSetPw = S.api.needsPassword;
  S.api.onAuth((ev) => { if (ev === 'PASSWORD_RECOVERY') { S.mustSetPw = true; if (!S.profile) render(); } });
  try {
    if (!S.mustSetPw && (await S.api.getSession())) await enter();
    else { await new Promise((r) => setTimeout(r, S.mustSetPw ? 600 : 0)); render(); }
  } catch (e) { console.error(e); render(); }
  const g = new URLSearchParams(location.search).get('gcal');
  if (g) {
    history.replaceState(null, '', location.pathname);
    if (S.profile) { S.tab = 'account'; render(); }
    setTimeout(() => toast(g === 'ok' ? 'Google Agenda connecté ✅' : g === 'denied' ? 'Connexion Google annulée.' : 'La connexion Google a échoué. Réessaie.', g !== 'ok'), 400);
  }
  setInterval(refresh, 60000);
  document.addEventListener('visibilitychange', () => !document.hidden && refresh());
  if ('serviceWorker' in navigator) {
    const had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then((reg) => {
      document.addEventListener('visibilitychange', () => !document.hidden && reg.update());
    }).catch(() => {});
    // Mise à jour automatique de l'appli : dès qu'une nouvelle version est servie, on recharge
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !S.sheet && !editing()) location.reload(); });
  }
}
boot();
