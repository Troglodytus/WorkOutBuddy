# Intervals.icu daily wellness

WorkoutBuddy reads daily wellness from the existing personal Intervals connection on every scheduled or manual sync. No new API key is needed. It imports only an allowlist of numeric fields (weight, VO₂max, resting HR, SDNN/RMSSD separately, sleep duration and score, sleeping HR, readiness, fatigue/stress, respiration, SpO₂ and steps). It skips temporary Intervals weight/resting HR values. Daily source data does not identify the original device reliably; VO₂max is not copied into the Apple-specific workout field.

## Where to find it

- Home → Daily wellness: dated latest measurements and 30/90/365-day plots.
- Workouts → Statistics: preceding wellness metrics, effective historical weight and average/normalized W/kg.
- Workout details: dated preceding wellness context.
- Settings → Connected services → Intervals.icu: wellness import and automatic profile update toggles, time zone and sync counts.

## Date and preservation rules

- The wellness API supplies calendar dates, not intraday measurement timestamps. Historical workout context uses the previous local calendar day for recovery, most recent preceding weight within 30 days, and preceding VO₂max within 90 days. Workout IANA timezone is preferred where present; otherwise the configured profile timezone is used (UTC fallback).
- The requested history includes a 90-day lead-in, limited to a rolling 365-day API request. No missing observations are imputed. Separate HRV methods never mix.
- Resting-HR and each HRV method are compared with the median of the previous 28 days, requiring at least 7 observations; deltas are contextual, not a medical assessment.
- Current profile weight and VO₂max can update from recent eligible daily records. Manual profile edits take precedence until a later calendar-day measurement arrives. Existing values without tracked provenance may be replaced by the latest recent observation on the first enabled sync.
- Native workout columns, original files, IDs, manual values and existing recorded streams are unchanged. Historical wellness context is stored separately in metrics_json. W/kg prioritizes a directly entered workout weight, then preceding wellness weight, then previously inherited workout weight.
- Race fitness evidence can use up to three recent distinct dated wellness VO₂max observations, without treating inherited repetitions as independent data. The existing fatigue/readiness model is not retrained on wellness metrics yet. Existing stored advanced metrics may not be recomputed immediately; W/kg is derived dynamically.
- Imported wellness records are private and read-only to their authenticated owner via RLS. Raw wellness payloads and unrelated fields are not stored. New recovery fields are not automatically included in the existing external AI coach's advanced-metric allowlist. Existing profile VO₂max remains part of the existing coach context.
- Wellness failures do not block workout sync. Disabling wellness stops future imports; it does not delete already imported data.

See [Intervals API data model](https://forum.intervals.icu/t/server-side-data-model-for-scripts/25781). Garmin wellness relay and direct Apple Health wellness (beyond workout data) are not implemented by this change.
