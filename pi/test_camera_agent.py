"""Tests for camera_agent.py that run without a Pi camera.

Run from the repository root with: python3 -m unittest discover -s pi
"""

import importlib
import io
import os
import sys
import tempfile
import types
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

# camera_agent imports picamera2 and Pillow at the top. Stand-ins let the
# tests run on any computer; the code under test only calls image.save().
sys.modules.setdefault("picamera2", types.SimpleNamespace(Picamera2=object))
fake_pil = types.ModuleType("PIL")
fake_pil.Image = types.SimpleNamespace(
    Resampling=types.SimpleNamespace(LANCZOS=1),
    Transpose=types.SimpleNamespace(ROTATE_90="ccw90", ROTATE_180="ccw180", ROTATE_270="ccw270"),
)
sys.modules.setdefault("PIL", fake_pil)
sys.path.insert(0, str(Path(__file__).resolve().parent))


class FakeImage:
    def __init__(self, turned=None):
        self.turned = turned

    def transpose(self, method):
        return FakeImage(method)

    def save(self, output, format, quality):
        label = f"{format}:{quality}" + (f":{self.turned}" if self.turned else "")
        output.write(b"\xff\xd8" + label.encode() + b"\xff\xd9")


class FakeCamera:
    def __init__(self):
        self.captures = 0

    def capture_image(self):
        self.captures += 1
        return FakeImage()


def load_agent(data_dir, url="https://example.test", rotate="0", minutes="5"):
    env = {
        "RAILWAY_URL": url, "DEVICE_TOKEN": "device-secret", "OFFICECAM_DATA_DIR": str(data_dir),
        "OFFICECAM_ROTATE": rotate, "OFFICECAM_CAPTURE_MINUTES": minutes,
    }
    with mock.patch.dict(os.environ, env):
        sys.modules.pop("camera_agent", None)
        return importlib.import_module("camera_agent")


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name)
        self.agent = load_agent(self.data)
        self.agent.QUEUE_DIR.mkdir(parents=True)

    def queue(self, *names):
        for name in names:
            (self.agent.QUEUE_DIR / name).write_bytes(b"\xff\xd8photo\xff\xd9")


class StartupTest(unittest.TestCase):
    def test_refuses_plain_http(self):
        with tempfile.TemporaryDirectory() as data, self.assertRaises(SystemExit):
            load_agent(data, "http://officecam.example")

    def test_allows_localhost_for_development(self):
        with tempfile.TemporaryDirectory() as data:
            self.assertEqual(load_agent(data, "http://localhost:3000/").BASE_URL, "http://localhost:3000")


    def test_refuses_unsupported_rotation(self):
        with tempfile.TemporaryDirectory() as data, self.assertRaises(SystemExit):
            load_agent(data, rotate="45")

    def test_refuses_interval_that_does_not_divide_an_hour(self):
        for minutes in ("0", "7", "90"):
            with tempfile.TemporaryDirectory() as data, self.assertRaises(SystemExit):
                load_agent(data, minutes=minutes)


class SlotTest(unittest.TestCase):
    def test_rounds_down_to_capture_interval(self):
        moment = datetime(2026, 11, 23, 14, 7, 42, 500, tzinfo=timezone.utc)
        expected = {"5": 5, "15": 0, "60": 0, "1": 7}
        for minutes, minute in expected.items():
            with tempfile.TemporaryDirectory() as data:
                agent = load_agent(data, minutes=minutes)
                self.assertEqual(agent.slot_for(moment), datetime(2026, 11, 23, 14, minute, tzinfo=timezone.utc), minutes)


class UprightTest(unittest.TestCase):
    def test_turns_clockwise_by_setting(self):
        # Pillow's constants turn counterclockwise, so 90 clockwise is ROTATE_270.
        expected = {"0": None, "90": "ccw270", "180": "ccw180", "270": "ccw90"}
        for rotate, method in expected.items():
            with tempfile.TemporaryDirectory() as data:
                agent = load_agent(data, rotate=rotate)
                self.assertEqual(agent.upright(FakeImage()).turned, method, rotate)


class CaptureSlotTest(AgentTest):
    slot = datetime(2026, 11, 23, 14, 5, tzinfo=timezone.utc)

    def test_saves_jpeg_named_for_utc_slot(self):
        camera = FakeCamera()
        self.agent.capture_slot(camera, self.slot)
        photo = self.agent.QUEUE_DIR / "2026-11-23T14-05-00Z.jpg"
        self.assertEqual(photo.read_bytes(), b"\xff\xd8JPEG:85\xff\xd9")
        self.assertEqual(list(self.agent.QUEUE_DIR.glob("*.tmp")), [])
        self.assertEqual(self.agent.LAST_SLOT_FILE.read_text(), self.slot.isoformat())

    def test_saves_photo_upright(self):
        agent = load_agent(self.data, rotate="90")
        agent.capture_slot(FakeCamera(), self.slot)
        photo = agent.QUEUE_DIR / "2026-11-23T14-05-00Z.jpg"
        self.assertEqual(photo.read_bytes(), b"\xff\xd8JPEG:85:ccw270\xff\xd9")

    def test_keeps_existing_photo_for_slot(self):
        self.queue("2026-11-23T14-05-00Z.jpg")
        camera = FakeCamera()
        self.agent.capture_slot(camera, self.slot)
        self.assertEqual(camera.captures, 0)
        self.assertEqual(self.agent.LAST_SLOT_FILE.read_text(), self.slot.isoformat())


class UploadPendingTest(AgentTest):
    def test_uploads_oldest_first_and_clears_queue(self):
        # The hourly name is what older agents queued; it must still upload.
        self.queue("2026-11-23T15-00-00Z.jpg", "2026-11-23T14-55-00Z.jpg", "2026-11-23T14-00-00Z.jpg")
        with mock.patch.object(self.agent, "request", return_value={"ok": True}) as request:
            self.agent.upload_pending()
        stamps = [call.args[3]["X-Captured-At"] for call in request.call_args_list]
        # The server only accepts this exact Date.toISOString() form.
        self.assertEqual(stamps, ["2026-11-23T14:00:00.000Z", "2026-11-23T14:55:00.000Z", "2026-11-23T15:00:00.000Z"])
        self.assertEqual(request.call_args.args[:2], ("POST", "/api/device/photo"))
        self.assertEqual(list(self.agent.QUEUE_DIR.iterdir()), [])

    def test_keeps_queue_after_network_failure(self):
        self.queue("2026-11-23T14-00-00Z.jpg", "2026-11-23T15-00-00Z.jpg")
        outage = urllib.error.URLError("offline")
        with mock.patch.object(self.agent, "request", side_effect=[{"ok": True}, outage]) as request:
            with self.assertLogs(level="WARNING"):
                self.agent.upload_pending()
        self.assertEqual(request.call_count, 2)
        remaining = [path.name for path in self.agent.QUEUE_DIR.iterdir()]
        self.assertEqual(remaining, ["2026-11-23T15-00-00Z.jpg"])

    def test_stops_at_first_failure(self):
        self.queue("2026-11-23T14-00-00Z.jpg", "2026-11-23T15-00-00Z.jpg")
        with mock.patch.object(self.agent, "request", side_effect=urllib.error.URLError("offline")) as request:
            with self.assertLogs(level="WARNING"):
                self.agent.upload_pending()
        self.assertEqual(request.call_count, 1)
        self.assertEqual(len(list(self.agent.QUEUE_DIR.iterdir())), 2)


class StreamNeededTest(AgentTest):
    def test_follows_server_answer(self):
        with mock.patch.object(self.agent, "request", return_value={"stream": True}):
            self.assertTrue(self.agent.stream_needed())
        with mock.patch.object(self.agent, "request", return_value={"stream": False}):
            self.assertFalse(self.agent.stream_needed())

    def test_false_when_server_unreachable_or_odd(self):
        for problem in (urllib.error.URLError("offline"), KeyError("stream"), ValueError("bad json")):
            with mock.patch.object(self.agent, "request", side_effect=problem):
                with self.assertLogs(level="WARNING"):
                    self.assertFalse(self.agent.stream_needed())


class RequestTest(AgentTest):
    def test_sends_device_token_and_parses_json(self):
        response = mock.MagicMock()
        response.__enter__.return_value = io.BytesIO(b'{"ok": true}')
        with mock.patch("urllib.request.urlopen", return_value=response) as urlopen:
            result = self.agent.request("POST", "/api/device/live", b"x", {"Content-Type": "image/jpeg"})
        self.assertEqual(result, {"ok": True})
        sent = urlopen.call_args.args[0]
        self.assertEqual(sent.full_url, "https://example.test/api/device/live")
        self.assertEqual(sent.get_method(), "POST")
        self.assertEqual(sent.get_header("Authorization"), "Bearer device-secret")
        self.assertEqual(sent.get_header("Content-type"), "image/jpeg")


if __name__ == "__main__":
    unittest.main()
