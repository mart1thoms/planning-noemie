-- =====================================================================
--  Planning de Noémie — schéma Supabase
--  À coller en entier dans Supabase > SQL Editor > Run
-- =====================================================================
create extension if not exists pgcrypto;

-- ---------- Profils (un par compte) ----------
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  full_name   text not null default '',
  role        text not null default 'friend' check (role in ('admin','friend')),
  color       text not null default '#2563eb',
  ical_token  uuid not null default gen_random_uuid() unique,
  created_at  timestamptz not null default now()
);

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- Crée le profil automatiquement à chaque nouveau compte (invitation)
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  palette text[] := array['#1d4ed8','#0ea5e9','#6366f1','#0891b2','#3b82f6','#4338ca','#38bdf8','#0369a1'];
  n int;
begin
  select count(*) into n from public.profiles;
  insert into public.profiles (id, email, full_name, color)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)),
          palette[1 + (n % array_length(palette,1))]);
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- Disponibilités (la personne est dispo sur des plages, pas « ouverte/fermée ») ----------
create table if not exists public.availability_rules (   -- plages récurrentes
  id         bigint generated always as identity primary key,
  weekday    smallint not null check (weekday between 1 and 7),  -- 1 = lundi … 7 = dimanche
  start_time time not null,
  end_time   time not null check (end_time > start_time)
);

create table if not exists public.availability_exceptions (   -- cas particuliers : 'closed' = pas dispo, 'open' = dispo en plus
  id         bigint generated always as identity primary key,
  day        date not null,
  kind       text not null check (kind in ('open','closed')),
  start_time time,                      -- null + closed = toute la journée
  end_time   time,
  note       text
);

-- ---------- Réservations ----------
create table if not exists public.bookings (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.profiles(id) on delete cascade,
  kind       text not null default 'booking' check (kind in ('booking','block')),
  title      text,
  note       text,
  start_at   timestamptz not null,
  end_at     timestamptz not null check (end_at > start_at),
  status     text not null default 'pending'
             check (status in ('pending','confirmed','declined','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists bookings_start_idx on public.bookings(start_at);

-- Garde-fou côté serveur : pas de chevauchement, et les potes ne réservent que dans les dispos
create or replace function public.check_booking() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  tz constant text := 'Europe/Paris';
  d date; d2 date; lt_s time; lt_e time;
begin
  new.updated_at := now();
  if new.status in ('declined','cancelled') then return new; end if;
  if tg_op = 'UPDATE' and old.start_at = new.start_at and old.end_at = new.end_at then
    return new;   -- simple changement de statut
  end if;

  if exists (select 1 from public.bookings b
             where b.id <> new.id and b.status in ('pending','confirmed')
               and tstzrange(b.start_at, b.end_at) && tstzrange(new.start_at, new.end_at)) then
    raise exception 'Ce créneau est déjà pris.';
  end if;

  if not public.is_admin() then
    if new.start_at < now() then raise exception 'Ce créneau est déjà passé.'; end if;
    d  := (new.start_at at time zone tz)::date;
    d2 := (new.end_at   at time zone tz)::date;
    lt_s := (new.start_at at time zone tz)::time;
    lt_e := (new.end_at   at time zone tz)::time;
    if d2 <> d then
      if d2 = d + 1 and lt_e = time '00:00' then lt_e := time '23:59:59';
      else raise exception 'Le créneau doit tenir sur une seule journée.'; end if;
    end if;

    if exists (select 1 from public.availability_exceptions x
               where x.day = d and x.kind = 'closed'
                 and (x.start_time is null or (x.start_time < lt_e and x.end_time > lt_s))) then
      raise exception 'Noémie n''est pas disponible à ce moment-là.';
    end if;

    if not (
      exists (select 1 from public.availability_rules r
              where r.weekday = extract(isodow from d) and r.start_time <= lt_s and r.end_time >= lt_e)
      or exists (select 1 from public.availability_exceptions x
              where x.day = d and x.kind = 'open' and x.start_time <= lt_s and x.end_time >= lt_e)
    ) then
      raise exception 'Ce créneau est en dehors des disponibilités.';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists bookings_check on public.bookings;
create trigger bookings_check before insert or update on public.bookings
  for each row execute function public.check_booking();

-- Créneaux occupés visibles de tous (sans les noms ni les détails)
create or replace function public.busy_slots(from_ts timestamptz, to_ts timestamptz)
returns table (id uuid, start_at timestamptz, end_at timestamptz)
language sql stable security definer set search_path = public as $$
  select id, start_at, end_at from public.bookings
  where status in ('pending','confirmed') and end_at >= from_ts and start_at < to_ts;
$$;
grant execute on function public.busy_slots(timestamptz, timestamptz) to authenticated;

-- ---------- Abonnements aux notifications push ----------
create table if not exists public.push_subscriptions (
  id       bigint generated always as identity primary key,
  user_id  uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique,
  p256dh   text not null,
  auth     text not null
);

-- ---------- Sécurité (RLS) ----------
alter table public.profiles                enable row level security;
alter table public.availability_rules      enable row level security;
alter table public.availability_exceptions enable row level security;
alter table public.bookings                enable row level security;
alter table public.push_subscriptions      enable row level security;

create policy "profiles: lire le sien ou tout si admin" on public.profiles
  for select using (id = auth.uid() or public.is_admin());
create policy "profiles: admin modifie" on public.profiles
  for update using (public.is_admin()) with check (public.is_admin());

create policy "dispos: tout le monde lit" on public.availability_rules
  for select to authenticated using (true);
create policy "dispos: admin écrit" on public.availability_rules
  for all using (public.is_admin()) with check (public.is_admin());
create policy "exceptions: tout le monde lit" on public.availability_exceptions
  for select to authenticated using (true);
create policy "exceptions: admin écrit" on public.availability_exceptions
  for all using (public.is_admin()) with check (public.is_admin());

create policy "bookings: lire les siennes ou tout si admin" on public.bookings
  for select using (user_id = auth.uid() or public.is_admin());
create policy "bookings: créer" on public.bookings
  for insert with check (public.is_admin()
    or (user_id = auth.uid() and status = 'pending' and kind = 'booking'));
create policy "bookings: modifier" on public.bookings
  for update using (public.is_admin() or user_id = auth.uid())
  with check (public.is_admin() or (user_id = auth.uid() and status = 'cancelled'));
create policy "bookings: admin supprime" on public.bookings
  for delete using (public.is_admin());

create policy "push: les siens" on public.push_subscriptions
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------- Mises à jour en direct ----------
alter publication supabase_realtime add table public.bookings;
alter publication supabase_realtime add table public.availability_rules;
alter publication supabase_realtime add table public.availability_exceptions;

-- ---------- Dispos par défaut (modifiables dans l'appli) ----------
insert into public.availability_rules (weekday, start_time, end_time)
select * from (values (1,'14:00'::time,'18:00'::time),(2,'10:00','12:00'),(2,'14:00','19:00'),
                      (3,'09:00','13:00'),(4,'14:00','18:00'),(6,'10:00','16:00')) v
where not exists (select 1 from public.availability_rules);

-- ---------- Droits d'accès (nécessaires pour les projets Supabase récents) ----------
-- La sécurité réelle est assurée par les règles RLS ci-dessus.
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.profiles, public.availability_rules,
  public.availability_exceptions, public.bookings, public.push_subscriptions to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.busy_slots(timestamptz, timestamptz) to authenticated;
grant usage on schema public to service_role;   -- utilisé par les fonctions serveur (ical, invite, notify…)
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;

-- ---------- Google Agenda (synchro automatique) ----------
alter table public.profiles add column if not exists google_connected boolean not null default false;
create table if not exists public.google_connections (
  user_id       uuid primary key references public.profiles(id) on delete cascade,
  refresh_token text not null,
  connected_at  timestamptz not null default now()
);
alter table public.google_connections enable row level security;  -- aucune règle : réservé au serveur
revoke all on public.google_connections from anon, authenticated;
grant all on public.google_connections to service_role;

-- ---------- Emojis (personnalisables) ----------
alter table public.profiles add column if not exists emoji text not null default '';
alter table public.bookings add column if not exists emoji text;
alter table public.profiles drop constraint if exists profiles_emoji_len;
alter table public.profiles add constraint profiles_emoji_len check (char_length(emoji) <= 8);
alter table public.bookings drop constraint if exists bookings_emoji_len;
alter table public.bookings add constraint bookings_emoji_len check (emoji is null or char_length(emoji) <= 8);

-- ---------- Lieux des RDV ----------
alter table public.profiles add column if not exists address text not null default '';
alter table public.profiles drop constraint if exists profiles_address_len;
alter table public.profiles add constraint profiles_address_len check (char_length(address) <= 300);

create table if not exists public.settings (key text primary key, value text not null default '');
alter table public.settings enable row level security;
drop policy if exists "settings: admin" on public.settings;
create policy "settings: admin" on public.settings for all using (public.is_admin()) with check (public.is_admin());
grant select, insert, update, delete on public.settings to authenticated;
grant all on public.settings to service_role;

alter table public.bookings add column if not exists place_kind text;
alter table public.bookings add column if not exists location text;
alter table public.bookings drop constraint if exists bookings_place_kind_chk;
alter table public.bookings add constraint bookings_place_kind_chk check (place_kind is null or place_kind in ('noemie','friend','custom'));
alter table public.bookings drop constraint if exists bookings_location_len;
alter table public.bookings add constraint bookings_location_len check (location is null or char_length(location) <= 300);

-- L'adresse de « Chez Noémie » / « Chez le pote » n'est révélée qu'une fois le RDV confirmé
create or replace function public.resolve_location() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.place_kind = 'noemie' then
    new.location := case when new.status = 'confirmed' then nullif((select value from public.settings where key = 'noemie_address'), '') end;
  elsif new.place_kind = 'friend' then
    new.location := case when new.status = 'confirmed' then nullif((select address from public.profiles where id = new.user_id), '') end;
  elsif new.place_kind is null and tg_op = 'INSERT' then
    new.location := null;
  end if;
  return new;
end $$;
drop trigger if exists bookings_location on public.bookings;
create trigger bookings_location before insert or update on public.bookings
  for each row execute function public.resolve_location();

-- Chacun peut enregistrer sa propre adresse (sans pouvoir toucher à son rôle)
create or replace function public.set_my_address(addr text) returns void
language sql security definer set search_path = public as $$
  update public.profiles set address = left(coalesce(addr, ''), 300) where id = auth.uid();
$$;
revoke all on function public.set_my_address(text) from public, anon;
grant execute on function public.set_my_address(text) to authenticated;

-- ---------- Couleurs : palette Google Agenda ----------
-- Nouveaux comptes : couleurs alternées parmi celles de Google Agenda
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  palette text[] := array['#039be5','#3f51b5','#7986cb','#33b679','#0b8043','#8e24aa','#e67c73','#d50000','#f4511e','#f6bf26'];
  n int;
begin
  select count(*) into n from public.profiles;
  insert into public.profiles (id, email, full_name, color)
  values (new.id, new.email,
          coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)),
          palette[1 + (n % array_length(palette,1))]);
  return new;
end $$;
-- Comptes existants : ancienne teinte -> couleur Google équivalente
update public.profiles set color = case color
  when '#1d4ed8' then '#3f51b5' when '#0ea5e9' then '#039be5' when '#6366f1' then '#7986cb' when '#0891b2' then '#33b679'
  when '#3b82f6' then '#039be5' when '#4338ca' then '#8e24aa' when '#38bdf8' then '#7986cb' when '#0369a1' then '#0b8043' else color end;

-- ---------- RDV pouvant finir le lendemain ----------
-- Un RDV peut finir le lendemain (24 h maximum). Les invité·es doivent rester dans les dispos de CHAQUE journée touchée.
create or replace function public.slot_ok(d date, a int, b int) returns boolean
language sql stable as $$
  select not exists (
           select 1 from public.availability_exceptions x
           where x.day = d and x.kind = 'closed'
             and (x.start_time is null or (extract(epoch from x.start_time)/60 < b and extract(epoch from x.end_time)/60 > a)))
     and (
       exists (select 1 from public.availability_rules r
               where r.weekday = extract(isodow from d)
                 and extract(epoch from r.start_time)/60 <= a
                 and (case when extract(epoch from r.end_time)/60 >= 1439 then 1440 else extract(epoch from r.end_time)/60 end) >= b)
       or exists (select 1 from public.availability_exceptions x
               where x.day = d and x.kind = 'open'
                 and extract(epoch from x.start_time)/60 <= a
                 and (case when extract(epoch from x.end_time)/60 >= 1439 then 1440 else extract(epoch from x.end_time)/60 end) >= b));
$$;

create or replace function public.check_booking() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  tz constant text := 'Europe/Paris';
  s_loc timestamp; e_loc timestamp; d date; s_min int; e_min int;
begin
  new.updated_at := now();
  if new.status in ('declined','cancelled') then return new; end if;
  if tg_op = 'UPDATE' and old.start_at = new.start_at and old.end_at = new.end_at then
    return new;   -- simple changement de statut
  end if;

  if exists (select 1 from public.bookings b
             where b.id <> new.id and b.status in ('pending','confirmed')
               and tstzrange(b.start_at, b.end_at) && tstzrange(new.start_at, new.end_at)) then
    raise exception 'Ce créneau est déjà pris.';
  end if;

  if not public.is_admin() then
    if new.start_at < now() then raise exception 'Ce créneau est déjà passé.'; end if;
    s_loc := new.start_at at time zone tz;
    e_loc := new.end_at   at time zone tz;
    d := s_loc::date;
    s_min := extract(hour from s_loc) * 60 + extract(minute from s_loc);
    e_min := (e_loc::date - d) * 1440 + extract(hour from e_loc) * 60 + extract(minute from e_loc);
    if e_min - s_min > 1440 then raise exception 'La durée maximale est de 24 h.'; end if;
    if not public.slot_ok(d, s_min, least(e_min, 1440))
       or (e_min > 1440 and not public.slot_ok(d + 1, 0, e_min - 1440)) then
      raise exception 'Ce créneau est en dehors des disponibilités.';
    end if;
  end if;
  return new;
end $$;
