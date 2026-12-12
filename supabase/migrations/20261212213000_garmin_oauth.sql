-- Separate Garmin OAuth credentials/queue; existing sync and workout rows are untouched.
create table public.garmin_oauth_accounts (
 user_id uuid primary key references auth.users(id) on delete cascade,
 garmin_user_id text not null unique,
 tokens_cipher text not null,
 permissions text[] not null default '{}',
 import_consented_at timestamptz not null default now(),
 enabled boolean not null default true,
 lease_until timestamptz,
 last_sync_at timestamptz,
 last_error text
);
create table public.garmin_oauth_states (
 state_hash text primary key,
 user_id uuid not null references auth.users(id) on delete cascade,
 verifier_cipher text not null,
 expires_at timestamptz not null
);
create table public.garmin_oauth_queue (
 id bigint generated always as identity primary key,
 user_id uuid not null references public.garmin_oauth_accounts(user_id) on delete cascade,
 external_id text not null,
 callback_url text not null,
 name text,
 created_at timestamptz not null default now(),
 attempts integer not null default 0,
 next_attempt timestamptz not null default now(),
 unique(user_id,external_id)
);
-- Keep a durable AI provenance guard even after account disconnection.
create table public.garmin_oauth_ai_guard (
 user_id uuid primary key references auth.users(id) on delete cascade,
 has_data boolean not null default false,
 consent boolean not null default false,
 consent_updated_at timestamptz not null default now()
);
alter table public.garmin_oauth_accounts enable row level security;
alter table public.garmin_oauth_states enable row level security;
alter table public.garmin_oauth_queue enable row level security;
alter table public.garmin_oauth_ai_guard enable row level security;
revoke all on public.garmin_oauth_accounts,public.garmin_oauth_states,public.garmin_oauth_queue,public.garmin_oauth_ai_guard from public,anon,authenticated;
grant select,insert,update,delete on public.garmin_oauth_accounts,public.garmin_oauth_states,public.garmin_oauth_queue,public.garmin_oauth_ai_guard to service_role;
grant usage,select on sequence public.garmin_oauth_queue_id_seq to service_role;
grant select on public.garmin_oauth_ai_guard to authenticated;
create policy garmin_ai_guard_read_own on public.garmin_oauth_ai_guard for select to authenticated using ((select auth.uid())=user_id);
-- Record provenance atomically with the existing fill-only import. Recheck
-- account binding and consent while holding the connection row lock.
create function public.garmin_oauth_import(p_user uuid,p_garmin text,p_external text,p_activity jsonb,p_stream jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $fn$
declare result jsonb;
begin
 perform 1 from public.garmin_oauth_accounts where user_id=p_user and garmin_user_id=p_garmin and enabled and 'ACTIVITY_EXPORT'=any(permissions) for update;
 if not found then raise exception 'Garmin authorization revoked'; end if;
 result:=public.workout_sync_import(p_user,'garmin',p_external,p_activity,p_stream);
 if result->>'status'='imported' or result->>'enriched'='true' then
   insert into public.garmin_oauth_ai_guard(user_id,has_data) values(p_user,true)
   on conflict(user_id) do update set has_data=true;
 end if;
 return result;
end $fn$;
revoke all on function public.garmin_oauth_import(uuid,text,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.garmin_oauth_import(uuid,text,text,jsonb,jsonb) to service_role;

-- Runs only when there are pending files or expired authorization states.
-- No network requests are scheduled for an unconfigured, unused integration.
select cron.schedule('workoutbuddy-garmin-oauth','*/5 * * * *',
$job$
select net.http_post(
 url := 'https://hcaliawofeamfpnpyjai.supabase.co/functions/v1/garmin-connect',
 headers := jsonb_build_object('Content-Type','application/json','x-workoutbuddy-cron',
  (select decrypted_secret from vault.decrypted_secrets where name='workout_sync_cron_token')),
 body := '{}'::jsonb,timeout_milliseconds := 120000
)
where exists(select 1 from public.garmin_oauth_queue where next_attempt<=now())
 or exists(select 1 from public.garmin_oauth_states where expires_at<=now());
$job$);
