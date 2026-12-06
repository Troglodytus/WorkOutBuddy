-- Poll personal Intervals connections without requiring an open browser.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.schedule('workoutbuddy-intervals-sync','*/30 * * * *',
$job$
select net.http_post(
  url := 'https://hcaliawofeamfpnpyjai.supabase.co/functions/v1/workout-sync',
  headers := jsonb_build_object('Content-Type','application/json','x-workoutbuddy-cron',
    (select decrypted_secret from vault.decrypted_secrets where name='workout_sync_cron_token')),
  body := '{}'::jsonb,
  timeout_milliseconds := 120000
)
where exists(select 1 from public.workout_sync_connections where provider='intervals' and enabled and mode='personal');
$job$);