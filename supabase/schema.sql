-- Golden Tool: run once in the Supabase SQL editor.

-- 1) Whole app state per user, as JSON.
create table if not exists public.user_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.user_state enable row level security;
create policy "own state" on public.user_state for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 2) Purchases, written by the Digistore24 webhook (service role) and read by the buyer (by email).
create table if not exists public.entitlements (
  id bigserial primary key,
  email text not null,
  product text not null check (product in ('all','debts','goals','reports','lifetime')),
  status text not null default 'active' check (status in ('active','refunded')),
  order_id text,
  created_at timestamptz not null default now(),
  unique (email, product, order_id)
);
create index if not exists entitlements_email on public.entitlements (lower(email));
alter table public.entitlements enable row level security;
create policy "read own entitlements" on public.entitlements for select
  using (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));
-- No insert/update policy for users: only the service role (webhook) writes.

-- 3) Leads of The Sacred Test (thesacredtest.com/thrive), written by the sacred-lead function and read by digistore-ipn.
--    Email trimmed and in lowercase; the newest first name wins. No policy at all: only the service role reads or writes.
create table if not exists public.sacred_leads (
  email text primary key,
  name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.sacred_leads enable row level security;

-- 4) Compradores da Library of The Sacred Test (ADR 0004 of sacred-test-site): the Lead who paid (written by digistore-ipn)
--    or an imported buyer. Email trimmed and in lowercase. password_set_at stays null until the Library password is created.
--    import_email_at: when supabase/scripts/library-import.ts emailed an imported buyer their Link de senha (sent once).
--    Only the service role writes; a signed-in buyer reads their own row (the Library shows the name from it). A refunded
--    buyer (digistore-ipn, on a refund, chargeback or missed payment) still reads it: the Library shows them why it is closed.
create table if not exists public.library_buyers (
  email text primary key check (email = lower(btrim(email))),
  name text not null default '',
  status text not null default 'active' check (status in ('active','refunded')),
  source text not null check (source in ('lead','import')),
  order_id text,
  password_set_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.library_buyers add column if not exists import_email_at timestamptz; -- also adds it to an existing table
alter table public.library_buyers enable row level security;
create policy "read own library buyer" on public.library_buyers for select
  using (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));

-- 5) Links de senha: only the SHA-256 (lowercase hex) of each token. A link is valid until used_at is set; library-account
--    sets it on every link of the email when the password is created. No policy at all: only the service role reads or writes.
create table if not exists public.library_password_links (
  id bigserial primary key,
  email text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  used_at timestamptz
);
create index if not exists library_password_links_email on public.library_password_links (email);
alter table public.library_password_links enable row level security;

-- 6) The Supabase Auth account of an email, for library-account: set_password changes the password of an account that
--    already exists (one made in the Golden Tool app included) instead of creating a second one. Service role only.
create or replace function public.library_auth_user_id(p_email text) returns uuid
  language sql stable security definer set search_path = '' as
$$ select id from auth.users where lower(email) = lower(p_email) limit 1 $$;
revoke all on function public.library_auth_user_id(text) from public, anon, authenticated;
grant execute on function public.library_auth_user_id(text) to service_role;

-- 7) Contas of The Sacred Test Library (ADR 0004 of sacred-test-site): the Library's whole state per account, as JSON (the
--    same shape the Library keeps on the phone: Mornings, Seal, Promises, Journal, product marks). Whole-row writes, the
--    last one wins. A signed-in user reads and writes only their own row, and only while the Comprador da Library of the
--    email in their token is active (a refund closes the Conta; the row is kept). Checked by supabase/check-rls.sh.
create table if not exists public.library_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  state jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.library_accounts enable row level security;
create policy "own library account while active" on public.library_accounts for all
  using (auth.uid() = user_id and exists (select 1 from public.library_buyers b
    where b.email = lower(coalesce(auth.jwt() ->> 'email', '')) and b.status = 'active'))
  with check (auth.uid() = user_id and exists (select 1 from public.library_buyers b
    where b.email = lower(coalesce(auth.jwt() ->> 'email', '')) and b.status = 'active'));
