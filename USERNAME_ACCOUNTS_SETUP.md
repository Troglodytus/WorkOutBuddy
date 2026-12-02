# WorkoutBuddy username login and password changes

The existing email sign-in remains supported. **This feature does not modify existing users, passwords, user UUIDs, workout rows or stream data.**

## Existing account

The original owner continues signing in using the existing **email address and password**. Optionally add a username alias later by following the mapping instructions below using the existing owner's email. This does **not** create a duplicate user.

## Create a new username-only-facing account

Supabase Auth still needs a unique email address internally, but the person signs in to WorkoutBuddy with just a username and password. A real, reachable email address for each new account is recommended for recovery. Do not invent a `.invalid` email address; Supabase may reject it and password recovery will not work.

1. Open **Supabase → WorkOutBuddy → Authentication → Users** at https://supabase.com/dashboard/project/hcaliawofeamfpnpyjai/auth/users.
2. Select **Add user → Create user** (dashboard wording may vary).
3. Enter the person's unique email address and a temporary strong password. Choose/confirm the email confirmation setting as required by the dashboard. Alternatively send an invitation and let the user set their initial password, then complete confirmation.
4. Verify the account appears in the Users list. **Do not create a replacement account for the original owner.**
5. Open **SQL Editor** at https://supabase.com/dashboard/project/hcaliawofeamfpnpyjai/sql/new.
6. For each new user, execute the **single** statement below, replacing the placeholder username and email with that user's actual values:

```sql
insert into public.login_usernames (username, user_id)
select 'testuser', id
from auth.users
where lower(email) = lower('THE_NEW_USER_EMAIL@example.com');
```

The username must consist of 3–32 characters, starting with a lowercase ASCII letter, followed by lowercase letters, digits, dot, underscore or hyphen. **A username must be unique**. The second account can use `friendname` and their own email. If the SQL editor reports `INSERT 0 0` or no matching user, verify the email in Authentication → Users before proceeding; nothing was created.

7. Check the mapping (the email is only for administrative verification):

```sql
select l.username, u.email, l.created_at
from public.login_usernames l
join auth.users u on u.id = l.user_id
order by l.username;
```

8. Once the GitHub Pages deployment is successful, open WorkoutBuddy. Sign in with **username + the temporary password**. The person's profile, activities, plans, analysis and original workout storage are independent thanks to existing RLS.
9. Open **Settings → Change password**, enter the username and current password, click **Verify current password**, then enter the new password twice and click **Save new password**.
10. Test the new password with a fresh login. Repeat the procedure for your friend.

**Avoid** changing the original owner's email or user UUID. Do **not** rerun the original workout migration or table-creation SQL. The username mapping is private: no browser role may SELECT or update it. Username login invokes a server-side `username-login` Edge Function which validates the password with Supabase Auth and returns only a session if credentials are valid. Password changes use the logged-in account's Auth API, after the old password is verified, and never write passwords to the workout database.

## Keep public signup disabled

Navigate to **Authentication → Providers / Sign In**, keep email/password authentication enabled, and disable public signups if you want to be the only person who can add users. Set URL Configuration to the actual hosted website before sending invitations.

## Security / recovery notes

- The username lookup runs only on the Edge Function with a server-side secret, not through browser-readable tables. The function itself allows anonymous login calls (`verify_jwt=false`) but only returns an authentication session after a valid password.
- A strong password policy and project rate limits are important. Supabase Auth handles hashing and password verification. Do not store passwords in GitHub or SQL.
- If an account has no real/reachable email, standard email recovery cannot work. An administrator must reset forgotten passwords using Supabase.
- A password change may require an email OTP if **Require reauthentication** is enabled in the Supabase password security settings. For username-only UX, use **Require current password** instead and keep email OTP reauthentication disabled where permitted by your security policy. If required, email OTP will still be needed.
- The two-step password form checks the username/email and old password **against the currently signed-in account**. It does not expose a generic password reset or privileged user management endpoint.
- If username login reports "unavailable", email login remains available as a fallback; verify the new Edge Function deployment and mapping.
- Test cross-account separation in separate browser profiles/incognito sessions. The current account's existing records remain untouched.

## GPS-free activity plots

A TCX/FIT workout does **not** require GPS coordinates to display heart rate, cadence, power, speed/pace or altitude profiles when those samples exist. When distance is absent or stationary, the profile uses elapsed time as the horizontal axis; when the selected metric has no valid values it selects the best recorded metric. Maps only appear for valid GPS route coordinates. This works in the latest-workout viewer and the full history viewer, including comparisons.

## Files

- `supabase/migrations/20261202183000_private_login_usernames.sql`
- `supabase/functions/username-login/index.ts`
- `docs/app.js`, `docs/index.html`, `docs/workout_profile_fallback.js`
