#!/usr/bin/env python3
"""Capture a photo every few minutes and serve on-demand near-live frames."""

import io
import json
import logging
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from picamera2 import Picamera2
from PIL import Image


BASE_URL = os.environ["RAILWAY_URL"].rstrip("/")
TOKEN = os.environ["DEVICE_TOKEN"]
DATA_DIR = Path(os.environ.get("OFFICECAM_DATA_DIR", str(Path.home() / "officecam-data")))
QUEUE_DIR = DATA_DIR / "queue"
LAST_SLOT_FILE = DATA_DIR / "last-slot.txt"
LIVE_INTERVAL = float(os.environ.get("LIVE_INTERVAL_SECONDS", "1.5"))
# Degrees to turn each picture clockwise so it is upright. Use 90 or 270 when
# the camera is mounted on its side (portrait) and 180 when it is upside down.
ROTATE = int(os.environ.get("OFFICECAM_ROTATE", "0"))
# Minutes between archive photos. It must divide an hour evenly so every
# capture lands on the same clock minutes (:00, :05, :10, ...) each hour.
CAPTURE_MINUTES = int(os.environ.get("OFFICECAM_CAPTURE_MINUTES", "5"))

if not BASE_URL.startswith("https://") and not BASE_URL.startswith("http://localhost:"):
    raise SystemExit("RAILWAY_URL must use HTTPS")
if ROTATE not in (0, 90, 180, 270):
    raise SystemExit("OFFICECAM_ROTATE must be 0, 90, 180 or 270")
if CAPTURE_MINUTES < 1 or 60 % CAPTURE_MINUTES:
    raise SystemExit("OFFICECAM_CAPTURE_MINUTES must divide 60, such as 5, 10, 15 or 60")


def request(method, route, payload=None, headers=None):
    auth_headers = {"Authorization": f"Bearer {TOKEN}"}
    auth_headers.update(headers or {})
    operation = urllib.request.Request(
        BASE_URL + route, data=payload, headers=auth_headers, method=method
    )
    with urllib.request.urlopen(operation, timeout=20) as response:
        return json.loads(response.read())


def jpeg(image, quality):
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=quality)
    return output.getvalue()


def upright(image):
    if ROTATE == 0:
        return image
    # Pillow's ROTATE_* constants turn counterclockwise.
    turn = {90: Image.Transpose.ROTATE_270, 180: Image.Transpose.ROTATE_180, 270: Image.Transpose.ROTATE_90}
    return image.transpose(turn[ROTATE])


def slot_for(now):
    """The UTC capture slot that the moment `now` falls in."""
    return now.replace(minute=now.minute - now.minute % CAPTURE_MINUTES, second=0, microsecond=0)


def capture_slot(camera, slot):
    filename = QUEUE_DIR / f"{slot.strftime('%Y-%m-%dT%H-%M-00Z')}.jpg"
    if not filename.exists():
        image = upright(camera.capture_image())
        temporary = filename.with_suffix(".tmp")
        temporary.write_bytes(jpeg(image, 85))
        temporary.replace(filename)
    LAST_SLOT_FILE.write_text(slot.isoformat(), encoding="utf-8")
    logging.info("Captured photo %s", filename.name)


def upload_pending():
    for filename in sorted(QUEUE_DIR.glob("*.jpg")):
        # 2026-11-23T14-05-00Z -> 2026-11-23T14:05:00.000Z, as the server expects.
        day, clock = filename.stem.split("T")
        stamp = f"{day}T{clock[0:2]}:{clock[3:5]}:00.000Z"
        try:
            request(
                "POST", "/api/device/photo", filename.read_bytes(),
                {"Content-Type": "image/jpeg", "X-Captured-At": stamp},
            )
            filename.unlink()
            logging.info("Uploaded %s", filename.name)
        except (OSError, urllib.error.URLError, ValueError) as error:
            logging.warning("Upload delayed: %s", error)
            break


def stream_needed():
    try:
        return bool(request("GET", "/api/device/status")["stream"])
    except (OSError, urllib.error.URLError, ValueError, KeyError) as error:
        logging.warning("Could not check live viewers: %s", error)
        return False


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    QUEUE_DIR.mkdir(parents=True, exist_ok=True)
    camera = Picamera2()
    configuration = camera.create_still_configuration(main={"size": (1920, 1080)})
    camera.configure(configuration)
    camera.start()
    time.sleep(2)
    logging.info("Camera ready; connecting to %s", BASE_URL)

    try:
        last_slot = LAST_SLOT_FILE.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        last_slot = ""
    next_upload = 0.0
    next_status = 0.0
    next_live = 0.0
    viewers = False

    try:
        while True:
            now = datetime.now(timezone.utc)
            slot = slot_for(now)
            if slot.isoformat() != last_slot:
                capture_slot(camera, slot)
                last_slot = slot.isoformat()
                next_upload = 0.0

            monotonic = time.monotonic()
            if monotonic >= next_upload:
                upload_pending()
                next_upload = monotonic + 30
            if monotonic >= next_status:
                viewers = stream_needed()
                next_status = monotonic + 4
            if viewers and monotonic >= next_live:
                try:
                    image = upright(camera.capture_image())
                    # A square box keeps the long side at 640 in either orientation.
                    image.thumbnail((640, 640), Image.Resampling.LANCZOS)
                    request("POST", "/api/device/live", jpeg(image, 68), {"Content-Type": "image/jpeg"})
                except (OSError, urllib.error.URLError, ValueError) as error:
                    logging.warning("Live frame delayed: %s", error)
                next_live = monotonic + LIVE_INTERVAL
            time.sleep(0.2)
    finally:
        camera.stop()


if __name__ == "__main__":
    main()
