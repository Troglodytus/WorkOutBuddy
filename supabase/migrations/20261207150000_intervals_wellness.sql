-- Daily wellness history, independently owned by each account.
create table if not exists public.wellness_daily (
 user_id uuid not null references auth.users(id) on delete cascade,
 day date not null,
 source text not null check(source='intervals'),
 data jsonb not null check(jsonb_typeof(data)='object'),
 updated_at timestamptz not null default now(),
 primary key(user_id,source,day)
);
alter table public.wellness_daily enable row level security;
revoke all on public.wellness_daily from public,anon,authenticated;
grant select on public.wellness_daily to authenticated;
grant select,insert,update,delete on public.wellness_daily to service_role;
create policy wellness_read_own on public.wellness_daily for select to authenticated using ((select auth.uid())=user_id);
alter table public.profiles add column if not exists wellness_sync_enabled boolean not null default true;
alter table public.profiles add column if not exists wellness_auto_profile boolean not null default true;
alter table public.profiles add column if not exists wellness_timezone text;
alter table public.profiles add column if not exists wellness_profile_provenance jsonb not null default '{}'::jsonb;

-- A manual profile change takes priority over an older/same-day daily record.
create or replace function public.workout_wellness_profile_manual()
returns trigger language plpgsql security invoker set search_path='' as $fn$
declare tz text; today date;
begin
 tz:=case when exists(select 1 from pg_catalog.pg_timezone_names where name=new.wellness_timezone) then new.wellness_timezone else 'UTC' end;
 today:=(now() at time zone tz)::date;
 if new.current_weight_kg is distinct from old.current_weight_kg and
    new.wellness_profile_provenance->'weight' is not distinct from old.wellness_profile_provenance->'weight' then
   new.wellness_profile_provenance:=coalesce(new.wellness_profile_provenance,'{}')||jsonb_build_object('weight',jsonb_build_object('source','manual','day',today));
 end if;
 if new.profile_vo2max is distinct from old.profile_vo2max and
    new.wellness_profile_provenance->'vo2max' is not distinct from old.wellness_profile_provenance->'vo2max' then
   new.wellness_profile_provenance:=coalesce(new.wellness_profile_provenance,'{}')||jsonb_build_object('vo2max',jsonb_build_object('source','manual','day',today));
 end if;
 return new;
end $fn$;
drop trigger if exists workout_wellness_profile_manual on public.profiles;
create trigger workout_wellness_profile_manual before update on public.profiles for each row execute function public.workout_wellness_profile_manual();

-- Only the service-role sync worker can call this function. No raw wellness payload
-- is retained; the caller sends a validated allowlist of numerical observations.
create or replace function public.workout_sync_wellness(p_user uuid,p_rows jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $fn$
declare p public.profiles; tz text; today date; nrows integer:=0; nactivities integer:=0;
 w numeric; v numeric; wd date; vd date; prov jsonb; oldprov jsonb; profile_changed boolean:=false;
begin
 if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows)>400 then raise exception 'Invalid wellness batch'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_user::text,82731));
 select * into p from public.profiles where user_id=p_user for update;
 if not found or not p.wellness_sync_enabled then return jsonb_build_object('days_changed',0,'workouts_contextualized',0,'profile_updated',false,'disabled',true); end if;
 tz:=case when exists(select 1 from pg_catalog.pg_timezone_names where name=p.wellness_timezone) then p.wellness_timezone else 'UTC' end;
 today:=(now() at time zone tz)::date;
 insert into public.wellness_daily(user_id,day,source,data)
 select p_user,(x->>'day')::date,'intervals',x->'data'
 from jsonb_array_elements(p_rows) x
 where jsonb_typeof(x->'data')='object' and x->'data'<>'{}'::jsonb and (x->>'day')::date between today-730 and today
 on conflict(user_id,source,day) do update set data=public.wellness_daily.data||excluded.data,updated_at=now()
 where public.wellness_daily.data is distinct from public.wellness_daily.data||excluded.data;
 get diagnostics nrows=row_count;
 if p.wellness_auto_profile then
   oldprov:=coalesce(p.wellness_profile_provenance,'{}'::jsonb); prov:=oldprov;
   select day,(data->>'weight_kg')::numeric into wd,w from public.wellness_daily
    where user_id=p_user and source='intervals' and day between today-30 and today and jsonb_typeof(data->'weight_kg')='number' order by day desc limit 1;
   select day,(data->>'vo2max')::numeric into vd,v from public.wellness_daily
    where user_id=p_user and source='intervals' and day between today-90 and today and jsonb_typeof(data->'vo2max')='number' order by day desc limit 1;
   if w between 30 and 250 and (oldprov->'weight'->>'day' is null or wd>(oldprov->'weight'->>'day')::date or (wd=(oldprov->'weight'->>'day')::date and oldprov->'weight'->>'source'='intervals')) then
    p.current_weight_kg:=w; prov:=prov||jsonb_build_object('weight',jsonb_build_object('source','intervals','day',wd,'value',w));
   end if;
   if v between 15 and 90 and (oldprov->'vo2max'->>'day' is null or vd>(oldprov->'vo2max'->>'day')::date or (vd=(oldprov->'vo2max'->>'day')::date and oldprov->'vo2max'->>'source'='intervals')) then
    p.profile_vo2max:=v; prov:=prov||jsonb_build_object('vo2max',jsonb_build_object('source','intervals','day',vd,'value',v));
   end if;
   if prov is distinct from oldprov then
     update public.profiles set current_weight_kg=p.current_weight_kg,profile_vo2max=p.profile_vo2max,wellness_profile_provenance=prov where user_id=p_user;
     profile_changed:=true;
   end if;
 end if;

 -- Daily source has no intraday measurement time. Strictly use days BEFORE
 -- the workout date, including for weight and VO2max; never backdate today.
 -- Leave the native manually editable workout columns untouched.
 with dated as (
  select a.id,(a.start_time at time zone
    case when exists(select 1 from pg_catalog.pg_timezone_names where name=a.local_timezone) then a.local_timezone else tz end)::date as workout_day
  from public.activities a where a.user_id=p_user and a.start_time>=now()-interval '731 days'
 ), ctx as (
  select d.id,jsonb_strip_nulls(jsonb_build_object(
   'wellness_context_source','intervals','wellness_recovery_day',r.day,
   'wellness_weight_day',ww.day,'wellness_weight_kg',ww.data->'weight_kg',
   'wellness_vo2max_day',vv.day,'wellness_vo2max',vv.data->'vo2max',
   'wellness_resting_hr_bpm',r.data->'resting_hr_bpm',
   'wellness_hrv_sdnn_ms',r.data->'hrv_sdnn_ms','wellness_hrv_rmssd_ms',r.data->'hrv_rmssd_ms',
   'wellness_sleep_hours',r.data->'sleep_hours','wellness_sleeping_hr_bpm',r.data->'sleeping_hr_bpm',
   'wellness_readiness',r.data->'readiness','wellness_fatigue',r.data->'fatigue',
   'wellness_respiration_bpm',r.data->'respiration_bpm','wellness_spo2_pct',r.data->'spo2_pct',
   'wellness_steps',r.data->'steps','wellness_sleep_score',r.data->'sleep_score',
   'wellness_stress',r.data->'stress',
   'wellness_resting_hr_delta_bpm',case when baseline.nhr>=7 then (r.data->>'resting_hr_bpm')::numeric-baseline.hrmed end,
   'wellness_hrv_sdnn_delta_pct',case when baseline.nsd>=7 and baseline.sdmed>0 then 100*((r.data->>'hrv_sdnn_ms')::numeric/baseline.sdmed-1) end,
   'wellness_hrv_rmssd_delta_pct',case when baseline.nrm>=7 and baseline.rmmed>0 then 100*((r.data->>'hrv_rmssd_ms')::numeric/baseline.rmmed-1) end
   )) as data
  from dated d
  left join public.wellness_daily r on r.user_id=p_user and r.source='intervals' and r.day=d.workout_day-1
  left join lateral (select day,data from public.wellness_daily where user_id=p_user and source='intervals' and day between d.workout_day-30 and d.workout_day-1 and data?'weight_kg' order by day desc limit 1) ww on true
  left join lateral (select day,data from public.wellness_daily where user_id=p_user and source='intervals' and day between d.workout_day-90 and d.workout_day-1 and data?'vo2max' order by day desc limit 1) vv on true
  left join lateral (
   select count(data->>'resting_hr_bpm') nhr,count(data->>'hrv_sdnn_ms') nsd,count(data->>'hrv_rmssd_ms') nrm,
    percentile_cont(.5) within group(order by (data->>'resting_hr_bpm')::numeric) hrmed,
    percentile_cont(.5) within group(order by (data->>'hrv_sdnn_ms')::numeric) sdmed,
    percentile_cont(.5) within group(order by (data->>'hrv_rmssd_ms')::numeric) rmmed
   from public.wellness_daily where user_id=p_user and source='intervals' and day between d.workout_day-29 and d.workout_day-2
  ) baseline on true
  where r.day is not null or ww.day is not null or vv.day is not null
 ), changes as (
  select a.id,(coalesce(a.metrics_json,'{}'::jsonb)-array[
   'wellness_context_source','wellness_recovery_day','wellness_weight_day','wellness_weight_kg','wellness_vo2max_day','wellness_vo2max',
   'wellness_resting_hr_bpm','wellness_hrv_sdnn_ms','wellness_hrv_rmssd_ms','wellness_sleep_hours','wellness_sleeping_hr_bpm',
   'wellness_readiness','wellness_fatigue','wellness_respiration_bpm','wellness_spo2_pct','wellness_steps','wellness_sleep_score','wellness_stress',
   'wellness_resting_hr_delta_bpm','wellness_hrv_sdnn_delta_pct','wellness_hrv_rmssd_delta_pct'
   ])||c.data as data from public.activities a join ctx c on c.id=a.id where a.user_id=p_user
 )
 update public.activities a set metrics_json=c.data from changes c
 where a.id=c.id and a.user_id=p_user and a.metrics_json is distinct from c.data;
 get diagnostics nactivities=row_count;
 return jsonb_build_object('days_changed',nrows,'workouts_contextualized',nactivities,'profile_updated',profile_changed);
end $fn$;
revoke all on function public.workout_sync_wellness(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.workout_sync_wellness(uuid,jsonb) to service_role;
