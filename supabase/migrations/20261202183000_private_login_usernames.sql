-- Safe additive migration: does not modify existing users, workout data or RLS.
-- Usernames are administration-managed. No direct read access from browsers.
create table if not exists public.login_usernames (
  username text primary key check (username ~ '^[a-z][a-z0-9._-]{2,31}$'),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.login_usernames enable row level security;
revoke all on public.login_usernames from public, anon, authenticated;
grant select on public.login_usernames to service_role;
comment on table public.login_usernames is
  'Private username-to-Supabase-Auth mapping; only administrative SQL or the privileged username-login Edge Function may read.';
