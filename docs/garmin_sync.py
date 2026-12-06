#!/usr/bin/env python3
"""WorkoutBuddy Garmin Personal relay (Python 3.10+).
Run on a computer controlled by the Garmin account owner.
Garmin credentials stay in the local OS keyring or process environment.
This is not a shared Garmin API service; use only for your own permitted data.
"""
import argparse
import base64
import datetime as dt
import getpass
import io
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

BASE = "https://personal.connectapi.garmin.com"
TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token"
ENDPOINT = "https://hcaliawofeamfpnpyjai.supabase.co/functions/v1/workout-sync"
APP = "WorkoutBuddyGarminPersonal"
HOME = Path.home() / ".workoutbuddy-sync"
CONFIG = HOME / "garmin-config.json"
STATE = HOME / "garmin-state.json"
LIMIT = 12 * 1024 * 1024
PAGE_SIZE = 100
MAX_PAGES = 200

class SyncError(Exception):
    pass

class StatusError(SyncError):
    def __init__(self, service, status, retry_after=0):
        self.status = status
        self.retry_after = retry_after
        super().__init__(f"{service}: HTTP {status}" +
                         (f"; retry after {retry_after}s" if retry_after else ""))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Do not let provider or upload credentials follow a redirect.
        return None

OPENER = urllib.request.build_opener(NoRedirect())

def load_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default

def save_json(path, data):
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(data, f)
    if os.name == "posix":
        tmp.chmod(0o600)
    os.replace(tmp, path)

def day(value):
    try:
        d = dt.date.fromisoformat(value)
    except (TypeError, ValueError):
        raise SyncError("Use a date in YYYY-MM-DD format.")
    if d < dt.date(2000, 1, 1) or d > dt.date.today():
        raise SyncError("History start date must be between 2000 and today.")
    return d.isoformat()

def keyring_backend():
    try:
        import keyring
    except ImportError:
        raise SyncError("Install a system keyring: python -m pip install keyring, or supply credentials through environment variables.")
    name = type(keyring.get_keyring()).__module__.lower()
    if name.startswith(("keyrings.alt", "keyring.backends.fail", "keyring.backends.null")):
        raise SyncError("No suitable secure OS keyring is available. Use a configured OS credential store or environment variables.")
    return keyring

def configure():
    print("Use this relay only for your own Garmin data and according to Garmin's Personal API terms.")
    print("Your Garmin Personal API key will remain on this computer.")
    print("Generate a Garmin upload token in WorkoutBuddy Settings > Connected services.")
    key = getpass.getpass("Garmin Personal API key: ").strip()
    token = getpass.getpass("WorkoutBuddy Garmin upload token (wb_...): ").strip()
    if not key or len(key) > 1024 or any(c in key for c in "\r\n"):
        raise SyncError("Invalid Garmin key.")
    if not re.fullmatch(r"wb_[0-9a-f]{64}", token):
        raise SyncError("Invalid WorkoutBuddy upload token.")
    default = (dt.date.today() - dt.timedelta(days=60)).isoformat()
    raw = input(f"Import from date [{default}], or 'all': ").strip()
    start = day("2000-01-01" if raw.lower() == "all" else raw or default)
    # Validate provider credential before storing it.
    Garmin(key).bearer()
    kr = keyring_backend()
    kr.set_password(APP, "garmin_api_key", key)
    kr.set_password(APP, "workoutbuddy_upload_token", token)
    save_json(CONFIG, {"since": start})
    save_json(STATE, {"completed": [], "last_scan": None})
    print("Saved in your local OS credential store. Start with --once or --watch.")

def credentials():
    key = os.environ.get("GARMIN_PERSONAL_API_KEY")
    token = os.environ.get("WORKOUTBUDDY_GARMIN_TOKEN")
    if not key or not token:
        kr = keyring_backend()
        key = key or kr.get_password(APP, "garmin_api_key")
        token = token or kr.get_password(APP, "workoutbuddy_upload_token")
    if not key or not token or not re.fullmatch(r"wb_[0-9a-f]{64}", token):
        raise SyncError("Configure the local relay first, or provide both environment credentials.")
    return key, token

def request(url, service, method="GET", headers=None, data=None, max_bytes=LIMIT):
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    try:
        with OPENER.open(req, timeout=40) as response:
            result = response.read(max_bytes + 1)
            if len(result) > max_bytes:
                raise SyncError(f"{service}: response too large.")
            return result
    except urllib.error.HTTPError as e:
        try:
            delay = min(3600, max(0, int(e.headers.get("Retry-After", "0"))))
        except (ValueError, TypeError):
            delay = 0
        # Do not print request headers, tokens or response bodies.
        raise StatusError(service, e.code, delay) from None
    except urllib.error.URLError:
        raise SyncError(f"{service}: network request failed.") from None

class Garmin:
    def __init__(self, key):
        self.key = key
        self.token = None
        self.expiry = 0

    def bearer(self):
        if self.token and time.time() + 300 < self.expiry:
            return self.token
        raw = request(BASE + TOKEN_PATH, "Garmin authentication", "POST",
                      {"Authorization": "ApiKey " + self.key, "Accept": "*/*"},
                      b"", max_bytes=16384)
        token = raw.decode("utf-8").strip()
        try:
            part = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
            expiry = float(claims["exp"])
            if expiry <= time.time():
                raise ValueError()
        except (IndexError, ValueError, KeyError, TypeError):
            raise SyncError("Garmin did not return a valid access token.") from None
        self.token, self.expiry = token, expiry
        return token

    def get(self, path, accept="*/*", max_bytes=LIMIT):
        for attempt in range(2):
            try:
                return request(BASE + path, "Garmin", headers={
                    "Authorization": "Bearer " + self.bearer(), "Accept": accept
                }, max_bytes=max_bytes)
            except StatusError as e:
                if e.status != 401 or attempt:
                    raise
                self.token = None
        raise SyncError("Garmin authentication failed.")

    def activities(self, start_date, end_date):
        for page in range(MAX_PAGES):
            qs = urllib.parse.urlencode({
                "start": page * PAGE_SIZE, "limit": PAGE_SIZE,
                "startDate": start_date, "endDate": end_date
            })
            raw = self.get("/activitylist-service/activities/search/activities?" + qs,
                           max_bytes=4*1024*1024)
            rows = json.loads(raw)
            if not isinstance(rows, list):
                raise SyncError("Unexpected Garmin activity list.")
            yield from rows
            if len(rows) < PAGE_SIZE:
                return
        raise SyncError("History exceeds the page limit. Choose a narrower initial date range.")

    def fit_files(self, activity_id):
        aid = str(activity_id)
        if not re.fullmatch(r"[0-9]{1,30}", aid) or int(aid) <= 0:
            raise SyncError("Invalid Garmin activity ID.")
        raw = self.get("/download-service/files/activity/" + aid,
                       "application/zip, application/x-zip-compressed, application/octet-stream")
        if len(raw) >= 12 and raw[8:12] == b".FIT":
            return [("original.fit", raw)]
        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                files = sorted((i for i in z.infolist() if not i.is_dir()
                                and i.filename.lower().endswith(".fit")), key=lambda i: i.filename)
                if not files or len(files) > 20 or sum(i.file_size for i in files) > LIMIT:
                    raise SyncError("Garmin ZIP has no FIT or exceeds size limits.")
                out = []
                for item in files:
                    with z.open(item) as f:
                        data = f.read(LIMIT + 1)
                    if len(data) > LIMIT or data[8:12] != b".FIT":
                        raise SyncError("Invalid FIT in Garmin ZIP.")
                    out.append((Path(item.filename).name, data))
                return out
        except zipfile.BadZipFile:
            raise SyncError("Garmin did not return a FIT/ZIP download.") from None

def upload(token, external_id, name, fit):
    safe_name = re.sub(r"[\r\n\x00-\x1f\x7f]", "", str(name or "Garmin workout"))[:160]
    # HTTP headers must be encodable by urllib; keep display text ASCII here.
    safe_name = safe_name.encode("ascii", "replace").decode("ascii")
    raw = request(ENDPOINT, "WorkoutBuddy upload", "POST", {
        "Content-Type": "application/octet-stream",
        "X-WorkoutBuddy-Token": token,
        "X-WorkoutBuddy-External-Id": external_id,
        "X-WorkoutBuddy-Name": safe_name,
    }, fit, max_bytes=65536)
    try:
        res = json.loads(raw)
        if res.get("ok") and (res.get("imported", 0) + res.get("duplicates", 0)) == 1:
            return "imported" if res.get("imported") else "duplicate"
    except (ValueError, AttributeError):
        pass
    raise SyncError("WorkoutBuddy did not confirm the workout.")

def run_sync(client, token, since, state):
    today = dt.date.today()
    completed = set(str(x) for x in state.get("completed", []))
    last_scan = state.get("last_scan")
    start = since
    if last_scan:
        try:
            start = max(dt.date.fromisoformat(since), dt.date.fromisoformat(last_scan)-dt.timedelta(days=7)).isoformat()
        except ValueError:
            pass
    imported = duplicates = failed = 0
    seen = set()
    for a in client.activities(start, today.isoformat()):
        if not isinstance(a, dict):
            continue
        aid = str(a.get("activityId", ""))
        if not re.fullmatch(r"[0-9]{1,30}", aid) or aid in seen:
            continue
        seen.add(aid)
        if aid in completed:
            continue
        try:
            files = client.fit_files(aid)
            for i, (_, fit) in enumerate(files):
                external = aid if len(files) == 1 else f"{aid}:fit:{i+1}"
                result = upload(token, external, a.get("activityName"), fit)
                if result == "imported":
                    imported += 1
                else:
                    duplicates += 1
            completed.add(aid)
            state["completed"] = sorted(completed)
            save_json(STATE, state)
        except StatusError as e:
            if e.status in (401, 403, 429):
                raise
            failed += 1
            print(f"Activity {aid}: {e}", file=sys.stderr)
        except (SyncError, ValueError, OSError):
            failed += 1
            print(f"Activity {aid}: could not download or import; will retry.", file=sys.stderr)
    if failed == 0:
        state["last_scan"] = today.isoformat()
    state["completed"] = sorted(completed)
    save_json(STATE, state)
    print(f"{dt.datetime.now().isoformat(timespec='seconds')}: "
          f"{imported} imported, {duplicates} already present, {failed} failed.")
    return failed

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--configure", action="store_true", help="Configure credentials in the local OS keyring")
    mode.add_argument("--watch", action="store_true", help="Repeat while this computer is running")
    mode.add_argument("--once", action="store_true", help="Run once (default)")
    parser.add_argument("--minutes", type=int, default=30, help="Watch interval, at least 15 minutes")
    parser.add_argument("--since", help="Override initial history start YYYY-MM-DD")
    args = parser.parse_args()
    if args.configure:
        configure()
        return 0
    key, token = credentials()
    cfg = load_json(CONFIG, {})
    since = day(args.since or cfg.get("since") or (dt.date.today()-dt.timedelta(days=60)).isoformat())
    state = load_json(STATE, {"completed": [], "last_scan": None})
    if args.since:
        state["last_scan"] = None
    client = Garmin(key)
    while True:
        delay = max(15, args.minutes)*60
        try:
            failed = run_sync(client, token, since, state)
            if not args.watch:
                return 1 if failed else 0
        except StatusError as e:
            print(str(e), file=sys.stderr)
            if e.status in (401, 403) or not args.watch:
                return 1
            delay = max(delay, e.retry_after)
        except (SyncError, ValueError, OSError) as e:
            print(str(e) if isinstance(e, SyncError) else "Synchronization failed; check your configuration.", file=sys.stderr)
            if not args.watch:
                return 1
        time.sleep(delay)

if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
    except SyncError as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
