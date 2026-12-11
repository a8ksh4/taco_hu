#!/usr/bin/env python3
"""Taco internet radio server for HUDIY.

Serves the radio page (web/) and records the chosen station so the page can
play it behind live:

    station ──https──▶ Recorder (last 10 min of MP3 frames in RAM) ──▶ /stream/<id>?from=<t> ──▶ page

- The recorder reconnects to the station by itself after dropouts and splices
  the audio at MP3 frame boundaries, so playback continues from the buffer
  through dead spots and the stream stays valid across reconnects.
- Every frame has a stream time `t` (seconds since the recording started).
  The page asks for audio from a time, so it can pause and resume where it
  left off (time-shift) or jump back to live.
- Song titles come from the ICY metadata stations send inside the stream (a
  browser can't see them). Each is stamped with the stream time it starts at,
  so the page shows the song you're hearing, not the one live right now.
- One station is recorded at a time. Recording stops when the page stops it
  (/api/stop) or nobody has listened for IDLE_STOP_S.

Standard library only.
"""
import bisect
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(HERE, 'web')
STATIONS_FILE = os.path.join(HERE, 'stations.json')
HOST, PORT = '127.0.0.1', 8091
USER_AGENT = 'taco-radio/1.0'
BUFFER_S = float(os.environ.get('RADIO_BUFFER_S', 600))  # audio kept in RAM
IDLE_STOP_S = 90       # stop recording this long after the last listener left
LIVE_PREROLL_S = 4     # "go live" starts this far behind the live edge
LOG = logging.getLogger('radio')
SERVER_ID = str(int(time.time()))  # the page reloads when this changes (an update)
TITLE_RE = re.compile(rb"StreamTitle='(.*?)';", re.S)
CTYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
          '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml'}

# ---------------------------------------------------------------- MP3 frames

_BR_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
_BR_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
_SR = {3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000]}


def mp3_frame(buf, i):
    """(length, seconds) of an MPEG audio layer III frame starting at buf[i], or None."""
    if buf[i] != 0xFF or buf[i + 1] & 0xE0 != 0xE0:
        return None
    ver, layer = (buf[i + 1] >> 3) & 3, (buf[i + 1] >> 1) & 3
    bri, sri, pad = buf[i + 2] >> 4, (buf[i + 2] >> 2) & 3, (buf[i + 2] >> 1) & 1
    if ver == 1 or layer != 1 or bri in (0, 15) or sri == 3:
        return None
    sr = _SR[ver][sri]
    if ver == 3:
        return 144000 * _BR_V1[bri] // sr + pad, 1152 / sr
    return 72000 * _BR_V2[bri] // sr + pad, 576 / sr


class Recorder(threading.Thread):
    """Records one station into a rolling buffer of whole MP3 frames."""

    def __init__(self, station):
        super().__init__(daemon=True, name=f"rec-{station['id']}")
        self.station = station
        self.cond = threading.Condition()
        self.times, self.frames = [], []   # parallel: start time, frame bytes
        self.live_t = 0.0                   # end time of the newest frame
        self.titles = []                    # [(t, title)]
        self.connected = False
        self.stopped = False
        self.listeners = 0
        self.last_listener = time.time()
        self.bytes_in = 0

    def stop(self):
        with self.cond:
            self.stopped = True
            self.cond.notify_all()

    # -- buffer access (callers hold self.cond)

    def oldest_t(self):
        return self.times[0] if self.times else self.live_t

    def index_at(self, t):
        return bisect.bisect_left(self.times, t - 0.001)

    def state(self):
        return {'station': self.station['id'], 'connected': self.connected,
                'live_t': round(self.live_t, 3), 'oldest_t': round(self.oldest_t(), 3),
                'titles': self.titles[-30:]}

    # -- recording

    def run(self):
        delay = 1
        while not self.stopped:
            if self.idle():
                LOG.info('%s: no listeners, stopping', self.station['id'])
                break
            try:
                self.record_once()
                delay = 1
            except (urllib.error.URLError, OSError, ValueError) as e:
                LOG.warning('%s: %s', self.station['id'], e)
            with self.cond:
                self.connected = False
                self.cond.notify_all()
                if not self.stopped:
                    self.cond.wait(delay)  # stop() wakes us
            delay = min(delay * 2, 15)
        self.stopped = True
        LOG.info('%s: recording stopped (%.1f MB downloaded)', self.station['id'], self.bytes_in / 1e6)

    def record_once(self):
        sid = self.station['id']
        req = urllib.request.Request(self.station['url'], headers={
            'Icy-MetaData': '1', 'User-Agent': USER_AGENT})
        with urllib.request.urlopen(req, timeout=15) as up:
            metaint = int(up.headers.get('icy-metaint') or 0)
            LOG.info('%s: connected', sid)
            with self.cond:
                self.connected = True
                self.cond.notify_all()
            pending = bytearray()  # audio not yet cut into frames; dropped on reconnect
            while not self.stopped:
                if self.idle():
                    LOG.info('%s: no listeners, stopping', sid)
                    self.stopped = True
                    return
                audio = up.read(metaint or 8192)
                if not audio:
                    raise OSError('stream ended')
                self.bytes_in += len(audio)
                pending += audio
                self.cut_frames(pending)
                if metaint:
                    n = up.read(1)
                    if not n:
                        raise OSError('stream ended')
                    if n[0]:
                        m = TITLE_RE.search(up.read(n[0] * 16))
                        if m:
                            self.set_title(m.group(1).decode('utf-8', 'replace').strip())

    def idle(self):
        return self.listeners == 0 and time.time() - self.last_listener > IDLE_STOP_S

    def cut_frames(self, buf):
        """Move whole frames from the front of buf into the buffer."""
        new, i = [], 0
        while i + 4 <= len(buf):
            f = mp3_frame(buf, i)
            if not f:
                i += 1  # resync: skip junk until a frame header
                continue
            n, dur = f
            if i + n + 4 > len(buf):
                break  # wait for the rest (and the next header, to confirm sync)
            if not mp3_frame(buf, i + n):
                i += 1  # false sync
                continue
            new.append((bytes(buf[i:i + n]), dur))
            i += n
        del buf[:i]
        if not new:
            return
        with self.cond:
            for data, dur in new:
                self.times.append(self.live_t)
                self.frames.append(data)
                self.live_t += dur
            drop = self.index_at(self.live_t - BUFFER_S)
            if drop > 2000:  # trim in batches
                del self.times[:drop]
                del self.frames[:drop]
                self.titles = [x for x in self.titles if x[0] >= self.oldest_t()] or self.titles[-1:]
            self.cond.notify_all()

    def set_title(self, title):
        with self.cond:
            if not self.titles or self.titles[-1][1] != title:
                LOG.info('%s: %s', self.station['id'], title)
                self.titles.append((round(self.live_t, 3), title))
                self.cond.notify_all()


class Radio:
    """The current recorder, and change notifications for the page."""

    def __init__(self):
        self.lock = threading.Lock()
        self.rec = None

    def recorder(self, station):
        with self.lock:
            if self.rec and (self.rec.stopped or self.rec.station['id'] != station['id']):
                self.rec.stop()
                self.rec = None
            if not self.rec:
                self.rec = Recorder(station)
                self.rec.start()
            return self.rec

    def stop(self):
        with self.lock:
            if self.rec:
                self.rec.stop()
                self.rec = None


RADIO = Radio()


class Handler(BaseHTTPRequestHandler):
    server_version = 'TacoRadio/2.0'
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        LOG.debug('%s %s', self.address_string(), fmt % args)

    def do_GET(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        if path.startswith('/stream/'):
            return self.stream(path[len('/stream/'):], parse_qs(url.query))
        if path == '/api/stations':
            return self.send_json({'stations': list(load_stations().values()),
                                   'buffer_s': BUFFER_S})
        if path == '/api/nowplaying/stream':
            return self.stream_state()
        if path == '/':
            path = '/index.html'
        return self.send_file(path.lstrip('/'))

    def do_POST(self):
        length = int(self.headers.get('Content-Length', 0) or 0)
        body = self.rfile.read(min(length, 65536))
        path = urlparse(self.path).path
        if path == '/api/diag':
            LOG.info('page: %s', body.decode('utf-8', 'replace'))
            return self.send_json({'ok': True})
        if path == '/api/stop':
            RADIO.stop()
            return self.send_json({'ok': True})
        self.send_error(HTTPStatus.NOT_FOUND)

    # -- audio

    def stream(self, station_id, query):
        """MP3 from stream time ?from=<t> (or ?from=live), following live."""
        station = load_stations().get(station_id)
        if not station:
            return self.send_error(HTTPStatus.NOT_FOUND)
        rec = RADIO.recorder(station)
        frm = (query.get('from') or [''])[0]
        with rec.cond:
            rec.listeners += 1
        try:
            with rec.cond:
                if not rec.cond.wait_for(lambda: rec.frames or rec.stopped, 20) or rec.stopped:
                    return self.send_error(HTTPStatus.SERVICE_UNAVAILABLE)
                if frm == 'live':
                    i = rec.index_at(rec.live_t - LIVE_PREROLL_S)
                elif frm:
                    i = rec.index_at(float(frm))
                else:
                    i = 0  # oldest: the most cushion
                i = min(i, len(rec.frames) - 1)
                start_t = rec.times[i]
            self.send_response(200)
            self.send_header('Content-Type', 'audio/mpeg')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Start-Time', f'{start_t:.3f}')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.close_connection = True
            pos = start_t  # stream time of the next frame to send
            while True:
                with rec.cond:
                    rec.cond.wait_for(lambda: rec.live_t > pos + 0.001 or rec.stopped, 5)
                    if rec.stopped:
                        return
                    i = rec.index_at(pos)
                    chunk = rec.frames[i:i + 200]
                    if chunk:
                        last = i + len(chunk)
                        pos = rec.times[last] if last < len(rec.times) else rec.live_t
                if chunk:
                    self.wfile.write(b''.join(chunk))
        except (BrokenPipeError, ConnectionResetError):
            pass  # the page stopped, switched station or reconnected
        finally:
            with rec.cond:
                rec.listeners -= 1
                rec.last_listener = time.time()

    # -- helpers

    def stream_state(self):
        """Recorder state (live edge, titles, connection) every second."""
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        try:
            while True:
                rec = RADIO.rec
                if rec:
                    with rec.cond:
                        state = rec.state()
                else:
                    state = {'station': None}
                state['server_id'] = SERVER_ID
                self.wfile.write(b'data: ' + json.dumps(state).encode() + b'\n\n')
                self.wfile.flush()
                time.sleep(1)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, rel):
        full = os.path.realpath(os.path.join(WEB_DIR, rel))
        if not full.startswith(os.path.realpath(WEB_DIR) + os.sep) or not os.path.isfile(full):
            return self.send_error(HTTPStatus.NOT_FOUND)
        with open(full, 'rb') as f:
            data = f.read()
        self.send_response(200)
        self.send_header('Content-Type', CTYPES.get(os.path.splitext(full)[1], 'application/octet-stream'))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def load_stations():
    with open(STATIONS_FILE, encoding='utf-8') as f:
        return {s['id']: s for s in json.load(f)['stations']}


def main():
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    srv = ThreadingHTTPServer((HOST, int(os.environ.get('RADIO_PORT', PORT))), Handler)
    srv.daemon_threads = True
    LOG.info('serving on http://%s:%s (buffer %.0f s)', *srv.server_address, BUFFER_S)
    srv.serve_forever()


if __name__ == '__main__':
    main()
