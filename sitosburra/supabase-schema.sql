-- =====================================================================
-- Contatore 3 iPhone — Schema Supabase (Realtime + sicuro senza login)
-- =====================================================================
-- Come usarlo:
-- 1. Apri il tuo progetto Supabase -> "SQL Editor" -> "New query"
-- 2. Incolla TUTTO questo file e premi "Run"
-- 3. Copia URL e Publishable/Anon Key in config.js
-- =====================================================================

-- 1. Tabella pubblica dei giocatori (NESSUN token segreto esposto)
create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  name_key text generated always as (lower(btrim(name))) stored,
  slot smallint not null unique check (slot between 1 and 3),
  count bigint not null default 0 check (count >= 0),
  created_at timestamptz not null default now(),
  last_pressed_at timestamptz,
  constraint players_name_length check (char_length(btrim(name)) between 1 and 20),
  constraint players_name_key_unique unique (name_key)
);

-- 2. Tabella privata che lega il token del dispositivo al giocatore
--    (salviamo solo l'hash SHA-256 del token; accesso bloccato ai client)
create table if not exists public.player_devices (
  token_hash text primary key,
  player_id uuid not null unique references public.players(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- 3. Row Level Security: lettura pubblica della classifica, zero scritture dirette
alter table public.players enable row level security;
alter table public.player_devices enable row level security;

drop policy if exists "Lettura pubblica classifica" on public.players;
create policy "Lettura pubblica classifica"
  on public.players
  for select
  to anon, authenticated
  using (true);

-- Permessi minimi: nessun INSERT/UPDATE/DELETE diretto da browser
revoke all on public.players from anon, authenticated, public;
grant select on public.players to anon, authenticated;
revoke all on public.player_devices from anon, authenticated, public;

-- 4. Funzione: recupera il giocatore associato a questo dispositivo
create or replace function public.get_my_player(p_device_token text)
returns public.players
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hash text;
  v_player public.players;
begin
  if p_device_token is null or char_length(p_device_token) < 16 or char_length(p_device_token) > 128 then
    return null;
  end if;

  v_hash := encode(sha256(convert_to(p_device_token, 'UTF8')), 'hex');

  select p.*
    into v_player
  from public.player_devices d
  join public.players p on p.id = d.player_id
  where d.token_hash = v_hash;

  return v_player;
end;
$$;

-- 5. Funzione: registra un nuovo dispositivo (massimo 3 utenti totali)
create or replace function public.register_player(p_name text, p_device_token text)
returns public.players
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_clean_name text;
  v_name_key text;
  v_hash text;
  v_existing public.players;
  v_next_slot smallint;
  v_created public.players;
begin
  if p_device_token is null or char_length(p_device_token) < 16 or char_length(p_device_token) > 128 then
    raise exception 'INVALID_TOKEN';
  end if;

  -- Normalizza spazi multipli e caratteri di controllo
  v_clean_name := btrim(regexp_replace(coalesce(p_name, ''), '[[:cntrl:][:space:]]+', ' ', 'g'));
  if char_length(v_clean_name) < 1 or char_length(v_clean_name) > 20 then
    raise exception 'INVALID_NAME';
  end if;

  v_name_key := lower(v_clean_name);
  v_hash := encode(sha256(convert_to(p_device_token, 'UTF8')), 'hex');

  -- Lock transazionale per impedire registrazioni simultanee oltre i 3 posti
  perform pg_advisory_xact_lock(73829104);

  -- Se il dispositivo è già registrato, restituisci lo stesso giocatore (idempotente)
  select p.*
    into v_existing
  from public.player_devices d
  join public.players p on p.id = d.player_id
  where d.token_hash = v_hash;

  if found then
    return v_existing;
  end if;

  -- Impedisci nomi duplicati tra dispositivi diversi
  if exists (select 1 from public.players where name_key = v_name_key) then
    raise exception 'NAME_TAKEN';
  end if;

  -- Trova il primo slot libero tra 1, 2 e 3
  select s.slot
    into v_next_slot
  from generate_series(1, 3) as s(slot)
  where not exists (select 1 from public.players p where p.slot = s.slot)
  order by s.slot
  limit 1;

  if v_next_slot is null then
    raise exception 'LIMIT_REACHED';
  end if;

  insert into public.players (name, slot, count)
  values (v_clean_name, v_next_slot, 0)
  returning * into v_created;

  insert into public.player_devices (token_hash, player_id)
  values (v_hash, v_created.id);

  return v_created;
end;
$$;

-- 6. Funzione: incrementa di +1 in modo atomico solo per il proprietario del token
create or replace function public.increment_player(p_device_token text)
returns public.players
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hash text;
  v_updated public.players;
begin
  if p_device_token is null or char_length(p_device_token) < 16 or char_length(p_device_token) > 128 then
    raise exception 'INVALID_TOKEN';
  end if;

  v_hash := encode(sha256(convert_to(p_device_token, 'UTF8')), 'hex');

  update public.players p
     set count = p.count + 1,
         last_pressed_at = now()
    from public.player_devices d
   where d.token_hash = v_hash
     and d.player_id = p.id
  returning p.* into v_updated;

  if not found then
    raise exception 'PLAYER_NOT_FOUND';
  end if;

  return v_updated;
end;
$$;

-- Permessi RPC: solo le 3 funzioni sicure sono chiamabili dai client
revoke execute on function public.get_my_player(text) from public;
revoke execute on function public.register_player(text, text) from public;
revoke execute on function public.increment_player(text) from public;

grant execute on function public.get_my_player(text) to anon, authenticated;
grant execute on function public.register_player(text, text) to anon, authenticated;
grant execute on function public.increment_player(text) to anon, authenticated;

-- 7. Abilita Supabase Realtime sulla tabella players (aggiornamento istantaneo)
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'players'
  ) then
    alter publication supabase_realtime add table public.players;
  end if;
end;
$$;
