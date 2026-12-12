-- Personal Garmin connection is separate from the optional OAuth/relay paths.
create table public.garmin_personal_connections (
 user_id uuid primary key references auth.users(id) on delete cascade,
 secret_id uuid not null unique,
 key_fingerprint text not null unique,
 since_date date not null,
 auto_sync boolean not null default true,
 consented_at timestamptz not null default now(),
 lease_until timestamptz,
 next_sync_at timestamptz not null default now(),
 last_sync_at timestamptz,
 last_error text,
 last_result jsonb not null default '{}',
 scan_offset integer not null default 0 check(scan_offset>=0)
);
alter table public.garmin_personal_connections enable row level security;
revoke all on public.garmin_personal_connections from public,anon,authenticated;
grant select,insert,update,delete on public.garmin_personal_connections to service_role;
create function public.garmin_personal_secret(p_user uuid,p_action text,p_key text default null,p_since date default null,p_auto boolean default true)
returns text language plpgsql security definer set search_path='' as $fn$
declare c public.garmin_personal_connections; new_id uuid; val text; fp text;
begin
 perform pg_advisory_xact_lock(hashtextextended(p_user::text,97214));
 select * into c from public.garmin_personal_connections where user_id=p_user for update;
 if p_action='get' then
   select decrypted_secret into val from vault.decrypted_secrets where id=c.secret_id;
   return val;
 elsif p_action in ('set','delete') then
   if c.lease_until>now() then raise exception 'Connection busy'; end if;
   if p_action='delete' then
     delete from public.garmin_personal_connections where user_id=p_user;
     return 'deleted';
   end if;
   if p_key is null or length(p_key) not between 8 and 2048 or p_since is null or p_since>current_date or p_since<'2000-01-01'::date then raise exception 'Invalid connection'; end if;
   fp:=encode(extensions.digest(p_key,'sha256'),'hex');
   new_id:=vault.create_secret(p_key,'garmin_personal_'||gen_random_uuid()::text,'Personal Garmin credential',null);
   insert into public.garmin_personal_connections(user_id,secret_id,key_fingerprint,since_date,auto_sync)
   values(p_user,new_id,fp,p_since,p_auto)
   on conflict(user_id) do update set secret_id=excluded.secret_id,key_fingerprint=excluded.key_fingerprint,since_date=excluded.since_date,auto_sync=excluded.auto_sync,scan_offset=0,consented_at=now(),next_sync_at=now(),last_error=null,last_result='{}';
   if c.secret_id is not null then delete from vault.secrets where id=c.secret_id; end if;
   return 'saved';
 end if;
 raise exception 'Invalid credential action';
end $fn$;
revoke all on function public.garmin_personal_secret(uuid,text,text,date,boolean) from public,anon,authenticated;
grant execute on function public.garmin_personal_secret(uuid,text,text,date,boolean) to service_role;
create function public.garmin_personal_delete_secret() returns trigger language plpgsql security definer set search_path='' as $fn$
begin delete from vault.secrets where id=old.secret_id; return old; end $fn$;
revoke all on function public.garmin_personal_delete_secret() from public,anon,authenticated;
create trigger garmin_personal_delete_secret after delete on public.garmin_personal_connections for each row execute function public.garmin_personal_delete_secret();
create function public.garmin_personal_import(p_user uuid,p_secret uuid,p_external text,p_activity jsonb,p_stream jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $fn$
declare result jsonb;
begin
 perform 1 from public.garmin_personal_connections where user_id=p_user and secret_id=p_secret and lease_until>now() for update;
 if not found then raise exception 'Garmin connection changed';end if;
 result:=public.workout_sync_import(p_user,'garmin',p_external,p_activity,p_stream);
 if result->>'status'='imported' or result->>'enriched'='true' then
  insert into public.garmin_oauth_ai_guard(user_id,has_data) values(p_user,true) on conflict(user_id) do update set has_data=true;
 end if;
 return result;
end $fn$;
revoke all on function public.garmin_personal_import(uuid,uuid,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.garmin_personal_import(uuid,uuid,text,jsonb,jsonb) to service_role;
select cron.schedule('workoutbuddy-garmin-personal','*/5 * * * *',
$job$
select net.http_post(url:='https://hcaliawofeamfpnpyjai.supabase.co/functions/v1/garmin-personal',
 headers:=jsonb_build_object('Content-Type','application/json','x-workoutbuddy-cron',(select decrypted_secret from vault.decrypted_secrets where name='workout_sync_cron_token')),
 body:='{}'::jsonb,timeout_milliseconds:=120000)
where exists(select 1 from public.garmin_personal_connections where auto_sync and next_sync_at<=now() and (lease_until is null or lease_until<now()));
$job$);
