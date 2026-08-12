-- Poker Ledger schema. Idempotent: safe to run repeatedly.
-- The {{schema}} placeholder is substituted by src/migrate.js from DB_SCHEMA.

create schema if not exists {{schema}};

create table if not exists {{schema}}.players (
  id          uuid primary key default gen_random_uuid(),
  name        text        not null check (length(btrim(name)) > 0),
  archived    boolean     not null default false,
  created_at  timestamptz not null default now()
);

-- Names are unique case-insensitively so "Raj" and "raj" can't both exist.
create unique index if not exists players_name_key
  on {{schema}}.players (lower(btrim(name)));

create table if not exists {{schema}}.games (
  id          uuid primary key default gen_random_uuid(),
  played_at   timestamptz not null default now(),
  note        text,
  created_at  timestamptz not null default now()
);

create table if not exists {{schema}}.game_entries (
  id         uuid primary key default gen_random_uuid(),
  game_id    uuid           not null references {{schema}}.games(id)   on delete cascade,
  player_id  uuid           not null references {{schema}}.players(id) on delete restrict,
  buy_in     numeric(12,2)  not null default 0 check (buy_in  >= 0),
  cash_out   numeric(12,2)  not null default 0 check (cash_out >= 0),
  unique (game_id, player_id)
);

create index if not exists game_entries_game_idx   on {{schema}}.game_entries (game_id);
create index if not exists game_entries_player_idx on {{schema}}.game_entries (player_id);

-- Cash that actually changed hands, settling part of the ledger.
create table if not exists {{schema}}.payments (
  id            uuid primary key default gen_random_uuid(),
  from_player   uuid          not null references {{schema}}.players(id) on delete restrict,
  to_player     uuid          not null references {{schema}}.players(id) on delete restrict,
  amount        numeric(12,2) not null check (amount > 0),
  paid_at       timestamptz   not null default now(),
  note          text,
  check (from_player <> to_player)
);

create index if not exists payments_from_idx on {{schema}}.payments (from_player);
create index if not exists payments_to_idx   on {{schema}}.payments (to_player);

-- Debts recorded by hand rather than derived from a game played on this app:
-- backfilled history, a night someone else hosted, a side bet. Semantics are the
-- mirror image of a payment — the debtor's balance goes down, the creditor's up.
create table if not exists {{schema}}.adjustments (
  id           uuid primary key default gen_random_uuid(),
  debtor_id    uuid          not null references {{schema}}.players(id) on delete restrict,
  creditor_id  uuid          not null references {{schema}}.players(id) on delete restrict,
  amount       numeric(12,2) not null check (amount > 0),
  occurred_at  timestamptz   not null default now(),
  note         text,
  created_at   timestamptz   not null default now(),
  check (debtor_id <> creditor_id)
);

create index if not exists adjustments_debtor_idx   on {{schema}}.adjustments (debtor_id);
create index if not exists adjustments_creditor_idx on {{schema}}.adjustments (creditor_id);

-- Singleton row holding the game currently being played, so every phone at the
-- table sees the same buy-ins. Nothing here affects balances until it's finished.
create table if not exists {{schema}}.active_game (
  id          boolean primary key default true check (id),
  started_at  timestamptz not null default now(),
  entries     jsonb       not null default '[]'::jsonb
);

create table if not exists {{schema}}.settings (
  key         text primary key,
  value       jsonb       not null,
  updated_at  timestamptz not null default now()
);

insert into {{schema}}.settings (key, value)
values ('defaultBuyIn', '500'::jsonb)
on conflict (key) do nothing;
