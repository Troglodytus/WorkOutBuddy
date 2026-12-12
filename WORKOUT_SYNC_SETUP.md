# WorkoutBuddy automatic synchronization

**New: official Garmin Connect OAuth is prepared.** For browser-only multi-user authorization (no Python), see [GARMIN_CONNECT_SETUP.md](GARMIN_CONNECT_SETUP.md). Activation requires Garmin approval and server-side configuration. The personal relay below remains a legacy optional method.

## Which connection should I use?

- **Apple Watch / WorkOutDoors:** write workouts to Apple Health. Use the Health Auto Export iPhone app with a Workouts JSON v2 REST API automation. This is a direct push to your WorkoutBuddy account (no intermediary fitness cloud); automation availability/pricing and iOS background timing depend on the app.
- **Intervals.icu:** the project owner's own personal API-key connection. Use Intervals Companion or HealthFit to send your Apple Health workouts to Intervals.icu. WorkoutBuddy then polls the account every 30 minutes. For additional users, the proper future route is a registered and approved Intervals OAuth app.
- **Garmin:** Garmin Personal API is for an individual's own applications/data. The optional personal relay runs on a computer controlled by the account owner. A Garmin key is never submitted to the shared WorkoutBuddy site. Native multi-user Garmin authorization requires the appropriate Garmin developer approval and separate credentials.
- **Manual uploads:** FIT, TCX and GPX continue to work as before.

## Apple Health / WorkOutDoors

1. In WorkOutDoors, ensure Apple Health workout sharing is enabled and verify that an activity appears in the Apple Fitness/Health app.
2. Install Health Auto Export and grant read access for the workout data you actually wish to share.
3. Sign into your own WorkoutBuddy account. Settings → Manage workout synchronization → Apple Health → Generate upload token. Copy the URL and one-time token.
4. In Health Auto Export create a REST API automation, select **Workouts**, JSON **Version 2**, and use the exact URL shown by WorkoutBuddy. Add a request header named **X-WorkoutBuddy-Token** whose value is the generated token. Localize Units should be off; enable Include Route Data and Include Workout Metrics, and select heart rate, distance, speed, energy, cadence/power where available. Use seconds for the time grouping if possible.
5. Start with a short date range and send a test workout. Send no more than 20 workouts per request and keep each request below 12 MiB. Enable scheduling/automation if supported by your app plan and iOS settings. The receiver works when WorkoutBuddy is closed. The phone must still send the data; iOS does not promise a fixed execution interval.
6. Reopen WorkoutBuddy and inspect the activity and the last synchronization status. A 422 response means one or more items failed; successful items remain imported and can be safely retried.

App and format references: https://help.healthyapps.dev/en/health-auto-export/automations/rest-api/ and https://help.healthyapps.dev/en/health-auto-export/export-format/workouts/

## Intervals.icu (project owner's personal connection)

1. Create your Intervals.icu account and configure Intervals Companion or HealthFit to export Apple Health workouts there. Confirm that at least one WorkOutDoors workout appears, including recorded samples.
2. Open https://intervals.icu/settings, find the developer settings and create/copy your personal API key.
3. In WorkoutBuddy Settings → Manage workout synchronization → Intervals.icu, enter your own key and choose a history start date (default: last 60 days). Click Connect / update.
4. Click Sync now. The server processes up to eight new FIT files per run; larger histories continue on subsequent scheduled runs. The scheduled job operates without the browser open.
5. The key is stored in Supabase Vault; the browser never retrieves it again. Disconnect deletes the server credential and does not delete your workouts.

Intervals source restrictions: Strava/Garmin-origin data and entries without a usable source/file are deliberately skipped by this connection. The generated FIT may not contain every field in the original WorkOutDoors TCX. Personal keys are not collected from additional users; a registered Intervals OAuth app is required for a shared integration. See https://forum.intervals.icu/t/intervals-icu-api-integration-cookbook/80090 and https://www.intervals.icu/api-terms/ (new terms effective 31 Dec 2026).

## Garmin Personal relay

Only use your own Garmin data in accordance with the terms you accepted when creating your key. Do not send your Garmin key to the website administrator or enter it in a shared app. This relay is designed for personally operated computers, not a centralized multi-user Garmin API service. If your terms/approval do not allow onward upload to your own WorkoutBuddy account, use manual FIT files instead.

1. Sign into your personal Garmin Connect account on the web. Visit https://connect.garmin.com/app/settings/personalApiToken, create your Personal API key, choose expiration, and copy it immediately.
2. Sign into your own WorkoutBuddy account. Settings → Manage workout synchronization → Garmin → Generate upload token. Copy the one-time token (starts with wb_). Download garmin_sync.py.
3. On your computer, install Python 3.10+ and the OS credential-store adapter:
   python -m pip install keyring
4. In a terminal in the folder containing the downloaded script:
   python garmin_sync.py --configure
   Enter the Garmin key, the WorkoutBuddy upload token, and the desired history start date (or all). The credentials are stored in the local OS keyring, not in the script or website.
5. Test:
   python garmin_sync.py --once
6. To repeat every 30 minutes while your computer is on:
   python garmin_sync.py --watch
   Alternatively schedule --once every 30 minutes using Windows Task Scheduler (run as the same user), macOS launchd, or Linux cron/systemd timer. The computer must be on and connected. The local keyring must be accessible to the scheduled user.
7. For headless environments with a separate secure secrets facility, provide GARMIN_PERSONAL_API_KEY and WORKOUTBUDDY_GARMIN_TOKEN as environment variables rather than using the keyring.
8. When the Garmin key expires or the WorkoutBuddy token is rotated, reconfigure and run again. The server de-duplicates earlier files.

Garmin reference: https://developer.garmin.com/gc-developer-program/personal/personal-faq/ and https://github.com/garmin/connect-personal-api-python

## Data integrity and security

- Duplicate matching uses per-user external IDs, FIT SHA-256, or absolute start time within 3 minutes, compatible sport, duration within 10% (45–180 s) and distance within 5% (minimum 150 m). Missing/near-zero distance requires a tighter time/duration match. Multiple candidates are rejected for manual review. Matched rows retain IDs, original names, streams, source files, and existing/manual values. Missing calories, measured summary metrics and entirely missing streams can be added; enrichment provenance is stored in metrics_json.sync_enrichment. The enriched count is a subset of matched workouts.
- FIT imports preserve the source file in the existing private storage bucket and record available summary and sampled data. Apple Health JSON imports store workout summaries and normalized points; no raw Apple JSON archive is retained. Missing measurements remain null; active energy is preferred when Apple provides it.
- Activity and stream writes occur in one database transaction. Credentials and receipts are service-role-only; the logged-in user ID or hashed upload token determines ownership. Tokens authorize uploads only and cannot read account data. Disconnect revokes them; imported activities remain.
- The website refreshes its activity list when it detects new imports, and calculates advanced metrics using the existing pipeline. Some analyses requiring the browser enrichment step may not appear until the next sign-in/refresh.
- External API keys/HealthKit permissions are not available for production end-to-end testing during implementation. Test one activity per connection before importing a large history. Do not share keys in messages or commit them to GitHub.
- The service supports only Apple Health workout JSON and Garmin/Intervals FIT at present; a native iOS companion app, Intervals multi-user OAuth, and Garmin business OAuth are not implemented. Strava remains unchanged.
