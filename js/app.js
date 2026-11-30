import { createApi, isDemo } from './api.js';
import { esc, ymd, parseYmd, addDays, mondayOf, hm, toMin, minOf, atMin, windowsFor, subtract, fmtDay, fmtRange, DAYS, pad } from './util.js';

const PALETTE = ['#1d4ed8', '#0ea5e9', '#6366f1', '#0891b2', '#3b82f6', '#4338ca', '#38bdf8', '#0369a1'];
const H0 = 7, H1 = 22, PX = 48; // frise horaire : 7h → 22h, 48 px / heure
const STATUS = { pending: 'En attente', confirmed: 'Confirmé', declined: 'Refusé', cancelled: 'Annulé' };
const isActive = (b) => b.status === 'pending' || b.status === 'confirmed';

const S = {
  api: null, profile: null, isAdmin: false, tab: 'planning', weekOffset: 0, sel: ymd(new Date()),
  rules: [], exc: [], bookings: [], busy: [], profiles: [], sheet: null, mustSetPw: false, loginMode: 'login',
};
const app = document.getElementById('app');
const today = () => new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());

/* ---------------------------------------------------------------- données */
async function loadAll() {
  const a = S.api, from = addDays(today(), -14), to = addDays(today(), 150);
  const [rules, exc, bookings, busy, profiles] = await Promise.all([
    a.listRules(), a.listExceptions(), a.listBookings(from, to),
    S.isAdmin ? [] : a.listBusy(from, to), S.isAdmin ? a.listProfiles() : [],
  ]);
  const mine = new Set(bookings.map((b) => b.id));
  Object.assign(S, { rules, exc, bookings, busy: busy.filter((b) => !mine.has(b.id)), profiles });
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
const span = (b) => { const s = new Date(b.start_at), e = new Date(b.end_at); return [minOf(s), ymd(s) === ymd(e) ? minOf(e) : 1440]; };

function dayEvents(d) {
  const ds = ymd(d);
  const mine = S.bookings.filter((b) => isActive(b) && sameDay(b.start_at, ds));
  const others = S.busy.filter((b) => sameDay(b.start_at, ds)).map((b) => ({ ...b, other: true }));
  return [...mine, ...others].sort((a, b) => a.start_at.localeCompare(b.start_at));
}
function freeGaps(d) {
  if (d < today()) return [];
  let g = windowsFor(d, S.rules, S.exc);
  if (ymd(d) === ymd(new Date())) { const n = new Date(); g = subtract(g, [0, Math.ceil((minOf(n) + 1) / 15) * 15]); }
  for (const e of dayEvents(d)) g = subtract(g, span(e));
  return g.filter(([s, e]) => e - s >= 15);
}
const totalWindow = (d) => windowsFor(d, S.rules, S.exc).reduce((t, [s, e]) => t + e - s, 0);
const heat = (d) => {
  const tot = totalWindow(d);
  if (!tot) return 'none';
  const r = freeGaps(d).reduce((t, [s, e]) => t + e - s, 0) / tot;
  return r <= 0 ? 'full' : r < 0.34 ? 'f1' : r < 0.67 ? 'f2' : r < 1 ? 'f3' : 'f4';
};

/* ---------------------------------------------------------------- rendu */
function render() {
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
  const ds = ymd(d), wins = windowsFor(d, S.rules, S.exc), top = (m) => ((m - H0 * 60) * PX) / 60;
  const clamp = ([s, e]) => [Math.max(s, H0 * 60), Math.min(e, H1 * 60)];
  const hours = Array.from({ length: H1 - H0 + 1 }, (_, i) => `<span style="top:${i * PX}px">${pad(H0 + i)}h</span>`).join('');
  const bands = wins.map(clamp).filter(([s, e]) => e > s).map(([s, e]) => `<div class="band" style="top:${top(s)}px;height:${top(e) - top(s)}px"><small>Dispo</small></div>`).join('');
  const evs = dayEvents(d).map((e) => {
    const [s, en] = clamp(span(e)); if (en <= s) return '';
    const st = `top:${top(s)}px;height:${Math.max(top(en) - top(s), 22)}px;--c:${esc(e.kind === 'block' ? '#0b1f4d' : e.color || '#64748b')}`;
    if (e.other) return `<div class="ev busy" style="${st}"><b>Occupé</b></div>`;
    const label = e.kind === 'block' ? e.title || 'Indisponible' : `${S.isAdmin ? e.name + ' · ' : ''}${e.title || 'RDV'}`;
    return `<div class="ev ${e.status === 'pending' ? 'pend' : ''}" style="${st}" data-a="evt" data-v="${e.id}"><b>${esc(label)}</b><small>${hm(span(e)[0])}–${hm(span(e)[1])}${e.status === 'pending' ? ' · en attente' : ''}</small></div>`;
  }).join('');
  const now = ds === ymd(new Date()) && minOf(new Date()) >= H0 * 60 && minOf(new Date()) <= H1 * 60 ? `<div class="now" style="top:${top(minOf(new Date()))}px"></div>` : '';
  return `<div class="tlwrap"><div class="hours" style="height:${(H1 - H0) * PX}px">${hours}</div>
    <div class="tl" data-a="tl" style="height:${(H1 - H0) * PX}px">${bands}${evs}${now}</div></div>`;
}

/* ---- Réservation (feuille modale) ---- */
function sheetView() {
  const sh = S.sheet, admin = S.isAdmin;
  return `<div class="overlay" data-a="closesheet"><form class="sheet" data-f="booking" onclick="event.stopPropagation()">
    <div class="between"><h2>${admin ? 'Ajouter au planning' : 'Réserver un créneau'}</h2><button type="button" class="icon" data-a="closesheet">✕</button></div>
    ${admin ? `<label>Type<select name="kind"><option value="booking">RDV pour un·e pote</option><option value="block">Blocage perso (indisponible)</option></select></label>
      <label>Pote<select name="user">${S.profiles.map((p) => `<option value="${p.id}">${esc(p.full_name)}</option>`).join('')}</select></label>` : ''}
    <label>Jour<input type="date" name="day" value="${sh.day}" required></label>
    <div class="two"><label>Début<input type="time" name="start" step="900" value="${sh.start}" required></label>
      <label>Fin<input type="time" name="end" step="900" value="${sh.end}" required></label></div>
    <label>${admin ? 'Titre' : 'Pour quoi ?'}<input name="title" maxlength="80" placeholder="${admin ? 'Ex. Café, Dentiste…' : 'Ex. Café, aide, sortie…'}"></label>
    <label>Un petit mot (optionnel)<textarea name="note" rows="2" maxlength="300"></textarea></label>
    <p class="err" id="sheeterr"></p>
    <button class="btn">${admin ? 'Enregistrer' : 'Envoyer la demande'}</button>
    ${admin ? '' : '<p class="mute center">Noémie recevra une notification et validera ta demande.</p>'}</form><p class="legal"><a href="confidentialite.html">Confidentialité</a><a href="conditions.html">Conditions d’utilisation</a></p></div>`;
}
function openSheet(day, start, end) {
  const d = parseYmd(day);
  if (start == null) {
    const g = freeGaps(d)[0];
    [start, end] = g ? [g[0], Math.min(g[0] + 60, g[1])] : [14 * 60, 15 * 60];
  }
  S.sheet = { day, start: hm(start), end: hm(end >= 1440 ? 1439 : end) };
  render();
}

/* ---- Demandes / mes RDV ---- */
const bookingCard = (b, actions) => `<div class="bk" style="--c:${esc(b.kind === 'block' ? '#0b1f4d' : b.color || PALETTE[0])}">
  <div class="bkmain"><b>${esc(b.kind === 'block' ? b.title || 'Indisponible' : (S.isAdmin ? b.name + ' · ' : '') + (b.title || 'RDV'))}</b>
    <span>${esc(fmtRange(b))}</span>${b.note ? `<em>« ${esc(b.note)} »</em>` : ''}</div>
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
  <section class="card"><h2>Comptes (${S.profiles.length})</h2>${S.profiles.map((p) => `<div class="friend"><span class="av" style="--c:${esc(p.color)}">${esc(p.full_name[0] || '?')}</span>
    <div class="grow"><b>${esc(p.full_name)}</b><small>${esc(p.email || '')} · ${p.role === 'admin' ? 'admin' : 'pote'}</small>
      <div class="swatches">${PALETTE.map((c) => `<button data-a="color" data-id="${p.id}" data-v="${c}" class="${c === p.color ? 'on' : ''}" style="--c:${c}" aria-label="Couleur"></button>`).join('')}</div></div>
    <div class="col">${p.id !== S.profile.id ? `<button class="link" data-a="role" data-v="${p.id}" data-r="${p.role === 'admin' ? 'friend' : 'admin'}">${p.role === 'admin' ? 'Retirer admin' : 'Passer admin'}</button>` : ''}
      <button class="link" data-a="email" data-v="${p.id}" data-e="${esc(p.email || '')}">Modifier l’email</button></div></div>`).join('')}</section>`;
}

/* ---- Compte ---- */
function accountView() {
  const url = S.api.icalUrl(S.profile);
  const web = url ? url.replace(/^https?:/, 'webcal:') : '';
  const pushOk = 'serviceWorker' in navigator && 'PushManager' in window;
  return `<section class="card"><h2>${esc(S.profile.full_name)}</h2><p class="mute">${esc(S.profile.email || '')}</p></section>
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
    const label = b.kind === 'block' ? b.title || 'Indisponible' : (S.isAdmin ? `${b.name} · ` : 'Noémie · ') + (b.title || 'RDV');
    L.push('BEGIN:VEVENT', `UID:${b.id}@planning-noemie`, `DTSTAMP:${icsDate(new Date().toISOString())}`,
      `DTSTART:${icsDate(b.start_at)}`, `DTEND:${icsDate(b.end_at)}`,
      `SUMMARY:${icsEsc((b.status === 'pending' ? '⏳ À valider · ' : '') + label)}`,
      `STATUS:${b.status === 'pending' ? 'TENTATIVE' : 'CONFIRMED'}`);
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
  const label = b.kind === 'block' ? b.title || 'Indisponible' : (S.isAdmin ? `${b.name} · ` : 'Noémie · ') + (b.title || 'RDV');
  const q = new URLSearchParams({ action: 'TEMPLATE', text: (b.status === 'pending' ? '⏳ À valider · ' : '') + label, dates: `${gcalDate(b.start_at)}/${gcalDate(b.end_at)}`, details: b.note || '' });
  return `https://calendar.google.com/calendar/render?${q}`;
}

const actions = {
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
    const m = Math.round((((y / PX) * 60 + H0 * 60) - 15) / 30) * 30;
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
  async booking(f) {
    const err = document.getElementById('sheeterr'), admin = S.isAdmin, d = parseYmd(f.day.value);
    const s = toMin(f.start.value), e = toMin(f.end.value);
    const bad = (m) => (err.textContent = m);
    if (e <= s) return bad('La fin doit être après le début.');
    if (!admin) {
      if (!windowsFor(d, S.rules, S.exc).some(([ws, we]) => ws <= s && we >= e)) return bad('Ce créneau est en dehors des disponibilités de Noémie.');
      if (atMin(d, s) < new Date()) return bad('Ce créneau est déjà passé.');
    }
    if (dayEvents(d).some((ev) => { const [a, b] = span(ev); return a < e && b > s; })) return bad('Ce créneau est déjà pris.');
    const kind = admin ? f.kind.value : 'booking';
    const body = {
      user_id: admin ? (kind === 'block' ? S.profile.id : f.user.value) : S.profile.id, kind,
      title: f.title.value.trim() || null, note: f.note.value.trim() || null,
      start_at: atMin(d, s).toISOString(), end_at: atMin(d, e).toISOString(), status: admin ? 'confirmed' : 'pending',
    };
    try {
      await S.api.createBooking(body);
      S.sheet = null; S.sel = f.day.value; S.tab = 'planning';
      toast(admin ? 'Ajouté ✅' : 'Demande envoyée ✅ Noémie va la valider.');
      await loadAll(); render();
    } catch (x) { bad(x.message); }
  },
};
app.addEventListener('submit', (ev) => {
  const f = ev.target, name = f.dataset.f;
  if (!forms[name]) return;
  ev.preventDefault();
  forms[name](f);
});

/* ---------------------------------------------------------------- démarrage */
async function boot() {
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
