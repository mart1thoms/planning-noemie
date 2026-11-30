# Planning de Noémie ✦

Appli de réservation de créneaux (façon Planity), mobile d'abord, installable sur l'écran d'accueil.

- **Site** : fichiers statiques sur GitHub Pages → `https://planity.noemie.gala-iut-lille.fr`
- **Comptes, base de données, emails, temps réel** : Supabase (gratuit)
- **Agenda Apple** : abonnement iCal (lien personnel) qui se met à jour tout seul
- **Notifications** : push (iPhone, appli ajoutée à l'écran d'accueil) + email à chaque nouvelle demande
- **Mises à jour de l'appli** : automatiques (service worker « réseau d'abord » + rechargement)

Sans configuration, l'appli tourne en **mode démo** (données fictives locales). Pour la tester : `python3 -m http.server` dans ce dossier.

---

## 1. Supabase

1. Ouvre ton projet Supabase › **SQL Editor** › colle tout `supabase/schema.sql` › **Run**.
2. **Authentication › Users › Add user** : crée le compte de Noémie et le tien (email + mot de passe, coche *Auto Confirm*).
3. Passe-vous en admin (SQL Editor) :
   ```sql
   update public.profiles set role = 'admin', full_name = 'Noémie' where email = 'EMAIL_DE_NOEMIE';
   update public.profiles set role = 'admin', full_name = 'Ton prénom' where email = 'TON_EMAIL';
   ```
4. **Authentication › URL Configuration** : *Site URL* = `https://planity.noemie.gala-iut-lille.fr` et ajoute la même URL dans *Redirect URLs*.
5. **Emails d'invitation** : le SMTP par défaut de Supabase est limité à quelques emails par heure. Crée un compte gratuit sur [resend.com](https://resend.com), vérifie ton domaine, puis renseigne **Authentication › SMTP Settings** avec les identifiants SMTP de Resend.
6. Personnalise le texte du mail dans **Authentication › Email Templates › Invite user**.

## 2. Fonctions (Supabase CLI)

```bash
npm i -g supabase
supabase login
supabase link --project-ref TON_PROJECT_REF
npx web-push generate-vapid-keys        # note la clé publique et la clé privée

supabase secrets set \
  SITE_URL=https://planity.noemie.gala-iut-lille.fr \
  WEBHOOK_SECRET=$(openssl rand -hex 24) \
  VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=mailto:ton@email \
  RESEND_API_KEY=re_... MAIL_FROM="Planning <planning@ton-domaine.fr>"

supabase functions deploy invite
supabase functions deploy ical   --no-verify-jwt
supabase functions deploy notify --no-verify-jwt
```
Note la valeur de `WEBHOOK_SECRET` pour l'étape suivante.

**Notifications** : Supabase › **Database › Webhooks › Create**
- Table `bookings`, événements **Insert** et **Update**
- Type *Supabase Edge Functions* → fonction `notify`
- Ajoute l'en-tête HTTP `x-webhook-secret` = ta valeur de `WEBHOOK_SECRET`

## 3. Configurer le site

Dans `js/config.js`, renseigne `SUPABASE_URL`, `SUPABASE_ANON_KEY` (Project Settings › API, clé *anon public*) et `VAPID_PUBLIC_KEY`.

## 4. GitHub Pages + domaine

1. Pousse ce dossier dans un dépôt GitHub (branche `main`).
2. **Settings › Pages** : Source = *Deploy from a branch* › `main` / `/ (root)`. Le fichier `CNAME` est déjà là. Coche *Enforce HTTPS* une fois le DNS actif.
3. Chez ton hébergeur DNS, ajoute un enregistrement **CNAME** pour `planity.noemie` (dans la zone `gala-iut-lille.fr`) vers `TON_PSEUDO_GITHUB.github.io`.

## 5. Utilisation

- **Noémie / toi (admin)** : onglet *Dispos* pour la semaine type et les exceptions, *Potes* pour inviter (prénom + email → le ou la pote reçoit un mail pour choisir son mot de passe), *Demandes* pour accepter ou refuser. Le bouton « ＋ Ajouter » sur un jour crée un RDV pour quelqu'un ou un blocage perso.
- **Potes** : voient les dispos et les créneaux « occupés » (sans détail), réservent sur mesure (début/fin libres dans une plage dispo) et suivent leurs demandes. Ils ne voient jamais les RDV des autres.
- **Agenda Apple** : onglet *Compte* › « S'abonner dans Calendrier ». Admins : tous les RDV (« ⏳ À valider » pour les demandes en attente). Potes : leurs propres RDV. Apple rafraîchit l'abonnement toutes les 15 min à quelques heures selon l'iPhone.
- **Notifications sur iPhone** : ouvrir le site dans Safari › Partager › *Sur l'écran d'accueil*, puis ouvrir l'appli › *Compte* › *Activer les notifications* (iOS 16.4 minimum).

## Google Agenda (synchro automatique)

Chaque RDV confirmé est écrit dans le Google Agenda de la personne concernée (admins : tous les RDV, demandes en attente comprises) en quelques secondes, et supprimé en cas d'annulation. L'autorisation se fait une fois, dans un onglet du navigateur (Compte › Connecter Google Agenda). Le jeton Google reste côté serveur (table `google_connections`, inaccessible depuis le site).

1. Console Google Cloud : créer un projet, activer **Google Calendar API**, configurer l'écran de consentement (Externe), puis créer un **ID client OAuth « Application Web »** avec l'URI de redirection `https://<projet>.supabase.co/functions/v1/gcal/callback`.
2. Secrets Supabase (Project Settings › Edge Functions › Secrets) : `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (+ `GCAL_STATE_SECRET`, aléatoire).
3. `supabase functions deploy gcal --no-verify-jwt`, puis le déclencheur `notify_booking` de la base appelle `notify` et `gcal` à chaque changement de RDV.

En mode « Test » de Google, l'autorisation expire au bout de 7 jours : passer l'appli en « Production » (écran de consentement) pour éviter de se reconnecter chaque semaine.

## Emails (Resend)

- **Invitations / mot de passe oublié** : modèles dans `supabase/emails/` (à coller dans Authentication › Email Templates ; nécessite un SMTP personnalisé, ex. Resend).
- **Nouvelle demande** : la fonction `notify` envoie à chaque admin un email avec boutons *Accepter / Refuser* (liens signés valables 14 jours → page de confirmation du site → fonction `booking-action`). Secrets : `RESEND_API_KEY`, `MAIL_FROM`, `REVIEW_SECRET`.
- Tant qu'aucun domaine n'est vérifié chez Resend, l'expéditeur `onboarding@resend.dev` ne peut écrire qu'à l'adresse du compte Resend. Vérifier un domaine puis changer `MAIL_FROM` et l'expéditeur SMTP de Supabase.

## Sécurité

Les règles d'accès sont dans la base (RLS) : un·e pote ne peut lire que ses propres réservations, ne peut créer que des demandes « en attente » dans les dispos, et seuls les admins modifient dispos, comptes et statuts. Un trigger SQL refuse aussi les chevauchements. La clé `anon` dans `config.js` peut être publique ; ne mets **jamais** la clé `service_role` dans le site.
