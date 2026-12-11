# radio: internet radio for HUDIY

A HUDIY web app that plays internet radio stations (Nightride FM and its
sister stations to start with), shows the current song, and can pause live
radio and ride out dead spots.

```
station ──https──▶ server.py (records the last 10 min) ──http://127.0.0.1:8091/stream/<id>?from=<t>──▶ page
```

- `server.py` (systemd unit `radio.service`, user `dan`, standard library only)
  serves `web/` and records the chosen station into a 10-minute rolling buffer
  in RAM (`RADIO_BUFFER_S`, about 24 MB at 320 kbps). It reconnects to the
  station by itself after dropouts, splicing at MP3 frame boundaries, and
  reads the song titles stations send inside the stream (ICY metadata), each
  stamped with the stream time it starts at. One station is recorded at a
  time; recording stops when the page stops it or nobody has listened for
  90 s.
- `web/` is the page. It feeds the recording to the `<audio>` element through
  Media Source Extensions, keeping up to 2.5 minutes buffered, so:
  - **pause is time-shift**: play resumes where you paused, instantly;
  - **dead spots** are covered by however far behind live you are (about 13 s
    after starting a station, since Nightride sends that much at once, plus any
    time spent paused). The status line says "No signal · playing from buffer";
  - **LIVE** (shown when more than 25 s behind) jumps back to live;
  - after 20 minutes paused it stops recording, so a forgotten radio doesn't
    use data.

  It reports the station and the song you're hearing to HUDIY through the
  Media Session API (Now Playing, media keys; next/previous change station).
  HUDIY's play/pause key calls play()/pause() on the `<audio>` element
  directly, which the page follows. When the server restarts (an update), the
  page reloads itself the next time it's paused.
- `stations.json` is the station list. Add a station with an `id`, `name`,
  `genre`, `color` and stream `url`. Only MP3 streams are supported.

Data use: Nightride streams are 320 kbps, about 145 MB per hour.

## HUDIY integration

- `applications.json`: app `taco_radio` → `http://127.0.0.1:8091/` with
  `allowBackground` (keeps playing behind other screens), `controlAudioFocus`
  (pauses for Android Auto audio and calls) and `audioStreamCategory`
  `ENTERTAINMENT`.
- `applications_menu.json`: **Music** → **Internet radio**.
- `shortcuts.json`: bottom-bar radio shortcut.
- Pre-change backups are in `~/hudiy-config-backups/*.pre-radio-2026-11-27`.
  HUDIY reads its config only at startup.
- Page problems and the songs played are logged to `journalctl -u radio`.

Install: `sudo cp radio.service /etc/systemd/system/ && sudo systemctl enable --now radio`.
