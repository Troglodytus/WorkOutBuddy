# Calories in WorkoutBuddy

Calories burned (kcal) are imported from workout file **summary** values, not calculated from heart rate or duration.

- **TCX:** sums the `Calories` entries of all `Lap` elements in the first `Activity`.
- **FIT:** sums session `totalCalories`; if unavailable, falls back to complete lap `totalCalories`. Session and lap totals are never added together.
- **GPX:** no standardized workout-calorie summary; displays an em dash where it is not present.
- **Missing information:** no numerical estimate is substituted, and a `0` is never confused with a missing value.

Values are saved in `activities.metrics_json` as `calories_kcal` with `calories_source` and `calories_checked_version`; no SQL migration or new table column is necessary.

## Where calories appear

- Workout table (Calories column, immediately after Duration)
- Workout details (including side-by-side comparisons)
- Recent workout cards on the Home dashboard
- Year-to-date total on Home (with coverage count if some workouts lack calorie totals)
- Statistics X/Y parameters as **Calories burned (kcal)**, under Training load & recovery

## Historical workout recovery

Existing activities keep their same user IDs, source files, trackpoints, workout metrics and plans. After login and metric enrichment, the browser checks any workouts missing calorie metadata and attempts to download the user's original files from their RLS-protected private `workout-files` bucket. It reads the stored TCX/FIT summary and updates **only** the existing activity's `metrics_json` calorie fields, preserving other metadata.

The Workouts screen displays a live recovery status and offers a **Recover saved calories** button to retry downloads that failed. Files that were checked successfully but contain no calorie value are marked `calories_source = "not_in_file"`, with `calories_checked_version = 1`, to avoid unnecessary repeated downloads.

This work is asynchronous within the browser session, not a server-side background job; keeping the website open allows the extraction to complete. It does not create estimates for recordings lacking calorie data.

## Verification

Run `node --test tests/workout_calories.test.js`. Coverage includes TCX multi-lap summing, FIT session vs lap precedence, missing values, numeric validation and database metadata access.
