-- Upgrade automatic sync: fuzzy matching + fill-only enrichment; no existing rows changed by migration.
create or replace function public.workout_sync_import(p_user uuid,p_provider text,p_external text,p_activity jsonb,p_stream jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare a public.activities; prior public.activities; merged public.activities; found_id uuid; result_id uuid; status text; candidates uuid[]; enriched boolean:=false; stream_added boolean:=false; changed_fields text[]:=array[]::text[]; key text; old_points jsonb; new_points jsonb; shifted_points jsonb; offset_s double precision;
begin
  if p_provider not in ('apple','garmin','intervals') or length(coalesce(p_external,'')) not between 1 and 200 then
    raise exception 'Invalid source';
  end if;
  if jsonb_typeof(p_stream->'points') is distinct from 'array' or jsonb_array_length(p_stream->'points')>8000 then raise exception 'Invalid stream'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user::text,82731));
  select activity_id into found_id from public.workout_sync_receipts where user_id=p_user and provider=p_provider and external_id=p_external;
  a := jsonb_populate_record(null::public.activities,p_activity);
  if a.start_time is null or a.duration_s is null or a.duration_s<0 or a.duration_s>172800 or a.start_time>now()+interval '1 day' then
    raise exception 'Invalid workout timing';
  end if;
  if found_id is null then
    select id into found_id from public.activities where user_id=p_user and a.file_sha256 is not null and file_sha256=a.file_sha256 limit 1;
  end if;
  if found_id is null then
    -- Compare absolute timestamps, not filenames, names, hashes or local clock strings.
    -- When distance is absent on one side, demand a stronger time/duration match.
    select array_agg(q.id) into candidates from (
      select id from public.activities
      where user_id=p_user
        and (sport_category=a.sport_category or
          (('other' in (sport_category,a.sport_category)) and abs(extract(epoch from (start_time-a.start_time)))<=30))
        and start_time between a.start_time-interval '3 minutes' and a.start_time+interval '3 minutes'
        and duration_s is not null
        and least(abs(duration_s-a.duration_s),
          coalesce(abs(elapsed_time_s-a.elapsed_time_s),1e9),
          coalesce(abs(duration_s-a.elapsed_time_s),1e9),
          coalesce(abs(elapsed_time_s-a.duration_s),1e9))<=least(180,greatest(45,a.duration_s*.10))
        and (
          (distance_m is not null and a.distance_m is not null
            and abs(distance_m-a.distance_m)<=greatest(150,.05*greatest(distance_m,a.distance_m)))
          or ((coalesce(distance_m,0)<100 or coalesce(a.distance_m,0)<100)
            and abs(extract(epoch from (start_time-a.start_time)))<=60
            and abs(duration_s-a.duration_s)<=60)
        )
      order by abs(extract(epoch from (start_time-a.start_time))) limit 2
    ) q;
    if coalesce(cardinality(candidates),0)>1 then
      raise exception 'Ambiguous duplicate: multiple existing workouts match; review manually';
    end if;
    found_id:=candidates[1];
  end if;
  if found_id is not null then
    select * into strict prior from public.activities where id=found_id and user_id=p_user for update;
    merged:=prior;
    -- Fill missing measured summary values only; never replace any existing
    -- value (including valid zeroes, user edits, original names/IDs or hashes).
    if prior.moving_time_s is null and a.moving_time_s is not null then merged.moving_time_s:=a.moving_time_s; changed_fields:=array_append(changed_fields,'moving_time_s'); end if;
    if prior.elapsed_time_s is null and a.elapsed_time_s is not null then merged.elapsed_time_s:=a.elapsed_time_s; changed_fields:=array_append(changed_fields,'elapsed_time_s'); end if;
    if prior.distance_m is null and a.distance_m is not null then merged.distance_m:=a.distance_m; changed_fields:=array_append(changed_fields,'distance_m'); end if;
    if prior.elevation_gain_m is null and a.elevation_gain_m is not null then merged.elevation_gain_m:=a.elevation_gain_m; changed_fields:=array_append(changed_fields,'elevation_gain_m'); end if;
    if prior.elevation_loss_m is null and a.elevation_loss_m is not null then merged.elevation_loss_m:=a.elevation_loss_m; changed_fields:=array_append(changed_fields,'elevation_loss_m'); end if;
    if prior.avg_hr is null and a.avg_hr is not null then merged.avg_hr:=a.avg_hr; changed_fields:=array_append(changed_fields,'avg_hr'); end if;
    if prior.max_hr is null and a.max_hr is not null then merged.max_hr:=a.max_hr; changed_fields:=array_append(changed_fields,'max_hr'); end if;
    if prior.avg_pace_min_km is null and a.avg_pace_min_km is not null then merged.avg_pace_min_km:=a.avg_pace_min_km; changed_fields:=array_append(changed_fields,'avg_pace_min_km'); end if;
    if prior.average_power is null and a.average_power is not null then merged.average_power:=a.average_power; changed_fields:=array_append(changed_fields,'average_power'); end if;
    if prior.normalized_power is null and a.normalized_power is not null then merged.normalized_power:=a.normalized_power; changed_fields:=array_append(changed_fields,'normalized_power'); end if;
    if prior.cadence_spm is null and a.cadence_spm is not null then merged.cadence_spm:=a.cadence_spm; changed_fields:=array_append(changed_fields,'cadence_spm'); end if;
    -- Zone/load values are a coherent group. Only populate an entirely absent
    -- zone distribution, rather than combining two inconsistent calculations.
    if prior.z1_s is null and prior.z2_s is null and prior.z3_s is null and prior.z4_s is null and prior.z5_s is null and a.z1_s is not null and a.z2_s is not null and a.z3_s is not null and a.z4_s is not null and a.z5_s is not null then
      merged.z1_s:=a.z1_s; merged.z2_s:=a.z2_s; merged.z3_s:=a.z3_s; merged.z4_s:=a.z4_s; merged.z5_s:=a.z5_s;
      merged.easy_zone_fraction:=coalesce(prior.easy_zone_fraction,a.easy_zone_fraction);
      merged.hard_zone_fraction:=coalesce(prior.hard_zone_fraction,a.hard_zone_fraction);
      merged.training_load_score:=coalesce(prior.training_load_score,a.training_load_score);
      merged.trimp_score:=coalesce(prior.trimp_score,a.trimp_score);
      changed_fields:=array_append(changed_fields,'hr_zones');
    end if;
    if prior.metrics_json->>'calories_kcal' is null and jsonb_typeof(a.metrics_json->'calories_kcal')='number'
      and (a.metrics_json->>'calories_kcal')::numeric between 0 and 100000 then
      merged.metrics_json:=merged.metrics_json||jsonb_build_object('calories_kcal',a.metrics_json->'calories_kcal',
        'calories_source',coalesce(a.metrics_json->>'calories_source',p_provider||'_sync'),'calories_checked_version',1);
      changed_fields:=array_append(changed_fields,'calories_kcal');
    end if;
    if prior.metrics_json->>'recording_source' is null and a.metrics_json->>'recording_source' is not null then
      merged.metrics_json:=merged.metrics_json||jsonb_build_object('recording_source',a.metrics_json->'recording_source');
      changed_fields:=array_append(changed_fields,'recording_source');
    end if;
    -- Only fill entirely missing/empty streams; do not combine differently
    -- sampled series or replace the original detailed recording.
    select stream_data->'points' into old_points from public.activity_streams where activity_id=found_id and user_id=p_user for update;
    new_points:=p_stream->'points';
    if (old_points is null or old_points='null'::jsonb or old_points='[]'::jsonb)
      and jsonb_array_length(new_points)>=2 then
      offset_s:=extract(epoch from (a.start_time-prior.start_time));
      -- Keep the original activity start, and shift the new elapsed samples
      -- onto that time origin. Never introduce a negative elapsed time.
      select coalesce(jsonb_agg(p||jsonb_build_object('elapsed_s',(p->>'elapsed_s')::double precision+offset_s) order by ord),'[]'::jsonb)
      into shifted_points from jsonb_array_elements(new_points) with ordinality as x(p,ord)
      where jsonb_typeof(p->'elapsed_s')='number' and (p->>'elapsed_s')::double precision+offset_s>=0;
      if jsonb_array_length(shifted_points)>=2 then
        insert into public.activity_streams(activity_id,user_id,stream_data)
        values(found_id,p_user,p_stream||jsonb_build_object('points',shifted_points))
        on conflict(activity_id) do update set stream_data=excluded.stream_data
        where public.activity_streams.user_id=p_user;
        merged.metrics_json:=merged.metrics_json||jsonb_build_object('summary_only',false,
          'trackpoints',jsonb_array_length(shifted_points),'stored_trackpoints',jsonb_array_length(shifted_points));
        changed_fields:=array_append(changed_fields,'activity_stream');
        stream_added:=true;
      end if;
    end if;
    -- If no original file was retained, attach the newly downloaded FIT.
    -- Existing source-file paths and hashes remain unchanged.
    if prior.raw_file_path is null and a.raw_file_path is not null then
      merged.raw_file_path:=a.raw_file_path;
      changed_fields:=array_append(changed_fields,'raw_file_path');
    end if;
    if cardinality(changed_fields)>0 then
      merged.metrics_json:=merged.metrics_json||jsonb_build_object('sync_enrichment',
        (case when jsonb_typeof(prior.metrics_json->'sync_enrichment')='object' then prior.metrics_json->'sync_enrichment' else '{}'::jsonb end)||
        jsonb_build_object(p_provider,jsonb_build_object('external_id',p_external,'fields',to_jsonb(changed_fields),'at',now())));
      update public.activities set
        moving_time_s=merged.moving_time_s,elapsed_time_s=merged.elapsed_time_s,distance_m=merged.distance_m,
        elevation_gain_m=merged.elevation_gain_m,elevation_loss_m=merged.elevation_loss_m,
        avg_hr=merged.avg_hr,max_hr=merged.max_hr,avg_pace_min_km=merged.avg_pace_min_km,
        average_power=merged.average_power,normalized_power=merged.normalized_power,cadence_spm=merged.cadence_spm,
        z1_s=merged.z1_s,z2_s=merged.z2_s,z3_s=merged.z3_s,z4_s=merged.z4_s,z5_s=merged.z5_s,
        easy_zone_fraction=merged.easy_zone_fraction,hard_zone_fraction=merged.hard_zone_fraction,
        training_load_score=merged.training_load_score,trimp_score=merged.trimp_score,
        raw_file_path=merged.raw_file_path,metrics_json=merged.metrics_json
      where id=found_id and user_id=p_user;
      enriched:=true;
    end if;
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
  insert into public.workout_sync_receipts(user_id,provider,external_id,activity_id) values(p_user,p_provider,p_external,result_id) on conflict(user_id,provider,external_id) do nothing;
  return jsonb_build_object('status',status,'activity_id',result_id,'enriched',enriched,'added_fields',to_jsonb(changed_fields));
end $$;
revoke all on function public.workout_sync_import(uuid,text,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.workout_sync_import(uuid,text,text,jsonb,jsonb) to service_role;

