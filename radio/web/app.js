// Taco internet radio for HUDIY.
//
// The local server records the station (the last 10 minutes, reconnecting by
// itself after dropouts) and serves it from any point: /stream/<id>?from=<t>.
// This page feeds that audio to the <audio> element through Media Source
// Extensions, holding only ~25 s itself (the dash's MSE quota is small) and
// reading more from the server as it plays, so:
//  - pause is time-shift: play resumes where it paused, without rebuffering;
//  - dead spots are covered by however far behind live we are (about 13 s
//    after a fresh start, more after a pause); "Live" jumps back to live;
//  - the song shown is the one at the playback position.
// It reports the station and song to HUDIY through the Media Session API
// (Now Playing, media keys). HUDIY's play/pause key calls play()/pause() on
// the <audio> element directly, which the 'play'/'pause' listeners handle.

const LAST_KEY = 'taco_radio_station';
// The page only holds a little audio: the dash's browser allows about 50 s
// of MSE audio in total (low-memory device), and the real cushion is the
// server's 10-minute recording, which the page reads from as it plays.
const MAX_AHEAD_S = 25;       // audio buffered in the page beyond the play position
const KEEP_BEHIND_S = 5;      // already-played audio kept in the page
const APPEND_BYTES = 64 * 1024;  // largest piece handed to the SourceBuffer
const BEHIND_SHOW_S = 25;     // show "behind live" / the Live button past this
const PAUSE_STOP_MS = 20 * 60 * 1000;  // stop recording after this long paused
const MSE = Boolean(window.MediaSource && MediaSource.isTypeSupported('audio/mpeg'));

const audio = document.getElementById('audio');
const playBtn = document.getElementById('play');
const liveBtn = document.getElementById('live');
const stationEl = document.getElementById('station-name');
const songEl = document.getElementById('song');
const stateEl = document.getElementById('state');
const grid = document.getElementById('stations');

let stations = [];
let current = null;       // selected station
let sess = null;          // playback session (see newSession)
let wantPlaying = false;  // the user asked for sound
let srv = {};             // recorder state from the server
let pauseTimer = null;
let song = '';
let reloadWanted = false;

// ---------------------------------------------------------------- diagnostics
// Problems go to the server log (journalctl -u radio), readable over SSH.
let diagCount = 0;
function diag(msg, extra) {
  if (diagCount++ > 80) return;
  try { navigator.sendBeacon('/api/diag', JSON.stringify({ msg, ...extra })); } catch (e) { /* ignore */ }
}
window.addEventListener('error', (e) => diag('error', { error: String(e.message), at: `${e.filename}:${e.lineno}` }));
window.addEventListener('unhandledrejection', (e) => diag('rejection', { error: String(e.reason) }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- session
// A session is one MediaSource fed from the server, starting at stream time
// `from` ('' = oldest recorded audio, 'live' = near the live edge). segs maps
// media time (audio.currentTime) to stream time; a new segment starts at
// every (re)connection to the server.

function bufferedEnd(s) {
  const b = s.sb && s.sb.buffered;
  return b && b.length ? b.end(b.length - 1) : 0;
}

function streamTimeAt(s, mediaT) {
  if (!s || !s.segs.length) return null;
  let seg = s.segs[0];
  for (const x of s.segs) if (x.m <= mediaT + 0.001) seg = x;
  return seg.s + (mediaT - seg.m);
}

function position() {
  return sess ? streamTimeAt(sess, audio.currentTime) : null;
}

function teardown() {
  if (!sess) return;
  const s = sess;
  sess = null;
  s.alive = false;
  s.ctrl.abort();
  audio.removeAttribute('src');
  audio.load();
  if (s.url) URL.revokeObjectURL(s.url);
}

function newSession(station, from) {
  teardown();
  const s = { station, alive: true, ctrl: new AbortController(), segs: [], sb: null, url: null, started: false, maxAhead: MAX_AHEAD_S };
  sess = s;
  song = '';
  if (!MSE) {  // plain streaming fallback: no time-shift
    s.segs.push({ m: 0, s: 0 });
    audio.src = `/stream/${encodeURIComponent(station.id)}?from=live&t=${Date.now()}`;
    if (wantPlaying) audio.play().catch((e) => diag('play failed', { error: String(e) }));
    return;
  }
  const ms = new MediaSource();
  s.url = URL.createObjectURL(ms);
  audio.src = s.url;
  ms.addEventListener('sourceopen', () => {
    if (!s.alive) return;
    s.sb = ms.addSourceBuffer('audio/mpeg');
    s.sb.mode = 'sequence';
    pump(s, from);
  }, { once: true });
}

function waitUpdate(sb) {
  return new Promise((resolve, reject) => {
    if (!sb.updating) return resolve();
    const done = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', fail); resolve(); };
    const fail = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', fail); reject(new Error('SourceBuffer error')); };
    sb.addEventListener('updateend', done);
    sb.addEventListener('error', fail);
  });
}

async function trimBehind(s, force = false) {
  const b = s.sb.buffered;
  if (b.length && audio.currentTime - b.start(0) > (force ? KEEP_BEHIND_S : KEEP_BEHIND_S * 2)) {
    await waitUpdate(s.sb);
    s.sb.remove(0, audio.currentTime - KEEP_BEHIND_S);
    await waitUpdate(s.sb);
  }
}

// Append, and if the browser's buffer is full, free what has been played and
// wait for playback to make room (never give up: the data is still needed).
async function append(s, data) {
  for (;;) {
    await waitUpdate(s.sb);
    if (!s.alive) return;
    try {
      s.sb.appendBuffer(data);
      await waitUpdate(s.sb);
      return;
    } catch (e) {
      if (e.name !== 'QuotaExceededError') throw e;
      const ahead = bufferedEnd(s) - audio.currentTime;
      if (s.maxAhead > ahead - 3) {
        s.maxAhead = Math.max(10, ahead - 5);
        const b = s.sb.buffered, ranges = [];
        for (let i = 0; i < b.length; i++) ranges.push([b.start(i).toFixed(1), b.end(i).toFixed(1)]);
        diag('page buffer full', { ahead: Math.round(ahead), maxAhead: Math.round(s.maxAhead), bytes: data.byteLength, t: audio.currentTime.toFixed(1), ranges });
      }
      await trimBehind(s, true);
      await sleep(1000);
    }
  }
}

// Read audio from the server into the SourceBuffer, staying at most
// s.maxAhead ahead of playback, and reconnect from where we left off.
async function pump(s, from) {
  let fails = 0;
  while (s.alive) {
    try {
      const res = await fetch(`/stream/${encodeURIComponent(s.station.id)}?from=${from}`, { signal: s.ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const startT = parseFloat(res.headers.get('X-Start-Time'));
      await waitUpdate(s.sb);
      if (s.segs.length) s.sb.abort();  // drop any half frame from the last connection
      s.segs.push({ m: bufferedEnd(s), s: startT });
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('server closed the stream');
        // After a pause the browser hands over everything it received
        // meanwhile in one piece (MBs); feed it in small pieces as room allows.
        for (let off = 0; off < value.byteLength && s.alive; off += APPEND_BYTES) {
          while (s.alive && bufferedEnd(s) - audio.currentTime > s.maxAhead) await sleep(500);
          await append(s, value.subarray(off, off + APPEND_BYTES));
        }
        fails = 0;
        if (!s.started && bufferedEnd(s) > 0) {
          s.started = true;
          if (wantPlaying) audio.play().catch((e) => diag('play failed', { error: String(e) }));
        }
        await trimBehind(s);
      }
    } catch (e) {
      if (!s.alive) return;
      diag('stream reconnect', { error: String(e) });
      fails++;
      await sleep(Math.min(1000 * fails, 5000));
      const end = streamTimeAt(s, bufferedEnd(s));
      from = end == null ? '' : end.toFixed(3);
    }
  }
}

// ---------------------------------------------------------------- controls

function play() {
  if (!current) return;
  wantPlaying = true;
  clearTimeout(pauseTimer);
  if (!sess || sess.station !== current) newSession(current, '');
  else audio.play().catch((e) => diag('play failed', { error: String(e) }));
  render();
}

function pause() {
  wantPlaying = false;
  audio.pause();
  render();
}

// Long pauses: stop recording so a forgotten radio doesn't use data.
function stopAll() {
  wantPlaying = false;
  teardown();
  fetch('/api/stop', { method: 'POST' }).catch(() => {});
  render();
}

function goLive() {
  if (!current) return;
  wantPlaying = true;
  newSession(current, 'live');
  render();
}

function choose(station, start = true) {
  if (!station) return;
  current = station;
  try { localStorage.setItem(LAST_KEY, station.id); } catch (e) { /* ignore */ }
  if (start) {
    wantPlaying = true;
    newSession(station, '');
  }
  render();
}

function step(delta) {
  if (!stations.length) return;
  const i = current ? stations.indexOf(current) : -1;
  choose(stations[(i + delta + stations.length) % stations.length], true);
}

// HUDIY's play/pause key and audio focus (Android Auto, calls) act on the
// <audio> element directly; keep our state in step with it.
audio.addEventListener('play', () => {
  clearTimeout(pauseTimer);
  if (!sess) {
    diag('external play', { station: current && current.id });
    play();
    return;
  }
  wantPlaying = true;
  render();
});
audio.addEventListener('pause', () => {
  if (!sess) return;  // from teardown()
  wantPlaying = false;
  clearTimeout(pauseTimer);
  pauseTimer = setTimeout(stopAll, PAUSE_STOP_MS);
  render();
});
audio.addEventListener('playing', render);
audio.addEventListener('waiting', render);
audio.addEventListener('error', () => {
  if (!sess) return;
  diag('audio error', { code: audio.error && audio.error.code, message: audio.error && audio.error.message });
  const pos = position();
  newSession(current, pos == null ? '' : pos.toFixed(3));
});

// ---------------------------------------------------------------- server state

function listen() {
  const es = new EventSource('/api/nowplaying/stream');
  let serverId = null;
  es.onmessage = (ev) => {
    srv = JSON.parse(ev.data);
    // The server restarted, probably for an update: reload to pick up new
    // page code, but not in the middle of listening.
    if (serverId && srv.server_id !== serverId) reloadWanted = true;
    serverId = serverId || srv.server_id;
    if (reloadWanted && !wantPlaying) location.reload();
    render();
  };
  // EventSource reconnects by itself.
}

function fmt(s) {
  s = Math.max(0, Math.round(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function songAt(t) {
  if (!current || srv.station !== current.id || !srv.titles) return '';
  let title = '';
  for (const [tt, name] of srv.titles) {
    if (t == null || tt <= t + 0.5) title = name;
  }
  return title || (srv.titles[0] ? srv.titles[0][1] : '');
}

// ---------------------------------------------------------------- display

function statusText(behind) {
  if (!current) return '';
  if (!sess) return wantPlaying ? 'Connecting…' : '';
  const ours = srv.station === current.id;
  const ahead = bufferedEnd(sess) - audio.currentTime;
  if (!wantPlaying) {
    return behind > BEHIND_SHOW_S ? `Paused · ${fmt(behind)} behind live` : 'Paused';
  }
  if (!sess.started) return 'Connecting…';
  if (ours && !srv.connected) {
    return ahead > 1 ? `No signal · playing from buffer (${fmt(ahead)} left)` : 'No signal · reconnecting…';
  }
  if (audio.readyState < 3 && ahead < 1) return 'Buffering…';
  return behind > BEHIND_SHOW_S ? `${fmt(behind)} behind live` : 'Live';
}

function render() {
  const c = current ? current.color : '#888';
  document.getElementById('player').style.setProperty('--c', c);
  playBtn.classList.toggle('playing', wantPlaying);
  playBtn.setAttribute('aria-label', wantPlaying ? 'Pause' : 'Play');
  stationEl.textContent = current ? current.name : 'Radio';
  const pos = position();
  const behind = sess && srv.station === (current && current.id) && pos != null ? srv.live_t - pos : 0;
  const newSong = sess ? songAt(MSE ? pos : null) : '';
  song = newSong;
  songEl.textContent = song || (current ? current.genre : 'Pick a station');
  stateEl.textContent = statusText(behind);
  liveBtn.hidden = !(MSE && sess && behind > BEHIND_SHOW_S);
  for (const b of grid.children) b.classList.toggle('current', Boolean(current) && b.dataset.id === current.id);
  updateMediaSession();
}

let lastMeta = '';
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  if (current) {
    const key = `${current.id}|${song}`;
    if (key !== lastMeta) {
      lastMeta = key;
      // Split "Artist - Title" when the station sends it that way.
      const m = song.match(/^(.+?) - (.+)$/);
      ms.metadata = new MediaMetadata({
        title: m ? m[2] : (song || current.name),
        artist: m ? m[1] : current.genre,
        album: current.name,
      });
    }
  }
  ms.playbackState = wantPlaying ? 'playing' : 'paused';
}

if ('mediaSession' in navigator) {
  const handlers = {
    play: () => play(),
    pause: () => pause(),
    stop: () => pause(),
    nexttrack: () => step(1),
    previoustrack: () => step(-1),
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch (e) { /* unsupported */ }
  }
}

// ---------------------------------------------------------------- HUDIY hooks
// HUDIY calls these on the global `hudiy` object (README "Web view"): theme
// changes and the rotary knob (move between buttons, press to select).

window.hudiy = window.hudiy || {};
const hudiy = window.hudiy;

function applyTheme() {
  let dark;
  if (hudiy.colorScheme && typeof hudiy.colorScheme.darkThemeEnabled === 'boolean') {
    dark = hudiy.colorScheme.darkThemeEnabled;
  } else {
    dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  document.documentElement.classList.toggle('dark', dark);
}

let focusIdx = -1;
function focusables() {
  return [playBtn, liveBtn, document.getElementById('prev'), document.getElementById('next'), ...grid.children]
    .filter((b) => !b.hidden);
}
function setFocus(i) {
  const list = focusables();
  focusIdx = i;
  list.forEach((b, j) => b.classList.toggle('focused', j === i));
}
hudiy.onColorSchemeChanged = applyTheme;
hudiy.onAttached = applyTheme;
hudiy.onActivatedChanged = () => setFocus(hudiy.activated ? Math.max(focusIdx, 0) : -1);
hudiy.onInputFocusChanged = () => setFocus(hudiy.inputFocus ? Math.max(focusIdx, 0) : -1);
hudiy.onMoveToNextControl = () => setFocus((focusIdx + 1) % focusables().length);
hudiy.onMoveToPreviousControl = () => setFocus((focusIdx - 1 + focusables().length) % focusables().length);
hudiy.onTriggered = () => { if (focusIdx >= 0) focusables()[focusIdx].click(); };
hudiy.onGoLeft = () => step(-1);
hudiy.onGoRight = () => step(1);
hudiy.onGoBack = () => false;  // let HUDIY handle "back"

// ---------------------------------------------------------------- start

async function init() {
  applyTheme();
  const res = await fetch('/api/stations');
  stations = (await res.json()).stations;
  for (const s of stations) {
    const b = document.createElement('button');
    b.dataset.id = s.id;
    b.style.setProperty('--c', s.color);
    b.innerHTML = '<span class="name"></span><span class="genre"></span>';
    b.querySelector('.name').textContent = s.name;
    b.querySelector('.genre').textContent = s.genre;
    b.addEventListener('click', () => {
      if (current === s && sess) { if (!wantPlaying) play(); return; }
      choose(s, true);
    });
    grid.appendChild(b);
  }
  playBtn.addEventListener('click', () => (wantPlaying ? pause() : play()));
  liveBtn.addEventListener('click', goLive);
  document.getElementById('prev').addEventListener('click', () => step(-1));
  document.getElementById('next').addEventListener('click', () => step(1));
  let last = null;
  try { last = localStorage.getItem(LAST_KEY); } catch (e) { /* ignore */ }
  choose(stations.find((s) => s.id === last) || stations[0], false);
  listen();
  setInterval(render, 1000);
  diag('page loaded', { stations: stations.length, mse: MSE });
}

init().catch((e) => { diag('init failed', { error: String(e) }); stateEl.textContent = 'Could not load stations'; });
