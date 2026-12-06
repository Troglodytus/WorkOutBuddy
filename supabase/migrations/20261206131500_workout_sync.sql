-- Additive, service-only synchronization configuration. Never expose provider credentials.
create table if not exists public.workout_sync_connections (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in ('apple','garmin','intervals')),
  mode text not null check (mode in ('push','personal','oauth')),
  token_hash text unique,
  secret_id uuid,
  since_date date not null default (current_date-60),
  enabled boolean not null default true,
  last_sync_at timestamptz,
  last_error text,
  last_result jsonb not null default '{}'::jsonb,
  lease_until timestamptz,
  primary key(user_id,provider)
);
create table if not exists public.workout_sync_personal_owners (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table if not exists public.workout_sync_receipts (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  external_id text not null,
  activity_id uuid references public.activities(id) on delete cascade,
  received_at timestamptz not null default now(),
  primary key(user_id,provider,external_id)
);
alter table public.workout_sync_connections enable row level security;
alter table public.workout_sync_personal_owners enable row level security;
alter table public.workout_sync_receipts enable row level security;
revoke all on public.workout_sync_connections,public.workout_sync_personal_owners,public.workout_sync_receipts from public,anon,authenticated;
grant select,insert,update,delete on public.workout_sync_connections,public.workout_sync_receipts to service_role;
grant select on public.workout_sync_personal_owners to service_role;

-- Vault wrapper is intentionally restricted to service_role and only accesses
-- the specific credential bound to the requested user's Intervals connection.
create or replace function public.workout_sync_interval_credential(p_user uuid,p_action text,p_value text default null,p_since date default null)
returns text language plpgsql security definer set search_path = '' as $$
declare old_id uuid; new_id uuid; out_value text;
begin
  if p_action='set' then
    if not exists(select 1 from public.workout_sync_personal_owners where user_id=p_user) then
      raise exception 'Personal access not enabled for this owner';
    end if;
    if p_value is null or length(p_value)<8 or length(p_value)>512 then raise exception 'Invalid credential'; end if;
    perform pg_advisory_xact_lock(hashtextextended(p_user::text,82731));
    select secret_id into old_id from public.workout_sync_connections where user_id=p_user and provider='intervals';
    new_id := vault.create_secret(p_value, 'workout_sync_intervals_'||gen_random_uuid()::text, 'WorkoutBuddy personal Intervals credential', null);
    insert into public.workout_sync_connections(user_id,provider,mode,secret_id,since_date)
    values(p_user,'intervals','personal',new_id,coalesce(p_since,current_date-60))
    on conflict(user_id,provider) do update set secret_id=excluded.secret_id,mode=excluded.mode,
      since_date=excluded.since_date,enabled=true,last_error=null,lease_until=null;
    if old_id is not null then delete from vault.secrets where id=old_id; end if;
    return 'saved';
  elsif p_action='get' then
    select s.decrypted_secret into out_value
    from public.workout_sync_connections c join vault.decrypted_secrets s on c.secret_id=s.id
    where c.user_id=p_user and c.provider='intervals' and c.enabled;
    return out_value;
  elsif p_action='delete' then
    perform pg_advisory_xact_lock(hashtextextended(p_user::text,82731));
    delete from public.workout_sync_connections where user_id=p_user and provider='intervals' returning secret_id into old_id;
    if old_id is not null then delete from vault.secrets where id=old_id; end if;
    return 'deleted';
  end if;
  raise exception 'Invalid credential action';
end $$;
revoke all on function public.workout_sync_interval_credential(uuid,text,text,date) from public,anon,authenticated;
grant execute on function public.workout_sync_interval_credential(uuid,text,text,date) to service_role;

-- Remove vaulted credentials when an account or connection is deleted.
create or replace function public.workout_sync_delete_credential()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.secret_id is not null then delete from vault.secrets where id=old.secret_id; end if;
  return old;
end $$;
revoke all on function public.workout_sync_delete_credential() from public,anon,authenticated;
drop trigger if exists workout_sync_delete_credential on public.workout_sync_connections;
create trigger workout_sync_delete_credential after delete on public.workout_sync_connections
for each row execute function public.workout_sync_delete_credential();

-- Atomic import with a per-user transaction lock; manual entries are never overwritten.
create or replace function public.workout_sync_import(p_user uuid,p_provider text,p_external text,p_activity jsonb,p_stream jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare a public.activities; found_id uuid; result_id uuid; status text;
begin
  if p_provider not in ('apple','garmin','intervals') or length(coalesce(p_external,'')) not between 1 and 200 then
    raise exception 'Invalid source';
  end if;
  if jsonb_typeof(p_stream->'points') is distinct from 'array' or jsonb_array_length(p_stream->'points')>8000 then raise exception 'Invalid stream'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user::text,82731));
  select activity_id into found_id from public.workout_sync_receipts where user_id=p_user and provider=p_provider and external_id=p_external;
  if found_id is not null then return jsonb_build_object('status','duplicate','activity_id',found_id); end if;
  a := jsonb_populate_record(null::public.activities,p_activity);
  if a.start_time is null or a.duration_s is null or a.duration_s<0 or a.duration_s>172800 or a.start_time>now()+interval '1 day' then
    raise exception 'Invalid workout timing';
  end if;
  select id into found_id from public.activities where user_id=p_user and a.file_sha256 is not null and file_sha256=a.file_sha256 limit 1;
  if found_id is null then
    select id into found_id from public.activities
    where user_id=p_user and sport_category=a.sport_category
      and start_time between a.start_time-interval '90 seconds' and a.start_time+interval '90 seconds'
      and duration_s is not null and least(abs(duration_s-a.duration_s),
        coalesce(abs(elapsed_time_s-a.elapsed_time_s),1e9),
        coalesce(abs(duration_s-a.elapsed_time_s),1e9),
        coalesce(abs(elapsed_time_s-a.duration_s),1e9))<=least(120,greatest(30,a.duration_s*.08))
      and ((coalesce(distance_m,0)<100 and coalesce(a.distance_m,0)<100) or
        (distance_m is not null and a.distance_m is not null and
         abs(distance_m-a.distance_m)<=greatest(120,.035*greatest(distance_m,a.distance_m))))
    order by abs(extract(epoch from (start_time-a.start_time))) limit 1;
  end if;
  if found_id is not null then
    result_id:=found_id;status:='duplicate';
  else
    insert into public.activities(user_id,source,source_external_id,name,sport_type,sport_category,start_time,original_start_time,
      duration_s,moving_time_s,elapsed_time_s,distance_m,elevation_gain_m,elevation_loss_m,avg_hr,max_hr,avg_pace_min_km,
      average_power,cadence_spm,z1_s,z2_s,z3_s,z4_s,z5_s,easy_zone_fraction,hard_zone_fraction,training_load_score,trimp_score,
      file_sha256,dedupe_key,raw_file_path,metrics_json)
    values(p_user,p_provider||'_sync',p_external,coalesce(a.name,'Workout'),a.sport_type,coalesce(a.sport_category,'other'),a.start_time,a.original_start_time,
      a.duration_s,a.moving_time_s,a.elapsed_time_s,a.distance_m,a.elevation_gain_m,a.elevation_loss_m,a.avg_hr,a.max_hr,a.avg_pace_min_km,
      a.average_power,a.cadence_spm,a.z1_s,a.z2_s,a.z3_s,a.z4_s,a.z5_s,a.easy_zone_fraction,a.hard_zone_fraction,a.training_load_score,a.trimp_score,
      a.file_sha256,a.dedupe_key,a.raw_file_path,coalesce(a.metrics_json,'{}'::jsonb))
    returning id into result_id;
    insert into public.activity_streams(activity_id,user_id,stream_data) values(result_id,p_user,p_stream);
    status:='imported';
  end if;
  insert into public.workout_sync_receipts(user_id,provider,external_id,activity_id) values(p_user,p_provider,p_external,result_id);
  return jsonb_build_object('status',status,'activity_id',result_id);
end $$;
revoke all on function public.workout_sync_import(uuid,text,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.workout_sync_import(uuid,text,text,jsonb,jsonb) to service_role;

-- Cron secret stays encrypted in Vault and is not embedded in source or logs.
do $$ begin
  if not exists(select 1 from vault.secrets where name='workout_sync_cron_token') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'workout_sync_cron_token','WorkoutBuddy scheduler authentication',null);
  end if;
end $$;
create or replace function public.workout_sync_check_cron(p_token text)
returns boolean language sql security definer set search_path='' as $$
  select coalesce((select extensions.digest(decrypted_secret,'sha256')=extensions.digest(p_token,'sha256') from vault.decrypted_secrets where name='workout_sync_cron_token'),false);
$$;
revoke all on function public.workout_sync_check_cron(text) from public,anon,authenticated;
grant execute on function public.workout_sync_check_cron(text) to service_role;
