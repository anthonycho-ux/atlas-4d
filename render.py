#!/usr/bin/env python3
"""Render Atlas 4D screenshots and a 15 second MP4 time-lapse with headless Chromium."""

import base64
import functools
import http.server
import json
import os
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zlib
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
OUT = ROOT / "out"
TMP_ROOT = OUT / ".tmp"
WIDTH = 1280
HEIGHT = 720
FPS = 10
DURATION_SECONDS = 15
FRAME_COUNT = FPS * DURATION_SECONDS
DATES = ["2026-10-01", "2026-11-01", "2026-11-27"]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def recv_exact(sock, count):
    chunks = []
    remaining = count
    while remaining:
        chunk = sock.recv(remaining)
        if not chunk:
            raise ConnectionError("websocket closed")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


class WebSocket:
    def __init__(self, url, timeout=15):
        parsed = urllib.parse.urlparse(url)
        self.host = parsed.hostname
        self.port = parsed.port or 80
        self.path = parsed.path + (("?" + parsed.query) if parsed.query else "")
        self.sock = socket.create_connection((self.host, self.port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        request = (
            f"GET {self.path} HTTP/1.1\r\n"
            f"Host: {self.host}:{self.port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(request.encode("ascii"))
        response = b""
        while b"\r\n\r\n" not in response:
            response += self.sock.recv(4096)
        if b" 101" not in response.split(b"\r\n", 1)[0]:
            raise ConnectionError(response.decode("latin1", errors="replace"))

    def send_frame(self, opcode, payload):
        first = 0x80 | opcode
        length = len(payload)
        if length < 126:
            header = struct.pack("!BB", first, 0x80 | length)
        elif length < 65536:
            header = struct.pack("!BBH", first, 0x80 | 126, length)
        else:
            header = struct.pack("!BBQ", first, 0x80 | 127, length)
        mask = os.urandom(4)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.sock.sendall(header + mask + masked)

    def send_text(self, text):
        self.send_frame(1, text.encode("utf-8"))

    def recv_message(self):
        fragments = []
        while True:
            header = recv_exact(self.sock, 2)
            first, second = header
            final = bool(first & 0x80)
            opcode = first & 0x0F
            masked = bool(second & 0x80)
            length = second & 0x7F
            if length == 126:
                length = struct.unpack("!H", recv_exact(self.sock, 2))[0]
            elif length == 127:
                length = struct.unpack("!Q", recv_exact(self.sock, 8))[0]
            mask = recv_exact(self.sock, 4) if masked else None
            payload = recv_exact(self.sock, length) if length else b""
            if mask:
                payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
            if opcode == 9:
                self.send_frame(10, payload)
                continue
            if opcode == 8:
                raise ConnectionError("websocket close frame")
            if opcode in (0, 1):
                fragments.append(payload)
                if final:
                    return b"".join(fragments).decode("utf-8")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class CDPClient:
    def __init__(self, websocket_url):
        self.ws = WebSocket(websocket_url)
        self.next_id = 0

    def command(self, method, params=None):
        self.next_id += 1
        command_id = self.next_id
        self.ws.send_text(json.dumps({"id": command_id, "method": method, "params": params or {}}))
        while True:
            message = json.loads(self.ws.recv_message())
            if message.get("id") != command_id:
                continue
            if "error" in message:
                raise RuntimeError(f"{method}: {message['error']}")
            return message.get("result", {})

    def evaluate(self, expression):
        result = self.command(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        if "exceptionDetails" in result:
            raise RuntimeError(str(result["exceptionDetails"]))
        return result.get("result", {}).get("value")

    def close(self):
        self.ws.close()


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return


def start_web_server():
    handler = functools.partial(QuietHandler, directory=str(WEB))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def wait_json(url, timeout=10):
    deadline = time.time() + timeout
    last_error = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                return json.loads(response.read().decode("utf-8"))
        except Exception as error:  # chromium is still starting
            last_error = error
            time.sleep(0.1)
    raise TimeoutError(f"timed out waiting for {url}: {last_error}")


def chromium_binary():
    local = Path("/home/acho/.local/bin/chromium")
    if local.is_file() and os.access(local, os.X_OK):
        return str(local)
    found = shutil.which("chromium")
    if found:
        return found
    raise FileNotFoundError("chromium not found")


def launch_browser(url, log_path):
    chromium = chromium_binary()
    debug_port = free_port()
    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    profile = tempfile.TemporaryDirectory(prefix="atlas-chromium-", dir=TMP_ROOT)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log = open(log_path, "ab")
    command = [
        chromium,
        "--headless",
        "--no-sandbox",
        "--enable-unsafe-swiftshader",
        f"--remote-debugging-port={debug_port}",
        f"--user-data-dir={profile.name}",
        f"--window-size={WIDTH},{HEIGHT}",
        "--hide-scrollbars",
        url,
    ]
    process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=log)
    try:
        targets = wait_json(f"http://127.0.0.1:{debug_port}/json/list", timeout=12)
    except Exception:
        process.terminate()
        profile.cleanup()
        log.close()
        raise
    page = next((target for target in targets if target.get("type") == "page"), targets[0])
    return process, profile, log, page["webSocketDebuggerUrl"]


def wait_until_ready(cdp, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if cdp.evaluate("document.body && document.body.dataset.ready === '1'"):
                return
        except Exception:
            pass
        time.sleep(0.15)
    raise TimeoutError("Atlas page did not become ready")


def capture(cdp, path):
    shot = cdp.command("Page.captureScreenshot", {"format": "png", "fromSurface": True})
    path.write_bytes(base64.b64decode(shot["data"]))


def paeth(a, b, c):
    estimate = a + b - c
    pa = abs(estimate - a)
    pb = abs(estimate - b)
    pc = abs(estimate - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def png_nonbackground_ratio(path):
    data = path.read_bytes()
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("not a PNG")
    offset = 8
    width = height = bit_depth = color_type = None
    compressed = []
    while offset < len(data):
        length = struct.unpack("!I", data[offset:offset + 4])[0]
        kind = data[offset + 4:offset + 8]
        payload = data[offset + 8:offset + 8 + length]
        offset += 12 + length
        if kind == b"IHDR":
            width, height, bit_depth, color_type, _compression, _filter, interlace = struct.unpack("!IIBBBBB", payload)
            if interlace:
                raise ValueError("interlaced PNG unsupported")
        elif kind == b"IDAT":
            compressed.append(payload)
        elif kind == b"IEND":
            break
    if bit_depth != 8 or color_type not in (2, 6):
        raise ValueError(f"unsupported PNG format bit_depth={bit_depth} color_type={color_type}")
    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    raw = zlib.decompress(b"".join(compressed))
    rows = []
    previous = bytearray(stride)
    cursor = 0
    for _y in range(height):
        filter_type = raw[cursor]
        cursor += 1
        row = bytearray(raw[cursor:cursor + stride])
        cursor += stride
        for x in range(stride):
            left = row[x - bpp] if x >= bpp else 0
            up = previous[x]
            up_left = previous[x - bpp] if x >= bpp else 0
            if filter_type == 1:
                row[x] = (row[x] + left) & 0xFF
            elif filter_type == 2:
                row[x] = (row[x] + up) & 0xFF
            elif filter_type == 3:
                row[x] = (row[x] + ((left + up) // 2)) & 0xFF
            elif filter_type == 4:
                row[x] = (row[x] + paeth(left, up, up_left)) & 0xFF
            elif filter_type != 0:
                raise ValueError(f"unknown PNG filter {filter_type}")
        rows.append(bytes(row))
        previous = row
    background = rows[0][:3]
    different = 0
    total = width * height
    for row in rows:
        for x in range(0, stride, bpp):
            pixel = row[x:x + 3]
            if sum(abs(pixel[channel] - background[channel]) for channel in range(3)) > 12:
                different += 1
    return different / total


def iso_from_seconds(seconds):
    return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def empty_time_gaps(ordered_starts):
    gap_seconds = 7 * 86400
    return [
        (previous, following)
        for previous, following in zip(ordered_starts, ordered_starts[1:])
        if following - previous > gap_seconds
    ]


def compressed_playback_times(starts, frame_count):
    ordered = sorted(set(starts))
    if len(ordered) < 2 or frame_count < 2:
        return [ordered[0] if ordered else 0.0] * frame_count, 0, 0.0, 0.0
    real_cursor = ordered[0]
    compressed_cursor = 0.0
    segments = []
    skipped_total = 0.0
    gap_count = 0
    for previous, following in empty_time_gaps(ordered):
        jump_start = previous
        if jump_start > real_cursor:
            length = jump_start - real_cursor
            segments.append((compressed_cursor, compressed_cursor + length, real_cursor))
            compressed_cursor += length
        skipped_total += following - jump_start
        gap_count += 1
        real_cursor = following
    if ordered[-1] > real_cursor:
        length = ordered[-1] - real_cursor
        segments.append((compressed_cursor, compressed_cursor + length, real_cursor))
        compressed_cursor += length
    compressed_duration = compressed_cursor
    real_duration = ordered[-1] - ordered[0]
    if compressed_duration <= 0 or not segments:
        return [ordered[-1]] * frame_count, gap_count, skipped_total, real_duration

    def at_compressed_time(target):
        for compressed_start, compressed_end, real_start in segments:
            if target < compressed_end or compressed_end == compressed_duration:
                return real_start + max(0.0, target - compressed_start)
        return ordered[-1]

    times = [
        at_compressed_time(compressed_duration * index / (frame_count - 1))
        for index in range(frame_count)
    ]
    times[0] = ordered[0]
    times[-1] = ordered[-1]
    return times, gap_count, skipped_total, real_duration


def main():
    graph = json.loads((WEB / "graph.json").read_text(encoding="utf-8"))
    nodes = graph["nodes"]
    min_start = min(node["start"] for node in nodes)
    max_start = max(node["start"] for node in nodes)
    OUT.mkdir(parents=True, exist_ok=True)
    server, web_port = start_web_server()
    process = None
    profile = None
    log_handle = None
    try:
        first_url = f"http://127.0.0.1:{web_port}/?t={DATES[0]}&static=1"
        process, profile, log_handle, ws_url = launch_browser(first_url, OUT / "chromium-render.log")
        cdp = CDPClient(ws_url)
        cdp.command("Page.enable")
        cdp.command("Runtime.enable")
        cdp.command(
            "Emulation.setDeviceMetricsOverride",
            {"width": WIDTH, "height": HEIGHT, "deviceScaleFactor": 1, "mobile": False},
        )
        wait_until_ready(cdp)

        screenshot_rows = []
        for index, date in enumerate(DATES):
            if index:
                cdp.command("Page.navigate", {"url": f"http://127.0.0.1:{web_port}/?t={date}&static=1"})
                wait_until_ready(cdp)
            time.sleep(0.25)
            path = OUT / f"atlas-{date}.png"
            capture(cdp, path)
            stats = cdp.evaluate("window.atlasStats")
            ratio = png_nonbackground_ratio(path)
            screenshot_rows.append((date, path, stats, ratio))
            print(f"screenshot {date}: path={path} visible={stats.get('visibleCount')} nonbackground={ratio:.4f}")
            if ratio <= 0.05:
                raise RuntimeError(f"screenshot {path} is blank by 5% non-background test")

        initial_iso = iso_from_seconds(min_start)
        cdp.command("Page.navigate", {"url": f"http://127.0.0.1:{web_port}/?t={urllib.parse.quote(initial_iso)}&static=1"})
        wait_until_ready(cdp)
        frame_paths = []
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="atlas-frames-", dir=TMP_ROOT) as frame_dir:
            frame_root = Path(frame_dir)
            node_starts = [node["start"] for node in nodes]
            frame_times, empty_gap_count, skipped_seconds, real_seconds = compressed_playback_times(
                node_starts, FRAME_COUNT
            )
            playback_gaps = empty_time_gaps(sorted(set(node_starts)))
            for index, seconds in enumerate(frame_times):
                crossed_gap = None
                if index:
                    previous_time = frame_times[index - 1]
                    crossed = [
                        gap for gap in playback_gaps
                        if previous_time <= gap[0] and seconds >= gap[1]
                    ]
                    crossed_gap = crossed[-1] if crossed else None
                if crossed_gap:
                    cdp.evaluate(
                        f"window.atlasSetTimeWithJump({seconds:.3f}, {crossed_gap[0]:.3f}, {crossed_gap[1]:.3f})"
                    )
                else:
                    cdp.evaluate(f"window.atlasSetTime({seconds:.3f})")
                time.sleep(0.025)
                frame_path = frame_root / f"frame_{index:04d}.png"
                capture(cdp, frame_path)
                frame_paths.append(frame_path)
            mp4 = OUT / "atlas-4d-timelapse.mp4"
            command = [
                "ffmpeg",
                "-y",
                "-framerate",
                str(FPS),
                "-i",
                str(frame_root / "frame_%04d.png"),
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                str(mp4),
            ]
            encoded = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            if encoded.returncode:
                raise RuntimeError(encoded.stderr[-2000:])
        print(
            f"mp4: path={mp4} frames={FRAME_COUNT} fps={FPS} duration={DURATION_SECONDS}s "
            f"empty_gaps={empty_gap_count} skipped_days={skipped_seconds / 86400:.1f} "
            f"compressed_days={(real_seconds - skipped_seconds) / 86400:.1f} real_days={real_seconds / 86400:.1f}"
        )
        print("render_complete")
        return 0
    finally:
        if process is not None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
        if log_handle is not None:
            log_handle.close()
        if profile is not None:
            profile.cleanup()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
