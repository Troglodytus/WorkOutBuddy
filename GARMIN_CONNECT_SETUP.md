# Garmin Connect: official browser authorization (Starter / Enterprise)

No Python, personal API key, or separate app is required for end users. They connect their own Garmin account in WorkoutBuddy Settings → Connected services → Garmin Connect and authorize activity export at Garmin. FIT notifications are queued and processed by a five-minute Supabase worker, using the existing per-user, timestamp-aware, fill-only import. This is **new activity delivery**, not a historical backfill. Starter Access does not include historical data; existing workouts may still be uploaded manually. Garmin daily wellness delivery is not included in this implementation.

## 1. Register the application

- Apply via https://developerportal.garmin.com/developer-programs/connect-developer-api. Request Starter Access and Activity API / FIT Activity Files. Describe WorkoutBuddy accurately as a private multi-user endurance-training website. Disclose Supabase hosting/storage, local training calculations and ML models, and the optional external OpenAI coach. Do not represent an unregistered private project as an existing company.
- Confirm the applicable Garmin agreement permits the planned processing, storage, local analytics, retention, withdrawal/deletion handling and any third-party services. If Garmin requires written approval, obtain it before enabling this integration. The admin must publish an accurate privacy notice and have a working procedure to honor access/deletion/withdrawal requests. Do not enable external AI processing without the required Garmin permission and explicit user consent.
- Create the app and copy its issued client ID and client secret. Never put secrets into GitHub, client-side JavaScript, or chat messages.
- Register the exact OAuth redirect URI: your deployed WorkoutBuddy website URL plus `garmin-callback.html`. Obtain the site URL from GitHub → Settings → Pages. For example, if the deployed URL is `https://troglodytus.github.io/WorkOutBuddy/`, use `https://troglodytus.github.io/WorkOutBuddy/garmin-callback.html`. Verify the actual URL and capitalization.

Public OAuth spec: https://developerportal.garmin.com/sites/default/files/OAuth2PKCE.pdf
Activity API: https://developer.garmin.com/gc-developer-program/enterprise/activity-api/

## 2. Set Supabase secrets

Open https://supabase.com/dashboard/project/hcaliawofeamfpnpyjai/functions/secrets (Edge Functions → Secrets). Set the following as server-only secrets:

| Name | Value |
|---|---|
| GARMIN_CLIENT_ID | Garmin app client ID |
| GARMIN_CLIENT_SECRET | Garmin app client secret |
| GARMIN_REDIRECT_URI | Exact registered callback URL above |
| GARMIN_TOKEN_ENCRYPTION_KEY | Random 32-byte key encoded as 64 hex characters |
| GARMIN_WEBHOOK_SECRET | Independent random secret, 43–128 URL-safe characters |
| GARMIN_PRIVACY_URL | HTTPS URL of the reviewed, published privacy notice |
| GARMIN_OAUTH_ENABLED | Initially false; true only after completing approval/configuration |
| GARMIN_AI_PROCESSING_APPROVED | false unless Garmin has permitted the planned external OpenAI processing |

Generate two independent secrets using a trusted password manager or a cryptographically secure generator (e.g. `openssl rand -hex 32` twice if OpenSSL is available). Keep them in an administrator-controlled secure password store. Do not rotate the encryption key without a token migration/reconnection plan; encrypted tokens and outstanding callbacks would become unreadable. The end users never need any of these values.

## 3. Register delivery endpoints

In Garmin Developer Portal / API Tools, configure the Activity Files delivery notification (FIT file callback), deregistration notification and user-permission notification to the same webhook URL:

`https://hcaliawofeamfpnpyjai.supabase.co/functions/v1/garmin-connect/webhook/<GARMIN_WEBHOOK_SECRET>`

Replace the placeholder with the actual secret. Treat the full webhook URL as confidential. Do not post it in issues or screenshots. Select the Activity Files / callback delivery configuration specified in your approved portal documentation. The receiver expects the activityFiles array with stable userId, activityId or summaryId, fileType FIT, and callbackURL. Download URLs must match Garmin's HTTPS activityFile endpoint. Verify the exact event shapes and required delivery settings in the approved portal; public documentation and examples alone cannot establish your app's granted capabilities. The worker does not poll undocumented Garmin Connect endpoints or request historical backfill.

After Garmin approval, privacy notice publication and endpoint registration, set GARMIN_OAUTH_ENABLED=true. Leave GARMIN_AI_PROCESSING_APPROVED=false unless the appropriate external AI use is approved.

## 4. End-user setup and test

1. Open WorkoutBuddy and sign into your own account.
2. Settings → Manage workout synchronization → Garmin Connect.
3. Review the privacy notice and check the local-import consent box. Click Connect Garmin account.
4. Sign in at Garmin and grant Activity Export. The browser returns to WorkoutBuddy's callback page, which consumes a short-lived PKCE state in the same authenticated WorkoutBuddy account. No Garmin passwords or tokens enter WorkoutBuddy's browser storage.
5. Sync a new workout from the watch to Garmin Connect. Wait for Garmin's delivery notification. The five-minute queue worker fetches and decodes the FIT. Sync now processes already queued deliveries; it does not force Garmin to resend historical workouts.
6. Verify that the expected HR, pace, cadence, power, route and calories are present where recorded. Check duplicate matching against a previously manually imported workout. Missing measurements may be filled; prior values, workout IDs and detailed original streams are preserved.
7. Test a second account and a disconnect from each side. Disconnect stops new imports and calls Garmin's user-registration DELETE endpoint. Imported history is retained subject to the applicable privacy/retention policy. A failed remote revocation is reported rather than silently claimed successful; users can also revoke access in Garmin Connect.

## Data handling / limitations

- OAuth state is single-use, hashed and owner-bound, expires after ten minutes; PKCE verifier, access/refresh tokens and callback URLs are AES-GCM encrypted with owner-specific associated data. Refresh is serialized per connection, rotates refresh tokens, and uses actual token expiry. Provider and browser identities are distinct. All connection and queue tables are service-role-only, with RLS enabled; the user sees sanitized status only. The AI consent guard is readable only by its owner.
- File downloads are restricted to Garmin's documented HTTPS activityFile endpoint, reject redirects, and enforce size/integrity limits. The worker uses the existing import function and its duplicate matching/enrichment, and rejects imports if account binding or export permission has changed. Delivery retries use bounded exponential backoff; expired links require a fresh delivery or manual import. No guarantee of historical or edited activity delivery.
- The external AI coach is blocked for accounts containing data imported/enriched through this OAuth connection unless the operator has explicitly approved this processing and that user opts in separately. The guard persists after disconnect because Garmin-derived measurements may still exist in workout history and aggregate statistics. Local statistics remain available. Withdrawal of AI consent blocks future external AI requests; it does not retroactively erase data already processed. The operator must handle deletion/retention and derivative-data requests under the reviewed policy before activation.
- No Garmin daily wellness API integration in this release. Additional API types and historical backfill require separate implementation and the appropriate entitlement.
- The old personal relay is retained as an optional legacy method; it is not required for official OAuth.
- No real client credentials or Garmin test account were available during development. Verify end-to-end authorization, callback routing, notification formats, FIT delivery, reauthorization, permission changes and disconnect through Garmin's developer tools before general use. The integration is intentionally disabled by default.
- Supabase production coach was patched to add the guard without replacing its existing planning prompt. The repository already has a newer planning prompt than the deployed coach; the unrelated prompt difference was deliberately not deployed in this change.

Run tests with Node 22+: `node --test tests/garmin_oauth.test.mjs`.
