#!/usr/bin/env python3
"""Show today's Templia journey image on the Samsung Frame TV (Art Mode).

Runs on the Templia mini PC (Home Assistant OS). Images rendered by
scripts/frame-images.ts are copied into GUESTS_DIR/<stay>/day-NN-YYYY-MM-DD.png;
this picks the one for today's date (between stays, general/templia-tulum.png),
uploads it once, selects it as the Art Mode image, and checks the TV reports it
as current. Only guest images this script uploaded are ever deleted (earlier
days'), never the general image and never anything else on the TV.

    python3 frame_push.py                 # today (local time of the box)
    python3 frame_push.py --date 2026-12-09
    python3 frame_push.py --dry-run       # show what would happen

Uses the pairing token Home Assistant already holds for the TV, so no new
"Allow" prompt appears on screen.
"""

import argparse
import datetime as dt
import glob
import hashlib
import json
import os
import sys
import signal
import threading
import time
import urllib.request

from samsungtvws import SamsungTVWS

HERE = os.path.dirname(os.path.abspath(__file__))
GUESTS_DIR = os.path.join(HERE, "guests")
# Between stays the TV shows this Templia / Tulum image (frame-images.ts --general).
GENERAL_IMAGE = os.path.join(HERE, "general", "templia-tulum.png")
STATE_FILE = os.path.join(HERE, "state.json")
LOG_FILE = os.path.join(HERE, "push-log.jsonl")
CONFIG_ENTRIES = "/config/.storage/core.config_entries"
TV_MODEL = "QN55LS03DAFXZX"
# Long-lived token for the Templia Home Assistant (created by the owner, mode 600).
HA_TOKEN_FILE = os.path.join(HERE, "ha_token")
HA_URLS = ("http://homeassistant:8123", "http://localhost:8123")
HA_SENSOR = "sensor.frame_tv_image"


def tv_settings():
    with open(CONFIG_ENTRIES) as f:
        entries = json.load(f)["data"]["entries"]
    for e in entries:
        if e["domain"] == "samsungtv" and e["data"].get("model") == TV_MODEL:
            return e["data"]["host"], e["data"]["port"], e["data"].get("token")
    raise SystemExit(f"no samsungtv config entry for {TV_MODEL}")


def image_for(date):
    """Today's guest image, else the general one between stays."""
    matches = sorted(glob.glob(os.path.join(GUESTS_DIR, "*", f"day-*-{date}.png")))
    if matches:
        return matches[-1]
    return GENERAL_IMAGE if os.path.exists(GENERAL_IMAGE) else None


def load_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except FileNotFoundError:
        return {"uploads": {}}


def save_state(state):
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f, indent=2)
    os.replace(tmp, STATE_FILE)


def log(entry):
    entry["at_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
    with open(LOG_FILE, "a") as f:
        f.write(json.dumps(entry) + "\n")
    print(json.dumps(entry))


def report_to_ha(date, rel, verified):
    """Publish what the Frame is set to show as sensor.frame_tv_image, so Home
    Assistant can check the right image is ready before waking the TV.

    kind is "guest" or "general"; day is the stay's day number (1 = welcome).
    Best effort: a missing token or an unreachable HA never fails the push.
    """
    try:
        token = open(HA_TOKEN_FILE).read().strip()
    except OSError:
        return
    general = rel is None or rel.startswith("general/")
    name = os.path.basename(rel or "")
    day = int(name.split("-")[1]) if name.startswith("day-") else None
    body = json.dumps({
        "state": "general" if general else f"{rel.split('/')[0]} day {day}",
        "attributes": {
            "friendly_name": "Frame TV image",
            "icon": "mdi:image-frame",
            "date": date,
            "kind": "none" if rel is None else ("general" if general else "guest"),
            "stay": None if general else rel.split("/")[0],
            "day": day,
            "image": rel,
            "verified": verified,
        },
    }).encode()
    for base in HA_URLS:
        req = urllib.request.Request(f"{base}/api/states/{HA_SENSOR}", data=body, method="POST",
                                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        try:
            urllib.request.urlopen(req, timeout=5).read()
            return
        except Exception:
            continue


def power_state(host):
    """'on' when the screen is awake; '' or 'standby' when the TV is asleep."""
    try:
        with urllib.request.urlopen(f"http://{host}:8001/api/v2/", timeout=5) as r:
            return json.load(r)["device"].get("PowerState", "")
    except Exception:
        return "unreachable"


def on_timeout(signum, frame):
    # A sleeping TV accepts the connection but never answers; give up and let
    # the next scheduled run try again.
    log({"error": "TV did not answer in time (asleep?)"})
    if PENDING:
        report_to_ha(*PENDING, verified=False)
    os._exit(2)


PENDING = None  # (date, rel) being pushed, for on_timeout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", default=dt.date.today().isoformat())
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    global PENDING
    path = image_for(args.date)
    if not path:
        print(f"no image for {args.date}; leaving the TV as it is")
        if not args.dry_run:
            report_to_ha(args.date, None, False)
        return 0

    general = path == GENERAL_IMAGE
    rel = "general/templia-tulum.png" if general else os.path.relpath(path, GUESTS_DIR)
    state = load_state()
    if state.get("shown") == args.date and not args.dry_run:
        print(f"{args.date} already on the TV")
        # Re-publish every run so the sensor survives a Home Assistant restart.
        report_to_ha(args.date, state.get("shown_image", rel), True)
        return 0

    data = open(path, "rb").read()
    sha = hashlib.sha256(data).hexdigest()
    host, port, token = tv_settings()

    if args.dry_run:
        print(json.dumps({"date": args.date, "image": rel, "host": host, "known": rel in state["uploads"]}))
        return 0

    PENDING = (args.date, rel)
    signal.signal(signal.SIGALRM, on_timeout)
    signal.alarm(90)
    tv = SamsungTVWS(host=host, port=port, token=token, timeout=30, name="Templia")
    art = tv.art()
    available = {a["content_id"] for a in art.available()}

    known = state["uploads"].get(rel)
    if known and known["sha256"] == sha and known["content_id"] in available:
        content_id = known["content_id"]
        uploaded = False
    else:
        content_id = art.upload(data, file_type="PNG", matte="none")
        if known and known["content_id"] in available:
            # The image was re-rendered: drop the outdated copy we uploaded earlier.
            art.delete_list([known["content_id"]])
        state["uploads"][rel] = {"content_id": content_id, "sha256": sha, "date": args.date, "keep": general}
        save_state(state)
        uploaded = True

    # The TV only confirms a selection while Art Mode is on; otherwise
    # select_image waits forever. Skip it when already current, and never wait
    # on its reply for long: get_current below is the real check.
    if art.get_current().get("content_id") != content_id:
        threading.Thread(target=art.select_image, args=(content_id,), kwargs={"show": True}, daemon=True).start()
        time.sleep(8)
        art = SamsungTVWS(host=host, port=port, token=token, timeout=30, name="Templia").art()
    # Never force Art Mode: a guest may be watching TV. The selected image is
    # what the Frame shows whenever it is (or next goes) in Art Mode.
    current = art.get_current().get("content_id")
    artmode = art.get_artmode()
    ok = current == content_id
    if ok:
        state["shown"] = args.date
        state["shown_image"] = rel

    removed = []
    if ok:
        # Tidy up: remove this script's guest images for earlier days. The
        # general image stays on the TV for the next gap between stays.
        stale = {k: v for k, v in state["uploads"].items() if not v.get("keep") and v["date"] < args.date}
        ids = [v["content_id"] for v in stale.values() if v["content_id"] in available]
        if ids:
            art.delete_list(ids)
            removed = ids
        for k in stale:
            del state["uploads"][k]
        save_state(state)

    log({"date": args.date, "image": rel, "content_id": content_id, "uploaded": uploaded,
         "current": current, "art_mode": artmode, "power": power_state(host), "verified": ok, "removed": removed})
    report_to_ha(args.date, rel, ok)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
