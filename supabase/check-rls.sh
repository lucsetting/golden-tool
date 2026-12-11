#!/usr/bin/env bash
# Checks the row level security of supabase/schema.sql on a throwaway local Postgres (never the real project).
# Stands in for what Supabase provides (auth.users, auth.sessions and auth.refresh_tokens as Supabase Auth makes them,
# auth.uid(), auth.jwt(), the anon/authenticated/service_role roles and their grants), loads schema.sql, then signs in as
# several buyers by setting the JWT claims the way PostgREST does (session_id is the session the token belongs to).
#   bash supabase/check-rls.sh        (needs initdb, pg_ctl and psql on PATH)
set -euo pipefail
cd "$(dirname "$0")"

dir=$(mktemp -d)
trap 'pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
initdb -D "$dir/data" -U postgres -A trust >/dev/null
pg_ctl -D "$dir/data" -o "-k $dir -c listen_addresses=''" -l "$dir/log" -w start >/dev/null
run() { PGOPTIONS='-c client_min_messages=warning' psql -h "$dir" -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

run <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key, email text);
-- As in Supabase Auth: a refresh token belongs to a session and is deleted with it.
create table auth.sessions (id uuid primary key, user_id uuid not null references auth.users(id) on delete cascade);
create table auth.refresh_tokens (id bigserial primary key, token text, user_id varchar(255),
  session_id uuid references auth.sessions(id) on delete cascade);
create function auth.jwt() returns jsonb language sql stable as
  $$ select nullif(current_setting('request.jwt.claims', true), '')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt() ->> 'sub')::uuid $$;
grant usage on schema public, auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
SQL
run -f schema.sql

run -o /dev/null <<'SQL'
insert into auth.users values
  ('00000000-0000-0000-0000-00000000000a', 'maria@example.com'),
  ('00000000-0000-0000-0000-00000000000b', 'joe@example.com'),
  ('00000000-0000-0000-0000-00000000000c', 'ron@example.com'),
  ('00000000-0000-0000-0000-00000000000d', 'app-only@example.com'),
  ('00000000-0000-0000-0000-00000000000e', 'nopass@example.com');
-- One session per account (the token's session_id); 5a is a second one of Maria's.
insert into auth.sessions (id, user_id) select ('00000000-0000-0000-0000-0000000000' || right(id::text, 1) || right(id::text, 1))::uuid, id
  from auth.users;
insert into auth.sessions values ('00000000-0000-0000-0000-00000000005a', '00000000-0000-0000-0000-00000000000a');
insert into auth.refresh_tokens (token, user_id, session_id) select 'r-' || id, user_id::text, id from auth.sessions;
insert into public.library_buyers (email, name, status, source, password_set_at) values
  ('maria@example.com', 'Maria', 'active', 'lead', now()),
  ('joe@example.com', 'Joe', 'active', 'import', now()),
  ('ron@example.com', 'Ron', 'refunded', 'lead', now()),
  ('nopass@example.com', 'Nora', 'active', 'lead', null);
insert into public.library_accounts (user_id, state) values
  ('00000000-0000-0000-0000-00000000000b', '{"journal": "joe"}'),
  ('00000000-0000-0000-0000-00000000000c', '{"journal": "ron"}');

-- What PostgREST runs for POST /rest/v1/library_accounts with "Prefer: resolution=merge-duplicates".
create function pg_temp.save(who uuid, state jsonb) returns void language sql as $$
  insert into public.library_accounts (user_id, state, updated_at) values (who, state, now())
  on conflict (user_id) do update set state = excluded.state, updated_at = excluded.updated_at
$$;
create function pg_temp.denied(statement text) returns boolean language plpgsql as $$
begin
  execute statement;
  return false;
exception when insufficient_privilege then
  return true;
end $$;
create function pg_temp.too_big(statement text) returns boolean language plpgsql as $$
begin
  execute statement;
  return false;
exception when check_violation then
  return true;
end $$;
grant execute on all functions in schema pg_temp to anon, authenticated;

-- Maria, an active Comprador da Library: her own row only.
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000a","session_id":"00000000-0000-0000-0000-0000000000aa","email":"maria@example.com","role":"authenticated"}', false);
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'Maria sees no row before saving';
  assert (select count(*) from public.library_buyers) = 1, 'Maria reads her own purchase row, and only hers';
  perform pg_temp.save('00000000-0000-0000-0000-00000000000a', '{"journal": "first"}');
  perform pg_temp.save('00000000-0000-0000-0000-00000000000a', '{"journal": "second"}');
  assert (select state ->> 'journal' from public.library_accounts) = 'second', 'the last write wins';
  assert (select count(*) from public.library_accounts) = 1, 'Maria sees only her own row';
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000b', '{"journal": "planted"}') $q$),
    'Maria cannot write Joe''s row';
  assert pg_temp.denied($q$ update public.library_accounts set user_id = '00000000-0000-0000-0000-00000000000d' $q$),
    'Maria cannot hand her row to another account';
  update public.library_accounts set state = '{}' where user_id = '00000000-0000-0000-0000-00000000000b';
  delete from public.library_accounts where user_id = '00000000-0000-0000-0000-00000000000b';
  -- A Conta has a size limit: under 512 KB of JSON text.
  assert pg_temp.too_big(format($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000a', %L) $q$,
    jsonb_build_object('journal', repeat('x', 600 * 1024)))), 'a Conta over 512 KB is refused';
  perform pg_temp.save('00000000-0000-0000-0000-00000000000a', jsonb_build_object('journal', repeat('x', 400 * 1024)));
  perform pg_temp.save('00000000-0000-0000-0000-00000000000a', '{"journal": "second"}');
end $$;
reset role;
do $$ begin
  assert (select state ->> 'journal' from public.library_accounts where user_id = '00000000-0000-0000-0000-00000000000b') = 'joe',
    'Joe''s row is untouched by Maria';
end $$;

-- Ron, refunded: his row is still there, but he can neither read nor write it.
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000c","session_id":"00000000-0000-0000-0000-0000000000cc","email":"ron@example.com","role":"authenticated"}', false);
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'a refunded buyer reads nothing';
  assert (select status from public.library_buyers) = 'refunded', 'a refunded buyer still reads his own status';
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000c', '{"journal": "new"}') $q$),
    'a refunded buyer cannot write';
  update public.library_accounts set state = '{}';
  delete from public.library_accounts;
end $$;
reset role;
do $$ begin
  assert (select state ->> 'journal' from public.library_accounts where user_id = '00000000-0000-0000-0000-00000000000c') = 'ron',
    'the refunded buyer could not change his row';
end $$;
set role authenticated;

-- Nora bought but has not created her Library password yet: whoever signed up with her email (sign-up is open for the
-- Golden Tool app) and has a session gets no Conta.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000e","session_id":"00000000-0000-0000-0000-0000000000ee","email":"nopass@example.com","role":"authenticated"}', false);
do $$ begin
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000e', '{}') $q$),
    'no Conta before the Library password exists';
  assert (select count(*) from public.library_buyers) = 0, 'nor the purchase row (name, status) before the password exists';
end $$;
reset role;
insert into public.library_accounts (user_id, state) values ('00000000-0000-0000-0000-00000000000e', '{"journal": "nora"}');
set role authenticated;
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'nothing to read before the Library password exists';
end $$;

-- An account of the Golden Tool app only (no Comprador da Library): no Conta.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000d","session_id":"00000000-0000-0000-0000-0000000000dd","email":"app-only@example.com","role":"authenticated"}', false);
do $$ begin
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000d', '{}') $q$),
    'an account without a Comprador da Library cannot write';
end $$;

-- A token whose email is someone else's than the sub's: the row follows the sub, the purchase follows the email.
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000d","session_id":"00000000-0000-0000-0000-0000000000dd","email":"maria@example.com","role":"authenticated"}', false);
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'the email alone does not open Maria''s row';
end $$;

-- No session at all.
set role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', false);
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'anon reads nothing';
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000a', '{}') $q$), 'anon cannot write';
end $$;
reset role;

-- Maria is refunded later: her Conta closes for her too.
update public.library_buyers set status = 'refunded' where email = 'maria@example.com';
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000a","session_id":"00000000-0000-0000-0000-0000000000aa","email":"maria@example.com","role":"authenticated"}', false);
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'refunded later: reads nothing';
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000a', '{"journal": "after"}') $q$),
    'refunded later: cannot write';
end $$;
reset role;
do $$ begin
  assert (select state ->> 'journal' from public.library_accounts where user_id = '00000000-0000-0000-0000-00000000000a') = 'second',
    'the refunded buyer''s Conta is kept as it was';
end $$;

-- set_password ends every session of the account (library_end_sessions): only the service role may call it.
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000b","session_id":"00000000-0000-0000-0000-0000000000bb","email":"joe@example.com","role":"authenticated"}', false);
do $$ begin
  assert (select state ->> 'journal' from public.library_accounts) = 'joe', 'Joe reads his Conta while his session lives';
  assert pg_temp.denied($q$ select public.library_end_sessions('00000000-0000-0000-0000-00000000000a') $q$),
    'a signed-in user cannot end sessions';
  assert pg_temp.denied($q$ select public.library_auth_user_id('maria@example.com') $q$), 'nor look up an account';
end $$;
set role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', false);
do $$ begin
  assert pg_temp.denied($q$ select public.library_end_sessions('00000000-0000-0000-0000-00000000000b') $q$),
    'anon cannot end sessions';
end $$;
set role service_role;
select public.library_end_sessions('00000000-0000-0000-0000-00000000000b');
reset role;
do $$ begin
  assert not exists (select 1 from auth.sessions where user_id = '00000000-0000-0000-0000-00000000000b'), 'Joe''s sessions ended';
  assert not exists (select 1 from auth.refresh_tokens where user_id = '00000000-0000-0000-0000-00000000000b'),
    'their refresh tokens went with them';
  assert (select count(*) from auth.sessions where user_id = '00000000-0000-0000-0000-00000000000a') = 2,
    'other accounts keep their sessions';
end $$;
-- Joe's access token outlives its session until it expires: it opens nothing any more.
set role authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000000b","session_id":"00000000-0000-0000-0000-0000000000bb","email":"joe@example.com","role":"authenticated"}', false);
do $$ begin
  assert (select count(*) from public.library_accounts) = 0, 'an ended session reads nothing';
  assert pg_temp.denied($q$ select pg_temp.save('00000000-0000-0000-0000-00000000000b', '{"journal": "late"}') $q$),
    'an ended session cannot write';
end $$;
reset role;
SQL
echo "check-rls: library_accounts OK"
